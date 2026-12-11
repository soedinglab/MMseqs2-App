import {
    mergePdbs, decodeMultimer, getAccession, structureRemarkLine, structureRemarkPrefix, normalizePdb,
    buildCaTrace, resolveStructureFromDb, DatabaseNotResolvableError, listChains, motifChainsOf,
    queryMotifChains, ensureStructureExtension,
} from '../shared/web.js';
import { reconstructFullAtom } from './structures.js';
import { getQueryStructure } from '../results/results.js';
import { assertMotif } from './motif.js';
import { summarizeRequest } from '../local/store.js';
import { resolveTaxFilter, taxFilterHasNames } from './taxonomy.js';
import { coded } from '../shared/errors.js';

export const DESTINATIONS = ['foldseek', 'multimer', 'foldmason', 'folddisco'];
const FOLDMASON_MIN_FILES = 2;

const BUILD_CONCURRENCY = 8;

const VALID_TAX_FILTER = /^[0-9]+(,!?[0-9]+)*$|^$/;

function assertTaxFilter(taxFilter) {
    const value = taxFilter ?? '';
    if (typeof value !== 'string' || !VALID_TAX_FILTER.test(value)) {
        throw new Error(
            `invalid taxon filter: ${JSON.stringify(taxFilter)} — expected numeric taxon ids `
            + 'separated by commas, optionally negated after the first (e.g. "9606", "9606,!10090")',
        );
    }
    return value;
}

const MULTI_INPUT_DESTINATIONS = new Set(['foldmason']);

function provenanceRemark(text, { accession, db = null, ticket = null }) {
    text = normalizePdb(text);
    const firstline = structureRemarkLine(
        text, `Accession: ${accession}${db ? `, DB: ${db}` : ''}`, 99);
    let second = '';
    if (ticket) {
        const t = ticket.length > 55 ? `${ticket.slice(0, 52)}...` : ticket;
        second = `${structureRemarkPrefix(text, 99)}${`Imported from ${t}`.padEnd(69, ' ')}\n`;
    }
    return `${firstline}\n${second}${text}`;
}

async function reconstructQuery(text, name) {
    try {
        return await reconstructFullAtom(text);
    } catch (err) {
        throw coded('UPSTREAM_FAILED', `could not reconstruct ${name}: ${err.message}`);
    }
}

// FoldMason reads a structure as one chain, so several chains are joined in the order given.
function caTraceStructure(chains, base) {
    const { pdb, suffix, ids, renamed } = buildCaTrace(chains);
    const name = `${base}_${ids.join('')}`;
    const renamedChains = renamed ? { renamedChains: renamed } : {};
    if (!suffix) return { pdb, name, isMultimer: false, ...renamedChains };
    return { pdb, suffix, name: `${name}${suffix}`, isMultimer: true, ...renamedChains };
}

// A multi-chain hit is cut down to its motif chains; null sends the structure as it is.
async function motifChainsStructure(ctx, spec, queryChains) {
    const structureChains = await listChains(spec.text);
    if (structureChains.length < 2) return null;
    const { chains, names } = motifChainsOf(structureChains,
        spec.motifResidues.query, spec.motifResidues.target, queryChains);
    if (!chains) {
        ctx.onWarning?.(`${spec.name}: chains ${names.join(', ') || '(none)'} of its motif are not `
            + 'all in the structure, so it is sent whole');
        return null;
    }
    return caTraceStructure(chains, spec.name);
}

