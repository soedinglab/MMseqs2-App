// Sorting for the Foldseek / FoldDisco result tables.

export const FOLDSEEK_SORT_KEYS = [
    'qtm', 'ttm', 'target', 'desc', 'tax', 'prob', 'seqId', 'eval', 'score',
];

export const FOLDDISCO_SORT_KEYS = ['target', 'desc', 'tax', 'idf', 'rmsd', 'node'];

// Keys sorted by a precomputed numeric reduction over the group's chains.
const FOLDSEEK_NUMERIC = ['prob', 'seqId', 'score', 'eval', 'qtm', 'ttm'];
const FOLDDISCO_NUMERIC = { idf: 'idfscore', rmsd: 'rmsd', node: 'nodecount' };
// Keys sorted by a string field on the group's first chain.
const STRING_FIELD = { target: 'target', desc: 'description', tax: 'taxName' };

export function rowFieldForSortKey(sortKey, tool = 'foldseek') {
    if (STRING_FIELD[sortKey]) return STRING_FIELD[sortKey];
    if (tool === 'folddisco') return FOLDDISCO_NUMERIC[sortKey] ?? sortKey;
    if (sortKey === 'qtm') return 'complexqtm';
    if (sortKey === 'ttm') return 'complexttm';
    return FOLDSEEK_NUMERIC.includes(sortKey) ? sortKey : sortKey;
}

function groupNumericValue(group, field, useMin) {
    if (!group || group.length === 0) return NaN;
    if (group.length === 1) return Number(group[0][field]);
    let best = Number(group[0][field]);
    for (let i = 1; i < group.length; i++) {
        const v = Number(group[i][field]);
        if (useMin ? v < best : v > best) best = v;
    }
    return best;
}

export function buildSortBucket(alignments, sortKey, { mode = '', isComplex = false, tool = 'foldseek' } = {}) {
    if (!alignments || STRING_FIELD[sortKey]) return null;
    let field = null;
    let useMin = false;
    if (tool === 'folddisco') {
        field = FOLDDISCO_NUMERIC[sortKey] || null;
    } else if (sortKey === 'prob' || sortKey === 'seqId' || sortKey === 'score') {
        field = sortKey;
    } else if (sortKey === 'eval') {
        field = 'eval';
        useMin = mode !== 'tmalign' && mode !== 'lolalign';
    } else if (isComplex && sortKey === 'qtm') {
        field = 'complexqtm';
    } else if (isComplex && sortKey === 'ttm') {
        field = 'complexttm';
    }
    if (!field) return null;

    const bucket = Object.create(null);
    for (const k in alignments) {
        bucket[k] = groupNumericValue(alignments[k], field, useMin);
    }
    return Object.freeze(bucket);
}

export function buildSortCache(alignments, { mode = '', isComplex = false, tool = 'foldseek' } = {}) {
    const cache = {};
    if (!alignments) return cache;
    const opts = { mode, isComplex, tool };

    if (tool === 'folddisco') {
        for (const key of Object.keys(FOLDDISCO_NUMERIC)) {
            cache[key] = buildSortBucket(alignments, key, opts);
        }
        return Object.freeze(cache);
    }

    cache.prob = buildSortBucket(alignments, 'prob', opts);
    cache.seqId = buildSortBucket(alignments, 'seqId', opts);
    cache.score = buildSortBucket(alignments, 'score', opts);
    cache.eval = buildSortBucket(alignments, 'eval', opts);
    if (isComplex) {
        cache.qtm = buildSortBucket(alignments, 'qtm', opts);
        cache.ttm = buildSortBucket(alignments, 'ttm', opts);
    }
    return Object.freeze(cache);
}

/** Default direction when a sort key is first selected. -1 descending, 1 ascending. */
export function defaultSortOrder(sortKey, { mode = '' } = {}) {
    switch (sortKey) {
        case 'target':
        case 'desc':
        case 'tax':
        case 'rmsd':
            return 1;
        case 'eval':
            return mode === 'tmalign' || mode === 'lolalign' ? -1 : 1;
        default:
            return -1;
    }
}

export function makeComparator(alignments, sortKey, sortOrder, cache, opts = null) {
    const stringField = STRING_FIELD[sortKey];
    if (stringField) {
        return (a, b) => sortOrder * String(alignments[a][0][stringField] ?? '')
            .localeCompare(String(alignments[b][0][stringField] ?? ''));
    }
    const bucket = (cache && sortKey in cache)
        ? cache[sortKey]
        : (cache || (opts ? buildSortBucket(alignments, sortKey, opts) : null));
    if (bucket) {
        return (a, b) => sortOrder * (bucket[a] - bucket[b]);
    }
    // Unknown key — preserve input order rather than throwing, so a bad sortKey degrades
    // to "unsorted" instead of blanking the table.
    return () => 0;
}

/** Returns group ids (numbers), sorted. Never positions. */
export function sortIndices(alignments, sortKey, sortOrder, opts = {}) {
    if (!alignments) return [];
    const cache = opts.cache || buildSortCache(alignments, opts);
    return Object.keys(alignments)
        .map(Number)
        .sort(makeComparator(alignments, sortKey, sortOrder, cache));
}

export function isValidSortKey(sortKey, tool = 'foldseek') {
    const keys = tool === 'folddisco' ? FOLDDISCO_SORT_KEYS : FOLDSEEK_SORT_KEYS;
    return keys.includes(sortKey);
}

export function createSortMemo() {
    let store = new Map();
    return {
        get(cacheKey, alignments, sortKey, sortOrder, opts) {
            const k = `${cacheKey}|${sortKey}|${sortOrder}`;
            if (!store.has(k)) store.set(k, sortIndices(alignments, sortKey, sortOrder, opts));
            return store.get(k);
        },
        clear() { store = new Map(); },
    };
}
