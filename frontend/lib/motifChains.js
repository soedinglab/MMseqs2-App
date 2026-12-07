import { splitAlphaNum } from './parseResults.js';

/** One motif residue, `A33` or `A33:K`, as { chain, resno }; null for an unmatched `_`. */
function motifResidue(token) {
    const text = String(token ?? '').trim();
    if (text === '' || text === '_') return null;
    const [chain, resno] = splitAlphaNum(text);
    return { chain, resno: Number(resno) };
}

// Query motif chains in file order; target chains in the order of the query residues they match.
export function motifChainOrder(queryResidues, targetResidues, queryChains = []) {
    const split = list => String(list ?? '').split(',');
    const targets = split(targetResidues);
    const rank = (chain) => {
        const i = queryChains.indexOf(chain);
        return i === -1 ? queryChains.length : i;
    };
    const pairs = split(queryResidues)
        .map((token, i) => ({ query: motifResidue(token), target: motifResidue(targets[i]), i }))
        .filter(pair => pair.query)
        .sort((a, b) => rank(a.query.chain) - rank(b.query.chain)
            || a.query.resno - b.query.resno || a.i - b.i);
    const unique = chains => [...new Set(chains)];
    return {
        query: unique(pairs.map(pair => pair.query.chain)),
        target: unique(pairs.filter(pair => pair.target).map(pair => pair.target.chain)),
    };
}

// A structure's motif chains in motifChainOrder's order; `chains` is null when one is missing.
export function motifChainsOf(chains, queryResidues, targetResidues, queryChains) {
    const { target } = motifChainOrder(queryResidues, targetResidues, queryChains);
    const picked = target.map(name => chains.find(c => c.chain === name));
    return { chains: picked.length > 0 && picked.every(Boolean) ? picked : null, names: target };
}

// The query chains the hits' motifs use, in file order.
export function queryMotifChains(queryChains, queryResidueLists) {
    const names = queryChains.map(c => c.chain);
    const used = new Set(queryResidueLists.flatMap(list => (list
        ? motifChainOrder(list, '', names).query : [])));
    return queryChains.filter(c => used.has(c.chain));
}

// Maps each item to the one kept for its target in any database: the highest IDF score.
export function bestHitPerTarget(items, hitOf = item => item) {
    const best = new Map();
    for (const item of items) {
        const target = hitOf(item)?.target;
        if (target == null) continue;
        const kept = best.get(target);
        if (!kept || Number(hitOf(item).idfscore) > Number(hitOf(kept).idfscore)) best.set(target, item);
    }
    return new Map(items.map(item => [item, best.get(hitOf(item)?.target) ?? item]));
}