async function buildQuery(ctx, query, tool, { queryChains = null } = {}) {
    if (!DESTINATIONS.includes(tool)) {
        throw coded('INVALID_INPUT', `unknown destination: ${JSON.stringify(tool)} ` +
                        `(expected one of ${DESTINATIONS.join(', ')})`);
    }
    const { spec } = query;
    const motif = spec.motif ? { motif: spec.motif } : {};

    if (spec.kind === 'structure') {
        if (tool === 'foldmason' && spec.motifResidues && queryChains) {
            const trimmed = await motifChainsStructure(ctx, spec, queryChains);
            if (trimmed) return trimmed;
        }
        return { pdb: spec.text, name: spec.name ?? 'query', isMultimer: false, ...motif,
            ...(spec.resolvedFrom ? { resolvedFrom: spec.resolvedFrom } : {}) };
    }

    if (spec.kind === 'fm-entry') {
        const { pdb, suffix } = spec;
        const name = spec.name ?? 'query';
        if (tool === 'foldmason') return { pdb, suffix, name, isMultimer: !!suffix };
        const real = suffix ? decodeMultimer(pdb, suffix) : pdb;
        if (tool !== 'folddisco') return { pdb: real, name, isMultimer: !!suffix, ...motif };
        return { pdb: await reconstructQuery(real, name), name,
            isMultimer: !!suffix, reconstructed: true, ...motif };
    }

    const chains = spec.chains ?? [];
    if (chains.length === 0) throw coded('INVALID_INPUT', 'this query has no chains to build from');
    const { parts, ids, renamed, pdb: encoded, suffix } = buildCaTrace(chains);
    const multi = parts.length > 1;
    const base = spec.name ?? getAccession(chains[0]?.target ?? 'query');
    const chainset = `_${ids.join('')}`;
    const renamedChains = multi && renamed ? { renamedChains: renamed } : {};

    if (tool === 'foldmason') {
        if (!multi) return { pdb: parts[0].pdb, name: base, isMultimer: false };
        return {
            pdb: encoded, suffix, name: `${base}${chainset}${suffix}`, isMultimer: true, ...renamedChains,
        };
    }

    if (tool === 'folddisco') {
        if (!multi) {
            const accession = spec.accession ?? base;
            try {
                const found = await resolveStructureFromDb(spec.db, accession,
                    { target: chains[0]?.target });
                return { pdb: found.text, name: base, isMultimer: false, resolvedFrom: found.url, ...motif };
            } catch (err) {
                if (!(err instanceof DatabaseNotResolvableError)) {
                    ctx.onWarning?.(`${base}: falling back to reconstruction (${err.message})`);
                }
            }
        }
        return {
            pdb: await reconstructQuery(multi ? mergePdbs(parts) : parts[0].pdb, base),
            name: multi ? `${base}${chainset}` : base,
            isMultimer: multi, reconstructed: true, ...motif, ...renamedChains,
        };
    }

    return { pdb: multi ? mergePdbs(parts) : parts[0].pdb,
        name: multi ? `${base}${chainset}` : base, isMultimer: multi, ...motif, ...renamedChains };
}

async function buildQueryFile(ctx, query, options) {
    const built = await buildQuery(ctx, query, 'foldmason', options);
    return {
        name: ensureStructureExtension(built.name, built.pdb), content: built.pdb,
        ...(built.renamedChains ? { renamedChains: built.renamedChains } : {}),
    };
}

async function recordLineage(ctx, query, ticket, tool, built, { motifSource = null } = {}) {
    const source = query.spec?.ticket;
    if (!source) return ticket;
    const derivedFrom = {
        ticket: source, origin: query.spec.kind, tool,
        ...(query.spec.lineage ?? {}),
        ...(motifSource ? { motifSource } : {}),
        ...(query.label ? { from: query.label } : {}),
        ...(built?.name ? { name: built.name } : {}),
        ...(built?.resolvedFrom ? { resolvedFrom: built.resolvedFrom } : {}),
        ...(built?.reconstructed ? { reconstructed: true } : {}),
        ...(built?.renamedChains ? { renamedChains: built.renamedChains } : {}),
    };
    try { await ctx.store.writeTicket(ticket.id, { derivedFrom }); }
    catch (err) { ctx.onWarning?.(`could not record lineage for ${ticket.id}: ${err.message}`); }
    ticket.derivedFrom = derivedFrom;
    return ticket;
}

