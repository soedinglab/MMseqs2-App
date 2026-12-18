import { bestHitPerTarget, getAccession } from '../shared/web.js';
import { motifFromTargetResidues } from '../submit/motif.js';
import { idForHit } from '../results/table.js';
import { getFoldDiscoTargetStructure, getHitChains } from '../results/results.js';

class HitSelection {
    constructor(table, ids = [], { name = 'default', savedAt = null } = {}) {
        this.table = table;
        this.name = name;
        this.savedAt = savedAt;
        this.ids = [];
        this.add(ids);
    }

    normalizeIds(spec = {}) {
        const ids = Array.isArray(spec) ? spec : spec?.ids;
        if (!Array.isArray(ids)) throw new Error('a selection requires an explicit ids array');
        return this.table.rows(ids).map(row => row.id);
    }

    add(spec) {
        const seen = new Set(this.ids);
        for (const id of this.normalizeIds(spec)) {
            if (!seen.has(id)) this.ids.push(id);
            seen.add(id);
        }
        return this;
    }

    remove(spec) {
        const remove = new Set(this.normalizeIds(spec));
        this.ids = this.ids.filter(id => !remove.has(id));
        return this;
    }

    clear() {
        this.ids = [];
        return this;
    }

    rows() {
        return this.table.rows(this.ids);
    }

    describe() {
        const entries = this.rows().map(row => ({
            id: row.id,
            db: row.db,
            target: row.head?.target ?? row.head?.targetname ?? null,
            name: getAccession(row.head?.target ?? ''),
            ...(this.table.tool === 'folddisco' ? {} : { chainCount: row.chains.length }),
        }));
        const counts = new Map();
        for (const entry of entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
        const duplicateNames = [...counts.entries()]
            .filter(([, count]) => count > 1)
            .map(([name, count]) => ({ name, count }));
        return {
            name: this.name,
            ticket: this.table.ticket,
            queryIdx: this.table.queryIdx,
            page: this.table.tool,
            size: entries.length,
            ...(this.savedAt ? { savedAt: this.savedAt } : { saved: false }),
            databases: [...new Set(entries.map(entry => entry.db))],
            ...(duplicateNames.length ? { duplicateNames } : {}),
            entries,
        };
    }
}

export function createHitSelection(table, ids = [], options = {}) {
    return new HitSelection(table, ids, options);
}

export async function queryFromRow(ctx, row) {
    const { table, head } = row;
    if (!head) throw new Error(`no hit ${row.id} in this result`);
    const label = head.target ?? head.targetname ?? row.id;
    if (table.tool === 'folddisco') {
        return {
            label,
            spec: {
                kind: 'structure',
                text: await getFoldDiscoTargetStructure(ctx, table.ticket,
                    { id: idForHit(head, row.db), database: row.db }),
                name: getAccession(head.target ?? label),
                motif: motifFromTargetResidues(head.targetresidues) || undefined,
                motifResidues: { query: head.queryresidues, target: head.targetresidues },
                db: row.db,
                ticket: table.ticket,
                lineage: { queryIdx: table.queryIdx, rowId: row.id, db: row.db },
            },
        };
    }
    return {
        label,
        spec: {
            kind: 'chains',
            chains: await getHitChains(ctx, table.ticket, {
                queryIdx: table.queryIdx, db: row.db, idx: Number(row.groupId),
            }),
            db: row.db,
            accession: getAccession(head.target ?? label),
            ticket: table.ticket,
            lineage: { queryIdx: table.queryIdx, rowId: row.id, db: row.db },
        },
    };
}

export async function loadHitSelection(ctx, table, name = 'default') {
    const record = await ctx.store.readSelection(table.ticket, name);
    return record
        ? createHitSelection(table, record.ids ?? [], { name, savedAt: record.updatedAt })
        : null;
}

export async function saveHitSelection(ctx, selection, name = selection.name) {
    selection.name = name;
    const { table } = selection;
    const record = await ctx.store.writeSelection(table.ticket, name, {
        queryIdx: table.queryIdx, page: table.tool, ids: selection.ids,
    });
    selection.savedAt = record.updatedAt;
    return record;
}

// With bestPerTarget, a FoldDisco selection keeps one hit per target in any database, the one with
// the highest IDF score, and records `positions`, each query's place in the selection, and `dropped`.
export async function querySetFromSelection(ctx, selection, { bestPerTarget = false } = {}) {
    const rows = selection.rows();
    const kept = bestPerTarget && selection.table.tool === 'folddisco'
        ? bestHitPerTarget(rows, row => row.head)
        : null;
    const keeps = row => !kept || kept.get(row) === row;
    const positions = rows.flatMap((row, index) => (keeps(row) ? [index] : []));
    const dropped = rows.flatMap((row, index) => (keeps(row) ? [] : [{
        index,
        name: row.head?.target ?? row.id,
        reason: `${kept.get(row).id} on the same target has the highest IDF score`,
    }]));
    const queries = await Promise.all(positions.map(index => queryFromRow(ctx, rows[index])));
    return {
        queries,
        ticket: selection.table.ticket,
        tool: selection.table.tool,
        queryIdx: selection.table.queryIdx,
        description: selection.describe(),
        ...(dropped.length ? { positions, dropped } : {}),
    };
}
