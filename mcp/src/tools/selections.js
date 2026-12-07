import { getResultTable } from '../results/results.js';
import { createHitSelection, loadHitSelection, saveHitSelection } from '../selections/hits.js';
import { selectMsaColumns, loadMsaSelection, saveMsaSelection } from '../selections/columns.js';
import { expandRanges } from '../shared/ranges.js';
import { coded } from '../shared/errors.js';
import { TICKET, QUERY_IDX, NAME, refuseForeign } from './args.js';

function confirm(selection, rejected = []) {
    const { name, size } = selection.describe();
    return { name, size, ...(rejected.length ? { rejected } : {}) };
}

function describe(selection, maxEntries) {
    const full = selection.describe();
    const entries = full.entries.slice(0, Math.max(0, maxEntries));
    return {
        ...full,
        entries,
        ...(full.entries.length > entries.length ? { entriesTruncated: full.entries.length } : {}),
    };
}

export function selectionTools(ctx) {
    return [
        {
            name: 'select_hits',
            description: 'Name a set of hits so send_to can forward them. Saved against the ticket. ' +
                         'Ids are the "dbIndex#rowIndex" form the exported rows carry.',
            inputSchema: {
                type: 'object',
                required: ['ticketId'],
                properties: {
                    ticketId: TICKET,
                    queryIdx: QUERY_IDX,
                    name: NAME,
                    action: {
                        type: 'string',
                        enum: ['set', 'add', 'remove', 'clear', 'copy', 'describe', 'list', 'delete'],
                        description: 'Default "set". "copy" duplicates fromName, leaving it untouched.',
                    },
                    ids: { type: 'array', items: { type: 'string' }, description: 'e.g. ["8#0","8#5"].' },
                    fromName: { type: 'string', description: 'copy: the selection to copy.' },
                    maxEntries: { type: 'number', description: 'describe: entries listed back; default 25.' },
                },
            },
            async handler(args) {
                const { ticketId, queryIdx = 0, name = 'default', action = 'set', ids = [], fromName,
                    maxEntries = 25 } = args;
                refuseForeign(args, ['columns', 'ranges', 'motif'], 'select_hits');

                const table = await getResultTable(ctx, ticketId, { queryIdx });
                if (action === 'list') return { ticketId, selections: await ctx.store.listSelections(ticketId) };
                if (action === 'delete') return { name, deleted: await ctx.store.deleteSelection(ticketId, name) };
                if (action === 'copy') {
                    if (!fromName) throw coded('INVALID_INPUT', 'copy needs fromName and name');
                    const record = await ctx.store.copySelection(ticketId, fromName, name);
                    return { name, size: record.ids?.length ?? 0 };
                }

                const existing = await loadHitSelection(ctx, table, name);
                if (action === 'describe') {
                    if (!existing) throw coded('SELECTION_NOT_FOUND', `no selection "${name}" on ${ticketId}`);
                    return describe(existing, maxEntries);
                }
                if (['set', 'add', 'remove'].includes(action) && ids.length === 0) {
                    throw coded('INVALID_INPUT', `${action} needs ids; use "clear" to empty a selection`);
                }

                const accepted = [];
                const rejected = [];
                for (const id of ids) {
                    try { accepted.push(table.row(id).id); }
                    catch (err) { rejected.push({ id, reason: err.message }); }
                }

                const selection = existing ?? createHitSelection(table, [], { name });
                if (action === 'set') selection.clear().add(accepted);
                else if (action === 'add') selection.add(accepted);
                else if (action === 'remove') selection.remove(accepted);
                else if (action === 'clear') selection.clear();

                await saveHitSelection(ctx, selection, name);
                return confirm(selection, rejected);
            },
        },

        {
            name: 'select_msa_columns',
            description: 'Name a set of alignment columns and see the motif they derive. ' +
                         'Saved against the ticket, ready for send_to.',
            inputSchema: {
                type: 'object',
                required: ['ticketId'],
                properties: {
                    ticketId: TICKET,
                    name: NAME,
                    action: {
                        type: 'string',
                        enum: ['set', 'add', 'remove', 'clear', 'copy', 'describe', 'list', 'delete'],
                        description: 'Default "set". "copy" duplicates fromName, leaving it untouched.',
                    },
                    entry: { type: 'number', description: 'Which entry the residues are read off; default 0.' },
                    columns: { type: 'array', items: { type: 'number' }, description: 'Column indices.' },
                    ranges: { type: 'array', items: { type: 'string' }, description: 'Columns as ranges, e.g. ["12-28"].' },
                    residues: {
                        type: 'array',
                        description: 'Substitutions on selected columns: [{column, aa}]; aa null clears one.',
                        items: {
                            type: 'object',
                            required: ['column'],
                            properties: {
                                column: { type: 'number' },
                                aa: {
                                    type: ['string', 'null'],
                                    description: 'One of ACDEFGHIKLMNPQRSTVWYXpnhba',
                                },
                            },
                        },
                    },
                    fromName: { type: 'string', description: 'copy: the selection to copy.' },
                },
            },
            async handler(args) {
                const { ticketId, name = 'default', action = 'set', entry, columns, ranges, residues,
                    fromName } = args;
                refuseForeign(args, ['ids', 'motif'], 'select_msa_columns');

                if (action === 'list') return { ticketId, selections: await ctx.store.listSelections(ticketId) };
                if (action === 'delete') {
                    return { ticketId, name, deleted: await ctx.store.deleteSelection(ticketId, name) };
                }
                if (action === 'copy') {
                    if (!fromName) throw coded('INVALID_INPUT', 'copy needs fromName and name');
                    const record = await ctx.store.copySelection(ticketId, fromName, name);
                    return { name, size: record.columns?.length ?? 0 };
                }

                const existing = await loadMsaSelection(ctx, ticketId, name);
                if (action === 'describe') {
                    if (!existing) throw coded('SELECTION_NOT_FOUND', `no selection "${name}" on ${ticketId}`);
                    return existing.describe();
                }

                const selection = existing
                    ?? await selectMsaColumns(ctx, ticketId, { entry: entry ?? 0, columns: [], name });
                if (entry !== undefined) selection.setEntry(entry);

                const picked = [...(columns ?? []), ...expandRanges(ranges ?? [])];
                // Allow empty columns only when another selection field changes.
                if (['set', 'add', 'remove'].includes(action) && picked.length === 0
                    && entry === undefined && residues === undefined) {
                    throw coded('INVALID_INPUT',
                        `${action} needs columns or ranges; use "clear" to empty a selection`);
                }
                const annotated = selection.residueAa.map(r => r.column);
                if (action === 'set') selection.setColumns(picked);
                else if (action === 'add') selection.addColumns(picked);
                else if (action === 'remove') selection.removeColumns(picked);
                else if (action === 'clear') selection.setColumns([]);

                const kept = new Set(selection.residueAa.map(r => r.column));
                const orphaned = annotated.filter(c => !kept.has(c));

                if (residues !== undefined) selection.setSubstitutions(residues);
                await saveMsaSelection(ctx, selection, name);
                const full = selection.describe();
                return {
                    name: full.name,
                    entryName: full.entryName,
                    selectedColumns: full.selectedColumns,
                    residueCount: full.residueCount,
                    gapColumns: full.gapColumns,
                    residueMapping: full.residueMapping,
                    motif: full.motif,
                    ...(orphaned.length ? { droppedSubstitutions: orphaned } : {}),
                };
            },
        },
    ];
}
