import { getResultTable } from '../results/results.js';
import { queryFromRow, querySetFromSelection, loadHitSelection } from '../selections/hits.js';
import { loadMsaSelection, queryFromMsaSelection } from '../selections/columns.js';
import { DESTINATIONS, sendQuery, sendQuerySet } from '../submit/submits.js';
import { coded } from '../shared/errors.js';
import { TICKET, QUERY_IDX, DATABASES, TAX_FILTER, EMAIL, NAME, refuseForeign } from './args.js';

export function sendToTool(ctx) {
    const resolveSource = async (from, tool) => {
        const { type, ticketId, queryIdx = 0, rowId, name = 'default' } = from ?? {};
        if (type === 'row') {
            const table = await getResultTable(ctx, ticketId, { queryIdx });
            return queryFromRow(ctx, table.row(rowId));
        }
        if (type === 'selection') {
            const table = await getResultTable(ctx, ticketId, { queryIdx });
            const selection = await loadHitSelection(ctx, table, name);
            if (!selection) {
                throw coded('SELECTION_NOT_FOUND',
                    `no selection "${name}" on ${ticketId} — make one with select_hits`);
            }
            if (selection.ids.length === 0) throw coded('INVALID_INPUT', `selection "${name}" is empty`);
            return querySetFromSelection(ctx, selection, { bestPerTarget: tool === 'foldmason' });
        }
        if (type === 'msaColumns') {
            const selection = await loadMsaSelection(ctx, ticketId, name);
            if (!selection) {
                throw coded('SELECTION_NOT_FOUND',
                    `no column selection "${name}" on ${ticketId} — make one with select_msa_columns`);
            }
            return queryFromMsaSelection(selection);
        }
        throw coded('INVALID_INPUT', `unknown source type ${JSON.stringify(type)} ` +
                    '(row, selection, msaColumns). To search with a public structure, pass ' +
                    '`accession` to a search tool instead.');
    };

    return {
        name: 'send_to',
        description: 'Forward a hit, a saved selection, or saved MSA columns into a new job. ' +
                     'The structure is assembled for the destination and the new ticket records its source.',
        inputSchema: {
            type: 'object',
            required: ['from', 'tool'],
            properties: {
                from: {
                    type: 'object',
                    required: ['type'],
                    description: 'What to send.',
                    properties: {
                        type: { type: 'string', enum: ['row', 'selection', 'msaColumns'] },
                        ticketId: TICKET,
                        queryIdx: QUERY_IDX,
                        rowId: { type: 'string', description: 'row: "dbIndex#rowIndex".' },
                        name: NAME,
                    },
                },
                tool: { type: 'string', enum: DESTINATIONS, description: 'Destination.' },
                databases: DATABASES,
                mode: { type: 'string' },
                motif: { type: 'string', description: 'FoldDisco, only when the source carries none.' },
                taxFilter: TAX_FILTER,
                iterativeSearch: { type: 'boolean' },
                includeQuery: {
                    type: 'boolean',
                    description: 'FoldMason from a selection: also send the query as the selection\'s queryIdx ' +
                                 'searched with it, one model of an ensemble and one chain of a per-chain search. ' +
                                 'Default true.',
                },
                email: EMAIL,
            },
        },
        async handler({ from, tool, ...opts }) {
            if (!DESTINATIONS.includes(tool)) {
                throw coded('INVALID_INPUT', `unknown destination ${JSON.stringify(tool)}`);
            }
            const foreign = {
                multimer: ['iterativeSearch'],
                folddisco: ['taxFilter', 'mode', 'iterativeSearch'],
                foldmason: ['taxFilter', 'mode', 'iterativeSearch', 'motif'],
            }[tool] ?? [];
            refuseForeign(opts, foreign, `send_to ${tool}`);
            const sender = await resolveSource(from, tool);
            const ticket = Array.isArray(sender.queries)
                ? await sendQuerySet(ctx, sender, { tool, ...opts })
                : await sendQuery(ctx, sender, { tool, ...opts });
            return {
                ticketId: ticket.id,
                status: ticket.status ?? 'PENDING',
                ...(ticket.derivedFrom ? { derivedFrom: ticket.derivedFrom } : {}),
                ...(ticket.skipped?.length ? { skipped: ticket.skipped } : {}),
                ...(ticket.taxonomy ? { taxFilter: ticket.taxonomy.filter,
                    taxonomy: ticket.taxonomy.resolved.map(({ name, taxId, negated }) => (
                        { name, taxId, ...(negated ? { negated } : {}) })) } : {}),
            };
        },
    };
}
