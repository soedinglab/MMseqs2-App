import { computeMetricsCpu, decodeConservation, entryChainMap } from '../shared/web.js';
import { aminoAcidAlphabet, threeDIAlphabet } from 'msa-webgpu';
import { compressRanges } from '../shared/ranges.js';

const REPRESENTATIONS = {
    aa: { alphabet: aminoAcidAlphabet, field: 'aa' },
    '3di': { alphabet: threeDIAlphabet, field: 'ss' },
};

const COLUMN_METRICS = [
    'lddt', 'quality', 'conservation', 'consensus', 'occupancy', 'entropy', 'informationContent',
];

const MISSING_LDDT = -1;
const MAX_LETTERS = 5;

function prepare(foldMasonResult) {
    const spec = REPRESENTATIONS.aa;
    const entries = foldMasonResult?.entries ?? [];
    const sequences = entries.map(e => e[spec.field]).filter(s => typeof s === 'string');
    if (sequences.length === 0) {
        return {
            error: entries.length
                ? `this alignment has no "${spec.field}" sequences for the aa representation`
                : 'this result has no entries',
            entryCount: entries.length,
        };
    }

    const symbols = spec.alphabet.symbols.slice(0, spec.alphabet.metricConfig.coreSize);
    const metrics = computeMetricsCpu(sequences, { symbols, alphabet: spec.alphabet });
    const scores = Array.isArray(foldMasonResult?.scores) ? foldMasonResult.scores : [];

    const value = {
        lddt: c => (Number.isFinite(scores[c]) && scores[c] !== MISSING_LDDT ? scores[c] : null),
        quality: c => metrics.quality?.[c] ?? null,
        conservation: c => metrics.conservationScore?.[c] ?? null,
        occupancy: c => metrics.occupancy[c],
        entropy: c => metrics.entropy[c],
        informationContent: c => metrics.informationContentRaw[c],
    };
    const available = COLUMN_METRICS.filter(m => (
        m === 'consensus' ? true
            : m === 'lddt' ? scores.length > 0
                : m === 'conservation' ? !!metrics.conservationScore
                    : m === 'quality' ? !!metrics.quality
                        : true
    ));

    return { sequences, symbols, metrics, value, available };
}

export function foldMasonColumns(foldMasonResult) {
    const prepared = prepare(foldMasonResult);
    if (prepared.error) return prepared;
    const { symbols, metrics, value, available } = prepared;

    const rows = Array.from({ length: metrics.occupancy.length }, (_, c) => {
        const row = { column: c };
        for (const metric of available) {
            if (metric === 'consensus') {
                const idx = metrics.consensusIndex[c];
                const counts = metrics.counts[c];
                const nonGap = counts.reduce((a, b) => a + b, 0);
                const present = counts
                    .map((count, i) => ({ glyph: symbols[i], count }))
                    .filter(l => l.count > 0)
                    .sort((a, b) => b.count - a.count);
                row.consensus = {
                    glyph: metrics.consensusTie[c] === 1 ? '+' : (idx < symbols.length ? symbols[idx] : null),
                    modalFractionNonGap: metrics.modalFractionNonGap[c],
                    nonGapCount: nonGap,
                    letters: present.slice(0, MAX_LETTERS).map(l => ({
                        glyph: l.glyph, count: l.count, logoFraction: nonGap ? l.count / nonGap : 0,
                    })),
                };
                if (present.length > MAX_LETTERS) row.consensus.lettersTruncated = present.length;
            } else if (metric === 'conservation') {
                row.conservation = decodeConservation(metrics.conservationMask[c], metrics.conservationScore[c]);
            } else {
                row[metric] = value[metric](c);
            }
        }
        return row;
    });
    return { rows };
}

export function foldMasonFasta(foldMasonResult, representation) {
    const { field } = REPRESENTATIONS[representation];
    const records = (foldMasonResult?.entries ?? [])
        .filter(entry => typeof entry?.[field] === 'string')
        .map(entry => `>${entry.name}\n${entry[field]}`);
    return { returned: records.length, fasta: records.length ? `${records.join('\n')}\n` : '' };
}

export function foldMasonEntries(foldMasonResult) {
    const all = foldMasonResult?.entries ?? [];
    return {
        totalEntries: all.length,
        columns: all[0]?.aa?.length ?? 0,
        entries: all.map((e, index) => ({
            index,
            name: e.name,
            residueCount: typeof e.aa === 'string' ? e.aa.replace(/-/g, '').length : null,
            alignedLength: e.aa?.length ?? null,
            has: ['aa', 'ss', 'ca'].filter(f => typeof e[f] === 'string' && e[f].length > 0),
        })),
    };
}

const SCALAR_METRICS = COLUMN_METRICS.filter(m => m !== 'consensus');

function statOf(values) {
    const real = values.filter(v => typeof v === 'number' && Number.isFinite(v));
    if (!real.length) return null;
    const sum = real.reduce((a, b) => a + b, 0);
    return {
        min: +Math.min(...real).toFixed(4),
        max: +Math.max(...real).toFixed(4),
        mean: +(sum / real.length).toFixed(4),
        missing: values.length - real.length,
    };
}

export function foldMasonSummary(foldMasonResult) {
    const prepared = prepare(foldMasonResult);
    if (prepared.error) return prepared;
    const { sequences, metrics, value, available } = prepared;

    const entries = foldMasonResult?.entries ?? [];
    const total = metrics.occupancy.length;
    const columnsOf = metric => Array.from({ length: total }, (_, c) => value[metric](c));
    return {
        representation: 'aa',
        entryCount: sequences.length,
        totalColumns: total,
        hasCoordinates: entries.some(e => typeof e.ca === 'string' && e.ca.length > 0),
        hasTree: typeof foldMasonResult?.tree === 'string' && foldMasonResult.tree.length > 0,
        metrics: available,
        stats: Object.fromEntries(
            available.filter(m => SCALAR_METRICS.includes(m)).map(m => [m, statOf(columnsOf(m))]),
        ),
        statistics: foldMasonResult?.statistics ?? null,
    };
}

const SUFFIX_DELIMITER = '-_-_-_';

export function suffixOf(name) {
    return String(name).includes(SUFFIX_DELIMITER) ? String(name).split(SUFFIX_DELIMITER)[1] : '';
}

export function msaResidueMap(foldMasonResult, entryIndex = 0) {
    const entries = foldMasonResult?.entries ?? [];
    const data = entries[entryIndex];
    if (!data) {
        throw new Error(`no entry ${entryIndex} in this alignment (it has ${entries.length})`);
    }
    const aligned = typeof data.aa === 'string' ? data.aa : '';
    const suffix = data.suffix ?? suffixOf(data.name);
    const map = entryChainMap(aligned, suffix);

    const occupied = [];
    const tokens = [];
    const gaps = [];
    let residueIndex = 0;
    for (let c = 0; c < aligned.length; c++) {
        if (aligned[c] === '-') { gaps.push(c); continue; }
        residueIndex += 1;
        occupied.push(c);
        tokens.push(`${map.chains[residueIndex]}${map.resns[residueIndex]}`);
    }

    return {
        entryIndex,
        entryName: data.name ?? null,
        suffix,
        isMultimer: !!suffix,
        totalColumns: aligned.length,
        residueCount: residueIndex,
        chains: [...new Set(tokens.map(t => t.replace(/[0-9]+$/, '')))],
        chainBoundaries: map.chainInfo,
        occupiedColumns: compressRanges(occupied),
        tokens,
        gaps: compressRanges(gaps),
    };
}
