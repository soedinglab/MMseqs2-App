import {
    pollTicket, getTicketType, getTicketRecord, resultUrl, getResultSummary,
} from '../results/results.js';
import { toolForJobType } from '../results/facts.js';
import { exportResult } from '../export/exports.js';
import { analysesFor, analysisGroups, exportAnalysis } from '../analysis/catalog.js';
import { TICKET, QUERY_IDX } from './args.js';

export function ticketTools(ctx, { localTransport = true } = {}) {
    const { analysis } = ctx;
    return [
        {
            name: 'get_ticket_status',
            description: 'Status of a ticket, what kind of job it is, and what it was derived from.',
            inputSchema: { type: 'object', required: ['ticketId'], properties: { ticketId: TICKET } },
            async handler({ ticketId }) {
                const [{ status }, type] = await Promise.all([
                    pollTicket(ctx, ticketId),
                    getTicketType(ctx, ticketId).catch(() => null),
                ]);
                const record = await getTicketRecord(ctx, ticketId).catch(() => null);
                return {
                    ticketId,
                    status,
                    tool: type?.type ? toolForJobType(type.type) : null,
                    resultUrl: await resultUrl(ctx, ticketId).catch(() => null),
                    ...(record?.derivedFrom ? { derivedFrom: record.derivedFrom } : {}),
                };
            },
        },

        {
            name: 'get_result_summary',
            description: 'What a finished result holds: databases, row counts, the ranking metric and ' +
                         'one top hit each, plus the queries this ticket can be asked for. ' +
                         (analysis
                             ? 'Start here; for anything these facts do not answer, export_result and run ' +
                               'the analysis it lists.'
                             : 'Start here, then export_result for the whole thing.'),
            inputSchema: {
                type: 'object',
                required: ['ticketId'],
                properties: { ticketId: TICKET, queryIdx: QUERY_IDX },
            },
            async handler({ ticketId, queryIdx = 0 }) {
                const summary = await getResultSummary(ctx, ticketId, queryIdx);
                if (!analysis || summary.status !== 'COMPLETE') return summary;
                const names = analysesFor(analysis, summary.tool);
                return names.length ? { ...summary, next: 'export_result', analysisAfterExport: names } : summary;
            },
        },

        {
            name: 'export_result',
            description: 'Write the complete result — every row, taxonomy node, column — to files and ' +
                         'return their shared-folder locations; nothing is inlined.' +
                         (analysis
                             ? ` Its \`analysis\` lists the ${analysis.catalog.plugin} subcommands that fit ` +
                               `the result (${analysisGroups(analysis)}) and a command to run.`
                             : ''),
            inputSchema: {
                type: 'object',
                required: ['ticketId'],
                properties: { ticketId: TICKET, queryIdx: QUERY_IDX },
            },
            async handler({ ticketId, queryIdx = 0 }) {
                const descriptor = await exportResult(ctx, ticketId, queryIdx);
                const suggested = analysis && exportAnalysis(analysis, descriptor, {
                    sharedDir: ctx.sharedDirs?.shared ?? null,
                    local: localTransport && ctx.exposeLocalPaths,
                });
                return suggested ? { ...descriptor, analysis: suggested } : descriptor;
            },
        },
    ];
}