export async function sendQuery(ctx, query, {
    tool, databases = null, mode = '3diaa', motif = null, taxFilter = '', email = '',
    iterativeSearch = false,
} = {}) {
    if (MULTI_INPUT_DESTINATIONS.has(tool)) {
        throw coded('INVALID_INPUT', 'FoldMason requires two or more structures');
    }
    const built = await buildQuery(ctx, query, tool);
    if (tool === 'folddisco' && motif && built.motif) {
        throw coded('INVALID_INPUT',
            'this source already carries a motif, so supplying one would let the two disagree - ' +
            'change the source selection instead');
    }
    const text = provenanceRemark(built.pdb, {
        accession: built.name, db: query.spec.db ?? null, ticket: query.spec.ticket ?? null,
    });
    const ticket = tool === 'folddisco'
        ? await submitFoldDisco(ctx, { query: text, databases, motif: motif ?? built.motif, email })
        : await submitFoldseekSearch(ctx, { query: text, databases, mode,
            multimer: tool === 'multimer', email, iterativeSearch, taxFilter });
    const motifSource = tool !== 'folddisco' ? null
        : motif ? 'caller' : built.motif ? (query.spec.motifSource ?? 'hit') : null;
    return recordLineage(ctx, query, ticket, tool, built, { motifSource });
}

// A multi-chain query is cut down to the chains its hits' motifs use; null sends it as it is.
function motifQueryFile(set, queryChains) {
    if (queryChains.length < 2) return null;
    const chains = queryMotifChains(queryChains, set.queries.map(q => q.spec?.motifResidues?.query));
    if (chains.length === 0) return null;
    const built = caTraceStructure(chains, 'query');
    return {
        name: ensureStructureExtension(built.name, built.pdb), content: built.pdb,
        ...(built.renamedChains ? { renamedChains: built.renamedChains } : {}),
    };
}

export async function sendQuerySet(ctx, set, {
    tool, includeQuery = true, email = '', ...rest
} = {}) {
    if (tool !== 'foldmason') {
        if (set.queries.length !== 1) {
            throw coded('INVALID_INPUT', `${tool} takes one query; this selection has ${set.queries.length}. ` +
                            'Narrow it to one row, or send to foldmason.');
        }
        return sendQuery(ctx, set.queries[0], { tool, email, ...rest });
    }

    const files = [];
    // Skipped entries give their place in the selection, not the query's index once hits are dropped.
    const position = i => set.positions?.[i] ?? i;
    const skipped = [...(set.dropped ?? [])];
    const renamedChains = {};
    const seen = new Set();
    const add = ({ renamedChains: renamed, ...file }, index) => {
        if (seen.has(file.name)) {
            skipped.push({ index, name: file.name, reason: 'duplicate entry name' });
            return;
        }
        seen.add(file.name);
        files.push(file);
        if (renamed) renamedChains[file.name] = renamed;
    };

    // A multi-chain FoldDisco hit keeps only its motif's chains, ordered against the query file's chains.
    const queryChains = set.tool === 'folddisco' && set.ticket
        ? await ctx.backend.getQueryStructure(set.ticket)
            .then(text => listChains(normalizePdb(text)))
            .catch((err) => {
                ctx.onWarning?.(`could not read the query of ${set.ticket}, so its hits are sent whole: `
                    + err.message);
                return null;
            })
        : null;
    const options = { queryChains: queryChains?.map(c => c.chain) ?? null };

    for (let i = 0; i < set.queries.length; i += BUILD_CONCURRENCY) {
        const batch = set.queries.slice(i, i + BUILD_CONCURRENCY);
        const settled = await Promise.allSettled(batch.map(q => buildQueryFile(ctx, q, options)));
        settled.forEach((r, j) => {
            if (r.status === 'fulfilled' && r.value?.content) add(r.value, position(i + j));
            else skipped.push({ index: position(i + j),
                name: set.queries[i + j]?.label ?? set.queries[i + j]?.spec?.name ?? null,
                reason: r.reason?.message ?? 'produced no structure' });
        });
    }

    if (includeQuery && set.ticket) {
        const original = (queryChains ? motifQueryFile(set, queryChains) : null)
            ?? await getQueryStructure(ctx, set.ticket, {
                queryIdx: set.queryIdx,
            }).catch(err => {
                skipped.push({ index: -1, name: 'query', reason: err.message });
                return null;
            });
        if (original) add(original, -1);
    }

    const ticket = await submitFoldMason(ctx, { files, email });
    ticket.skipped = skipped;
    ticket.submittedFiles = files.length;
    if (set.ticket) {
        const derivedFrom = {
            ticket: set.ticket, queryIdx: set.queryIdx, origin: 'selection', tool: 'foldmason',
            ...(set.description?.name ? { selection: set.description.name } : {}),
            entries: files.map(f => f.name),
            ...(Object.keys(renamedChains).length ? { renamedChains } : {}),
            ...(skipped.length ? { skipped: skipped.length } : {}),
        };
        try { await ctx.store.writeTicket(ticket.id, { derivedFrom }); }
        catch (err) { ctx.onWarning?.(`could not record lineage for ${ticket.id}: ${err.message}`); }
        ticket.derivedFrom = derivedFrom;
    }
    return ticket;
}

