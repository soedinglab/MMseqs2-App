import {
    USABLE_FOR, validateSubmission, submitFoldseekSearch, submitMultimerSearch, submitFoldMason,
    submitFoldDisco,
} from '../submit/submits.js';
import { loadAccession, loadAccessions, describeLoadedStructure } from '../submit/structures.js';
import { resolveInputPath } from '../local/inputs.js';
import { coded } from '../shared/errors.js';
import {
    QUERY, DATABASES, TAX_FILTER, EMAIL, VALIDATE_ONLY, ACCESSION, pathArg, refuseForeign,
} from './args.js';

export function searchTools(ctx, { inputDir = null } = {}) {
    const readPath = p => resolveInputPath(p, { inputDir });
    const byPath = inputDir ? { queryRef: pathArg() } : {};
    const byPaths = inputDir ? { fileRefs: pathArg({ many: true }) } : {};

    const fetched = async (specs) => {
        const ids = specs.map((spec) => {
            const s = typeof spec === 'string' ? { id: spec } : spec;
            const id = s?.id ?? s?.accession;
            if (!id) throw coded('INVALID_INPUT', 'each accession must be an id or {id, source}');
            return { id, source: s.source || 'PDB' };
        });
        const bySource = new Map();
        for (const { id, source } of ids) {
            if (!bySource.has(source)) bySource.set(source, []);
            bySource.get(source).push(id);
        }
        const out = [];
        for (const [source, list] of bySource) {
            const loaded = await loadAccessions(list, { source });
            if (loaded.failed.length) {
                throw coded('INVALID_INPUT',
                    `could not load ${loaded.failed.map(f => f.id).join(', ')} from ${source}`);
            }
            out.push(...loaded.structures.map(st => ({ name: st.name, content: st.text })));
        }
        return out;
    };

    const resolveQuery = async ({ query, queryRef, accession, motif }, { required = true } = {}) => {
        const all = { query, queryRef, accession };
        const given = Object.keys(all).filter(k => all[k]);
        if (given.length > 1 || (required && given.length === 0)) {
            throw coded('INVALID_INPUT',
                `pass exactly one of ${Object.keys(all).join(', ')} — got ${given.join(', ') || 'none'}`);
        }
        for (const [key, read] of [['queryRef', readPath]]) {
            if (!all[key]) continue;
            const file = await read(all[key]);
            return { query: file.text, motif, loaded: { name: file.name, bytes: file.bytes } };
        }
        if (!accession) return { query, motif };
        const spec = typeof accession === 'string' ? { id: accession } : accession;
        const id = spec?.id ?? spec?.accession;
        if (!id) throw coded('INVALID_INPUT', 'accession must be an id, or {id, source?, autoMotif?}');
        const loaded = await loadAccession(id, {
            source: spec.source || 'PDB',
            autoMotif: spec.autoMotif !== undefined ? spec.autoMotif : false,
        });
        return { query: loaded.text, motif: motif ?? loaded.motif,
            loaded: describeLoadedStructure(loaded) };
    };

    const submit = async (tool, args, run) => {
        const resolved = await resolveQuery(args, { required: tool !== 'foldmason' });
        // Pass structure text onward without retaining its path or source URL.
        const { queryRef, ...rest } = args;
        const full = { ...rest, query: resolved.query, ...(resolved.motif ? { motif: resolved.motif } : {}) };
        if (args.validateOnly) {
            const report = await validateSubmission(ctx, { tool, ...full });
            return resolved.loaded ? { ...report, loaded: resolved.loaded } : report;
        }
        const ticket = await run(full);
        const out = {
            ticketId: ticket.id,
            status: ticket.status ?? 'PENDING',
            ...(full.motif ? { motif: full.motif } : {}),
            ...(ticket.taxonomy ? { taxFilter: ticket.taxonomy.filter,
                taxonomy: ticket.taxonomy.resolved.map(({ name, taxId, sciName, negated }) => (
                    { name, taxId, ...(sciName !== name ? { sciName } : {}),
                      ...(negated ? { negated } : {}) })) } : {}),
        };
        return resolved.loaded ? { ...out, loaded: resolved.loaded } : out;
    };

    return [
        {
            name: 'list_databases',
            description: 'Databases this server offers. Pass tool for only the ones it accepts.',
            inputSchema: {
                type: 'object',
                properties: {
                    tool: { type: 'string', enum: ['foldseek', 'multimer', 'folddisco'] },
                },
            },
            async handler({ tool = null }) {
                const all = await ctx.backend.getDatabases();
                const listed = tool ? all.filter(USABLE_FOR[tool]) : all;
                return {
                    databases: listed.map(d => ({
                        path: d.path,
                        name: d.name,
                        version: d.version,
                        status: d.status,
                        taxonomy: !!d.taxonomy,
                        ...(tool ? {} : {
                            usableFor: Object.keys(USABLE_FOR).filter(t => USABLE_FOR[t](d)),
                        }),
                    })),
                };
            },
        },

        {
            name: 'foldseek_search',
            description: 'Search one monomer structure against structure databases. ' +
                         'For a complex, use multimer_search.',
            inputSchema: {
                type: 'object',
                required: ['databases'],
                properties: {
                    query: QUERY,
                    ...byPath,
                    accession: ACCESSION,
                    databases: DATABASES,
                    mode: { type: 'string', enum: ['3diaa', 'tmalign', 'lolalign'], description: 'Default 3diaa.' },
                    iterativeSearch: { type: 'boolean' },
                    taxFilter: TAX_FILTER,
                    email: EMAIL,
                    validateOnly: VALIDATE_ONLY,
                },
            },
            handler(args) {
                if (String(args.mode ?? '').includes('complex')) {
                    throw coded('INVALID_INPUT', 'foldseek_search is monomer only — use multimer_search');
                }
                return submit('foldseek', args, a => submitFoldseekSearch(ctx, a));
            },
        },

        {
            name: 'multimer_search',
            description: 'Search a complex against complex-capable databases. ' +
                         'Iterative search does not apply.',
            inputSchema: {
                type: 'object',
                required: ['databases'],
                properties: {
                    query: QUERY,
                    ...byPath,
                    accession: ACCESSION,
                    databases: DATABASES,
                    mode: { type: 'string', enum: ['3diaa', 'tmalign', 'lolalign'], description: 'Default 3diaa.' },
                    taxFilter: TAX_FILTER,
                    email: EMAIL,
                    validateOnly: VALIDATE_ONLY,
                },
            },
            async handler(args) {
                refuseForeign(args, ['iterativeSearch'], 'multimer_search');
                return submit('multimer', args, a => submitMultimerSearch(ctx, a));
            },
        },

        {
            name: 'foldmason_msa',
            description: 'Align two or more structures. Each file name becomes an entry name.',
            inputSchema: {
                type: 'object',
                properties: {
                    files: {
                        type: 'array',
                        minItems: 1,
                        description: 'Structures as text. Combines with fileRefs and accessions.',
                        items: {
                            type: 'object',
                            required: ['name', 'content'],
                            properties: { name: { type: 'string' }, content: QUERY },
                        },
                    },
                    ...byPaths,
                    accessions: {
                        type: 'array',
                        minItems: 1,
                        description: 'Ids the server fetches, e.g. ["1abc", {"id": "P0DTC2", '
                                   + '"source": "AlphaFoldDB"}]. Combines with the other two.',
                        items: { type: ['string', 'object'] },
                    },
                    email: EMAIL,
                    validateOnly: VALIDATE_ONLY,
                },
            },
            async handler(args) {
                const { files, fileRefs, accessions, ...rest } = args;
                const read = async (list) => Promise.all(list.map(async (item) => {
                    const file = await readPath(item);
                    return { name: file.name, content: file.text };
                }));
                // Preserve input order because column selections use entry indices.
                const assembled = [
                    ...(files ?? []),
                    ...(fileRefs ? await read(fileRefs) : []),
                    ...(accessions ? await fetched(accessions) : []),
                ];
                if (assembled.length < 2) {
                    throw coded('INVALID_INPUT',
                        'foldmason needs at least two structures across files, fileRefs and '
                        + `accessions — got ${assembled.length}`);
                }
                return submit('foldmason', { ...rest, files: assembled },
                    a => submitFoldMason(ctx, a));
            },
        },

        {
            name: 'folddisco_search',
            description: 'Search for a structural motif — a residue list like "A123, A156, W201". ' +
                         'Every residue must exist in the query.',
            inputSchema: {
                type: 'object',
                required: ['databases'],
                properties: {
                    query: QUERY,
                    ...byPath,
                    accession: ACCESSION,
                    databases: { ...DATABASES, description: 'Motif-capable paths from list_databases.' },
                    motif: { type: 'string', description: 'Required unless an accession supplies one.' },
                    email: EMAIL,
                    validateOnly: VALIDATE_ONLY,
                },
            },
            async handler(args) {
                refuseForeign(args, ['taxFilter', 'mode', 'iterativeSearch'], 'folddisco_search');
                return submit('folddisco', args, a => submitFoldDisco(ctx, a));
            },
        },
    ];
}
