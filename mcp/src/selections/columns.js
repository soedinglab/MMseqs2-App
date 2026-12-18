import { getResidueIndices, mockPDB, getAccession } from '../shared/web.js';
import { MOTIF_MAX_RESIDUES } from '../submit/motif.js';
import { msaResidueMap, suffixOf } from '../results/foldmason.js';
import { getFoldMasonResult } from '../results/results.js';
import { compressRanges, expandRanges } from '../shared/ranges.js';
import { coded } from '../shared/errors.js';

function residueTokenPairs(residueMap, columns) {
    const wanted = new Set(columns ?? []);
    const occupied = expandRanges(residueMap?.occupiedColumns ?? []);
    const out = [];
    for (let i = 0; i < occupied.length; i++) {
        if (wanted.has(occupied[i])) out.push({ column: occupied[i], token: residueMap.tokens[i] });
    }
    return out;
}

const AMINO_ACIDS = 'ACDEFGHIKLMNPQRSTVWY';
const SUBSTITUTION_CLASSES = {
    X: 'any amino acid',
    p: 'positively charged', n: 'negatively charged',
    h: 'hydrophilic', b: 'hydrophobic', a: 'aromatic',
};

function substitutionKind(aa) {
    if (typeof aa !== 'string' || aa.length !== 1) return null;
    if (aa === 'X') return 'wildcard';
    if (Object.hasOwn(SUBSTITUTION_CLASSES, aa)) return 'group';
    return AMINO_ACIDS.includes(aa) ? 'amino-acid' : null;
}

function acceptedSubstitutions() {
    const groups = Object.entries(SUBSTITUTION_CLASSES).map(([code, meaning]) => `${code} = ${meaning}`);
    return `one letter of ${AMINO_ACIDS}, or ${groups.join(', ')}`;
}

const normalizeColumns = columns => [...new Set((columns ?? []).map(Number).filter(Number.isInteger))]
    .sort((a, b) => a - b);

class MsaSelection {
    constructor(foldMasonResult, {
        entry = 0, columns = [], ticket = null, name = 'default', residueAa = [], savedAt = null,
    } = {}) {
        this.result = foldMasonResult;
        this.ticket = ticket;
        this.name = name;
        this.savedAt = savedAt;
        this.columns = normalizeColumns(columns);
        this.residueAa = [];
        this.setEntry(entry);
        this.setSubstitutions(residueAa);
    }

    setEntry(entry) {
        const entries = this.result?.entries ?? [];
        const data = entries[entry];
        if (!data) throw new Error(`no entry ${entry} in this alignment (it has ${entries.length})`);
        this.entryIndex = entry;
        this.entry = data;
        this.suffix = data.suffix ?? suffixOf(data.name);
        this.residueMap = msaResidueMap(this.result, entry);
        return this;
    }

    pruneSubstitutions() {
        const selected = new Set(this.columns);
        this.residueAa = this.residueAa.filter(row => selected.has(row.column));
    }

    setColumns(columns) {
        this.columns = normalizeColumns(columns);
        this.pruneSubstitutions();
        return this;
    }

    addColumns(columns) {
        this.columns = normalizeColumns([...this.columns, ...(columns ?? [])]);
        return this;
    }

    removeColumns(columns) {
        const drop = new Set((columns ?? []).map(Number));
        this.columns = this.columns.filter(column => !drop.has(column));
        this.pruneSubstitutions();
        return this;
    }

    setSubstitutions(entries) {
        const selected = new Set(this.columns);
        const next = new Map(this.residueAa.map(row => [row.column, row.aa]));
        for (const entry of entries ?? []) {
            const column = Number(entry?.column);
            if (!Number.isInteger(column)) {
                throw coded('INVALID_INPUT',
                    `a substitution needs an integer column, got ${JSON.stringify(entry?.column)}`);
            }
            if (!selected.has(column)) {
                throw coded('INVALID_INPUT',
                    `column ${column} is not in this selection, so it cannot carry a substitution; ` +
                    'add the column first');
            }
            const { aa } = entry;
            if (aa === undefined) {
                throw coded('INVALID_INPUT', `column ${column} needs an aa; pass null to clear it`);
            }
            if (aa === null || aa === '') { next.delete(column); continue; }
            if (!substitutionKind(aa)) {
                throw coded('INVALID_INPUT',
                    `${JSON.stringify(aa)} is not a substitution code for column ${column}; expected ` +
                    `${acceptedSubstitutions()}.`);
            }
            next.set(column, aa);
        }
        if (next.size > MOTIF_MAX_RESIDUES) {
            throw coded('INVALID_INPUT',
                `${next.size} substitutions, but a motif holds at most ${MOTIF_MAX_RESIDUES} residues`);
        }
        this.residueAa = [...next.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([column, aa]) => ({ column, aa }));
        return this;
    }