export const USABLE_FOR = {
    foldseek: d => !d.interface && !d.motif && !d.rna,
    multimer: d => d.complex && !d.interface && !d.motif && !d.rna,
    folddisco: d => d.motif && !d.interface && !d.rna,
};
const TOOL_FOR_KIND = { search: 'foldseek', complexsearch: 'multimer', folddisco: 'folddisco' };

function searchKind({ multimer, mode }) {
    const complexMode = String(mode).split('-').includes('complex');
    const isComplex = multimer || complexMode;
    return {
        isComplex,
        kind: isComplex ? 'complexsearch' : 'search',
        mode: multimer && !complexMode ? `complex-${mode}` : mode,
    };
}

function foldMasonFilesProblem(files) {
    if (Array.isArray(files) && files.length >= FOLDMASON_MIN_FILES) return null;
    return `FoldMason needs at least ${FOLDMASON_MIN_FILES} structures; `
        + `${Array.isArray(files) ? files.length : 0} provided`;
}

async function assertDatabases(ctx, requested, kind) {
    if (!Array.isArray(requested) || requested.length === 0) {
        throw new Error(`${kind}: at least one database must be selected`);
    }
    const all = await ctx.backend.getDatabases();
    const predicate = USABLE_FOR[TOOL_FOR_KIND[kind]] ?? USABLE_FOR.foldseek;
    const usable = all.filter(d => d.status === undefined || d.status === 'COMPLETE')
        .filter(predicate);
    const paths = new Set(usable.map(d => d.path));
    const unknown = requested.filter(d => !paths.has(d));
    if (!unknown.length) return;

    const known = new Set(all.map(d => d.path));
    const wrongKind = unknown.filter(d => known.has(d));
    const absent = unknown.filter(d => !known.has(d));
    const parts = [];
    if (absent.length) parts.push(`${absent.join(', ')} not available on this server`);
    if (wrongKind.length) parts.push(`${wrongKind.join(', ')} cannot be used for ${kind}`);
    throw new Error(
        `${kind}: ${parts.join('; ')}. Available: ${usable.map(d => d.path).join(', ') || '(none)'}`,
    );
}

async function recordSubmission(ctx, result, kind, submitted) {
    const now = new Date().toISOString();
    try {
        await ctx.store.writeTicket(result.id, {
            kind,
            submittedAt: now,
            lastStatus: result.status ?? 'PENDING',
            lastPolledAt: now,
            request: summarizeRequest(submitted),
        });
    } catch (err) {
        ctx.onWarning?.(`submitted ${result.id}, but could not write its cache record: ${err.message}`);
    }
    return { id: result.id, status: result.status ?? 'PENDING', kind };
}

