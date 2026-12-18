import {
    parseResults, parseResultsFoldDisco, listChains, normalizePdb, modelCount, queryStructureToSend,
    queryNameParts, targetChain, pathForTicket,
} from '../shared/web.js';
import { createResultTable } from './table.js';
import { fetchFoldDiscoStructure } from '../submit/structures.js';
import { TERMINAL_STATUSES, SINGLE_UNIT_KINDS, kindForJobType, normalizeQueryIdx } from './facts.js';
import { resultSummary, notReadySummary } from './summary.js';
import { coded } from '../shared/errors.js';

const PARSED_CACHE_SIZE = 16;

const ROSTER_PAGE = 1000;
const ROSTER_MAX_PAGES = 64;

async function readQueryRoster(backend, ticket) {
    const byIdx = new Map();
    let groupBySet = false;

    for (let page = 0; page < ROSTER_MAX_PAGES; page++) {
        const response = await backend.getQueries(ticket, { limit: ROSTER_PAGE, page });
        groupBySet = Boolean(response?.groupBySet);
        for (const row of response?.lookup ?? []) {
            const queryIdx = groupBySet ? row.set : row.id;
            if (typeof queryIdx !== 'number' || byIdx.has(queryIdx)) continue;
            const { model, chain } = queryNameParts(row.name);
            byIdx.set(queryIdx, { queryIdx, chain: groupBySet ? null : chain, model });
        }
        if (!response?.hasNext) break;
    }

    const items = [...byIdx.values()].sort((a, b) => a.queryIdx - b.queryIdx);
    return { count: items.length, items, groupBySet };
}

async function memo(ctx, key, load) {
    const cache = ctx.parsedResults;
    if (cache.has(key)) return cache.get(key);
    const value = await load();
    if (cache.size >= PARSED_CACHE_SIZE) cache.delete(cache.keys().next().value);
    cache.set(key, value);
    return value;
}

export async function pollTicket(ctx, ticket) {
    const res = await ctx.backend.pollTicket(ticket);
    await ctx.store.writeTicket(ticket, {
        lastStatus: res.status,
        lastPolledAt: new Date().toISOString(),
    });
    return res;
}

export async function resultUrl(ctx, ticket, { entry = 0 } = {}) {
    const { type } = await getTicketType(ctx, ticket).catch(() => ({ type: null }));
    return `${ctx.backend.baseUrl}${pathForTicket(ticket, type, { entry })}`;
}

export async function getTicketType(ctx, ticket) {
    const cached = await ctx.store.readTicket(ticket);
    if (cached?.jobType) return { type: cached.jobType };
    const res = await ctx.backend.getTicketType(ticket);
    let kind = null;
    try { kind = kindForJobType(res.type); } catch { /* unsupported: kind stays null */ }
    await ctx.store.writeTicket(ticket, { jobType: res.type, kind });
    return res;
}

export function getTicketRecord(ctx, ticket) {
    return ctx.store.readTicket(ticket);
}

export async function getResult(ctx, ticket, entry = 0) {
    const data = await memo(ctx, `search:${ticket}:${entry}`, async () => {
        const cached = await ctx.store.readResult(ticket, 'search', entry);
        if (cached) return cached;
        const value = parseResults(await ctx.backend.getResult(ticket, entry));
        await ctx.store.writeResult(ticket, 'search', entry, value);
        return value;
    });
    return createResultTable(data, { ticket, queryIdx: entry });
}

export function getFoldMasonResult(ctx, ticket) {
    return memo(ctx, `foldmason:${ticket}`, async () => {
        const cached = await ctx.store.readResult(ticket, 'foldmason');
        if (cached) return cached;
        const res = await ctx.backend.getFoldMasonResult(ticket);
        await ctx.store.writeResult(ticket, 'foldmason', 0, res);
        return res;
    });
}

export async function getFoldDiscoResult(ctx, ticket) {
    const data = await memo(ctx, `folddisco:${ticket}`, async () => {
        const cached = await ctx.store.readResult(ticket, 'folddisco');
        if (cached) return cached;
        const value = parseResultsFoldDisco(await ctx.backend.getFoldDiscoResult(ticket));
        await ctx.store.writeResult(ticket, 'folddisco', 0, value);
        return value;
    });
    return createResultTable(data, { ticket, queryIdx: 0, tool: 'folddisco' });
}

export async function getResultTable(ctx, ticket, { queryIdx = 0 } = {}) {
    const { type } = await getTicketType(ctx, ticket);
    return type === 'folddisco'
        ? getFoldDiscoResult(ctx, ticket)
        : getResult(ctx, ticket, queryIdx);
}

