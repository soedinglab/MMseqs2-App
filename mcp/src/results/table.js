import { createSortMemo, defaultSortOrder } from '../shared/web.js';
import { defaultSortKey } from './metrics.js';
import { isComplexResult } from './facts.js';

export function idForHit(hit, database) {
    return String(database).startsWith('pdb') ? hit.target : hit.dbkey;
}

function parseRowId(id) {
    if (typeof id === 'string') {
        const hash = id.indexOf('#');
        if (hash === -1) throw new Error(`not a row id: ${id} (expected "db#index")`);
        return [id.slice(0, hash), id.slice(hash + 1)];
    }
    if (Array.isArray(id) && id.length === 2) return id;
    if (id && typeof id === 'object') return [id.db, id.idx];
    throw new Error(`not a row id: ${JSON.stringify(id)}`);
}

class Row {
    constructor(table, dbIdx, groupId, chains) {
        this.table = table;
        this.dbIdx = dbIdx;
        this.groupId = String(groupId);
        this.id = `${dbIdx}#${groupId}`;
        this.db = table.raw.results[dbIdx].db;
        this.chains = chains;
        this.head = chains[0] ?? null;
    }
}

class ResultTable {
    constructor(parsed, { ticket, queryIdx = 0, tool = 'foldseek' } = {}) {
        this.raw = parsed;
        this.ticket = ticket;
        this.queryIdx = queryIdx;
        this.tool = tool;
        this.mode = parsed?.mode ?? '';
        this.databases = (parsed?.results ?? []).map(result => result.db);
        this.isComplex = isComplexResult(parsed);
        this.sortMemo = createSortMemo();
    }

    topRowIds() {
        const out = new Map();
        for (let dbIdx = 0; dbIdx < (this.raw?.results ?? []).length; dbIdx++) {
            const alignments = this.raw.results[dbIdx].alignments || {};
            const key = defaultSortKey({
                tool: this.tool, mode: this.mode, isComplex: this.isComplex,
            });
            const order = defaultSortOrder(key, { mode: this.mode });
            const sorted = this.sortMemo.get(`${dbIdx}:${this.mode}`, alignments, key, order, {
                mode: this.mode, isComplex: this.isComplex, tool: this.tool,
            });
            out.set(dbIdx, sorted.length ? `${dbIdx}#${sorted[0]}` : null);
        }
        return out;
    }

    row(id) {
        const [db, idx] = parseRowId(id);
        const results = this.raw?.results ?? [];
        const byName = results.findIndex(result => result.db === db);
        const asIndex = Number(db);
        const dbIdx = byName !== -1 ? byName
            : Number.isInteger(asIndex) && asIndex >= 0 && asIndex < results.length ? asIndex : null;
        if (dbIdx === null) {
            throw new Error(`unknown database: ${db}. Available: ${this.databases.join(', ')}`);
        }
        const group = results[dbIdx].alignments?.[String(idx)];
        if (group === undefined) throw new Error(`no hit ${idx} in ${results[dbIdx].db}`);
        return new Row(this, dbIdx, idx, Array.isArray(group) ? group : [group]);
    }

    rows(ids) {
        return (ids ?? []).map(id => this.row(id));
    }
}

export const createResultTable = (parsed, options) => new ResultTable(parsed, options);
export const topRowIds = table => table.topRowIds();