    motif() {
        const substitution = new Map(this.residueAa.map(row => [row.column, row.aa]));
        return residueTokenPairs(this.residueMap, this.columns)
            .map(({ column, token }) => (substitution.has(column)
                ? `${token}:${substitution.get(column)}`
                : token))
            .join(', ');
    }

    mapping({ limit = MOTIF_MAX_RESIDUES } = {}) {
        const tokens = new Map(
            residueTokenPairs(this.residueMap, this.columns).map(pair => [pair.column, pair.token]));
        const substitution = new Map(this.residueAa.map(row => [row.column, row.aa]));
        const shown = this.columns.slice(0, limit).map((column) => {
            const token = tokens.get(column) ?? 'gap';
            if (!substitution.has(column)) return `${column}->${token}`;
            const actual = token === 'gap' ? '' : `(${this.entry.aa?.[column] ?? '?'})`;
            return `${column}->${token}${actual}:${substitution.get(column)}`;
        });
        const more = this.columns.length - shown.length;
        return shown.join(', ') + (more > 0 ? `, +${more} more` : '');
    }

    describe() {
        const residues = getResidueIndices(this.entry.aa, this.columns).map(index => index + 1);
        return {
            name: this.name,
            ticket: this.ticket,
            entry: this.entryIndex,
            entryName: this.entry.name,
            accession: getAccession(this.entry.name),
            isMultimer: !!this.suffix,
            chains: this.residueMap.chains,
            totalColumns: this.entry.aa?.length ?? 0,
            selectedColumns: compressRanges(this.columns),
            residueCount: residues.length,
            gapColumns: this.columns.length - residues.length,
            residueMapping: this.mapping(),
            ...(this.savedAt ? { savedAt: this.savedAt } : { saved: false }),
            motif: this.motif(),
        };
    }

    querySpec() {
        const motif = this.motif();
        return {
            kind: 'fm-entry',
            pdb: mockPDB(this.entry.ca, this.entry.aa.replace(/-/g, ''), 'A'),
            suffix: this.suffix,
            name: this.entry.name,
            motif: motif || undefined,
            motifSource: 'columns',
            ticket: this.ticket ?? undefined,
            lineage: {
                entry: this.entryIndex,
                entryName: this.entry.name,
                columns: compressRanges(this.columns),
                ...(this.residueAa.length ? { residueAa: this.residueAa } : {}),
                ...(this.name ? { selection: this.name } : {}),
            },
        };
    }
}

export async function selectMsaColumns(ctx, ticket, { entry = 0, columns = [], name = 'default' } = {}) {
    return new MsaSelection(
        await getFoldMasonResult(ctx, ticket), { entry, columns, ticket, name });
}

export async function loadMsaSelection(ctx, ticket, name = 'default') {
    const record = await ctx.store.readSelection(ticket, name);
    if (!record) return null;
    if (record.page && record.page !== 'foldmason') {
        throw new Error(`selection "${name}" on ${ticket} is a ${record.page} row selection, `
                        + 'not a column selection');
    }
    return new MsaSelection(await getFoldMasonResult(ctx, ticket), {
        ticket, name,
        entry: record.entry ?? 0,
        columns: record.columns ?? [],
        residueAa: record.residueAa ?? [],
        savedAt: record.updatedAt,
    });
}

export async function saveMsaSelection(ctx, selection, name = selection.name) {
    if (!selection.ticket) {
        throw new Error('this selection has no ticket, so there is nothing to save it against');
    }
    selection.name = name;
    const record = await ctx.store.writeSelection(selection.ticket, name, {
        page: 'foldmason',
        entry: selection.entryIndex,
        columns: selection.columns,
        ...(selection.residueAa.length ? { residueAa: selection.residueAa } : {}),
    });
    selection.savedAt = record.updatedAt;
    return record;
}

export function queryFromMsaSelection(selection) {
    return { label: null, spec: selection.querySpec() };
}