export function getFoldDiscoTargetStructure(ctx, ticket, opts) {
    return fetchFoldDiscoStructure(ctx.backend.request, ticket, opts);
}

/** null when the ticket has no query roster, as FoldMason and FoldDisco do not. */
function getQueryRoster(ctx, ticket) {
    return readQueryRoster(ctx.backend, ticket).catch(() => null);
}

export async function getHitChains(ctx, ticket, { queryIdx = 0, db, idx } = {}) {
    if (db === undefined || idx === undefined) {
        throw new Error('getHitChains({ db, idx }) is required');
    }
    const rows = await ctx.backend.getHitRows(ticket, { queryIdx, db, idx });
    if (!Array.isArray(rows) || rows.length === 0) {
        throw new Error(`no hit at index ${idx} in ${db} for ticket ${ticket}`);
    }
    return rows.map(r => ({
        ca: r.tCa, seq: r.tSeq, chain: targetChain(r.target), target: r.target,
    }));
}

// With a queryIdx, only what that query searched: one model of an ensemble, and one chain when the
// search split the upload by chain.
export async function getQueryStructure(ctx, ticket, { encodeComplex = true, queryIdx = null } = {}) {
    const upload = normalizePdb(await ctx.backend.getQueryStructure(ticket));
    const ensemble = queryIdx !== null && modelCount(upload) > 1;
    const split = queryIdx !== null && (ensemble || (await listChains(upload)).length > 1);
    const part = split ? await queryPart(ctx, ticket, queryIdx, { ensemble }) : null;
    const built = await queryStructureToSend(upload, {
        model: part?.model ?? null, chain: part?.chain ?? null, index: queryIdx,
        perChain: !!part?.perChain, encode: encodeComplex,
    });
    return {
        name: built.name, content: built.text,
        ...(built.chains ? { chains: built.chains } : {}),
        ...(built.renamed ? { renamedChains: built.renamed } : {}),
    };
}

// A search splits the upload into a query per chain, and any search into one per model.
async function queryPart(ctx, ticket, queryIdx, { ensemble = false } = {}) {
    const { type } = await getTicketType(ctx, ticket);
    const perChain = kindForJobType(type) === 'search';
    if (!perChain && !ensemble) return null;

    const roster = await getQueryRoster(ctx, ticket);
    if (!roster || roster.count <= 1) return null;

    const item = roster.items.find(q => q.queryIdx === queryIdx);
    return { model: item?.model ?? null, chain: perChain ? item?.chain ?? null : null, perChain };
}

export async function resolveUnit(ctx, ticket, queryIdx = 0) {
    const { type: jobType } = await getTicketType(ctx, ticket);
    const { queryIdx: index } = normalizeQueryIdx(jobType, queryIdx);
    const kind = kindForJobType(jobType);

    const roster = SINGLE_UNIT_KINDS.has(kind) ? null : await getQueryRoster(ctx, ticket);
    if (roster && roster.count > 0 && !roster.items.some(q => q.queryIdx === index)) {
        const valid = roster.items.map(q => q.queryIdx).join(', ');
        throw coded('QUERY_IDX_OUT_OF_RANGE',
            `queryIdx ${index} is not in ${ticket}: it holds ${roster.count} `
            + `quer${roster.count === 1 ? 'y' : 'ies'}, addressed by ${valid}`);
    }

    const cached = await ctx.store.readTicket(ticket).catch(() => null);
    const status = TERMINAL_STATUSES.has(cached?.lastStatus)
        ? cached.lastStatus
        : (await pollTicket(ctx, ticket)).status;
    const unit = {
        ticket, jobType, kind, status, queryIdx: index, record: cached,
        ...(roster ? { queries: roster } : {}),
    };
    if (status !== 'COMPLETE') return unit;

    if (kind === 'foldmason') unit.foldMasonResult = await getFoldMasonResult(ctx, ticket);
    else if (kind === 'folddisco') unit.table = await getFoldDiscoResult(ctx, ticket);
    else unit.table = await getResult(ctx, ticket, index);
    unit.record = await ctx.store.readTicket(ticket).catch(() => cached);
    return unit;
}

export async function getResultSummary(ctx, ticket, queryIdx = 0) {
    const unit = await resolveUnit(ctx, ticket, queryIdx);
    if (unit.status !== 'COMPLETE') return notReadySummary(unit);
    const [catalog, selections] = await Promise.all([
        ctx.backend.getDatabases().catch(() => null),
        ctx.store.listSelections(ticket).catch(() => []),
    ]);
    return resultSummary({ ...unit, catalog, selections, configuredCap: ctx.resultRowCap });
}