export async function submitFoldseekSearch(ctx, {
    query, databases, mode = '3diaa', multimer = false,
    email = '', iterativeSearch = false, taxFilter = '',
}) {
    if (!query) throw coded('INVALID_INPUT', 'submitFoldseekSearch({ query }) is required');
    const { isComplex, kind, mode: effectiveMode } = searchKind({ multimer, mode });
    if (isComplex && iterativeSearch) {
        throw new Error('multimer (complex) search does not support iterative search');
    }
    const { filter, resolved } = await resolveTaxFilter(taxFilter);
    const tax = assertTaxFilter(filter);
    await assertDatabases(ctx, databases, kind);

    const result = await ctx.backend.submitSearch({
        query, databases, mode: effectiveMode, email, iterativeSearch, taxFilter: tax,
    });
    const ticket = await recordSubmission(ctx, result, kind,
        { query, databases, mode: effectiveMode, taxFilter: tax });
    if (resolved.length) ticket.taxonomy = { filter: tax, resolved };
    return ticket;
}

export function submitMultimerSearch(ctx, options) {
    return submitFoldseekSearch(ctx, { ...options, multimer: true });
}

export async function submitFoldMason(ctx, { files, email = '' }) {
    const problem = foldMasonFilesProblem(files);
    if (problem) throw new Error(problem);
    return recordSubmission(ctx,
        await ctx.backend.submitFoldMason({ files, email }), 'foldmason', { files, email });
}

export async function submitFoldDisco(ctx, { query, databases, motif, email = '' }) {
    if (!query) throw new Error('submitFoldDisco({ query }) is required');
    await assertMotif(motif, query);
    await assertDatabases(ctx, databases, 'folddisco');
    return recordSubmission(ctx,
        await ctx.backend.submitFoldDisco({ query, databases, motif, email }),
        'folddisco', { query, databases, motif });
}

export async function validateSubmission(ctx, {
    tool, query, databases, motif, mode = '3diaa', files,
    iterativeSearch = false, taxFilter = '',
}) {
    const problems = [];
    let taxonomy = null;
    const record = async (check) => { try { await check(); } catch (err) { problems.push(err.message); } };

    if (tool === 'foldmason') {
        const problem = foldMasonFilesProblem(files);
        if (problem) problems.push(problem);
        return {
            ok: problems.length === 0, tool, problems,
            would: { endpoint: '/ticket/foldmason', files: (files ?? []).map(f => f.name) },
        };
    }

    if (!query) problems.push(`${tool}: a query structure is required`);
    const search = searchKind({ multimer: tool === 'multimer', mode });
    const kind = tool === 'folddisco' ? 'folddisco' : search.kind;

    if (tool === 'folddisco') {
        await record(() => assertMotif(motif, query));
    } else if (taxFilterHasNames(taxFilter)) {
        try {
            const { filter, resolved } = await resolveTaxFilter(taxFilter);
            assertTaxFilter(filter);
            taxonomy = { filter, resolved };
        } catch (err) { problems.push(`taxonomy: ${err.message}`); }
    } else {
        await record(() => assertTaxFilter(taxFilter));
    }
    if (tool !== 'folddisco' && search.isComplex && iterativeSearch) {
        problems.push('multimer (complex) search does not support iterative search');
    }
    try { await assertDatabases(ctx, databases, kind); }
    catch (err) { problems.push(err.message); }

    return {
        ok: problems.length === 0,
        tool,
        problems,
        would: {
            endpoint: tool === 'folddisco' ? '/ticket/folddisco' : '/ticket',
            databases: databases ?? [],
            ...(tool === 'folddisco' ? { motif }
                : { mode: search.mode, taxFilter: taxonomy?.filter ?? taxFilter, iterativeSearch }),
            queryBytes: query ? Buffer.byteLength(query) : 0,
        },
        ...(taxonomy?.resolved.length ? { taxonomy: taxonomy.resolved } : {}),
    };
}
