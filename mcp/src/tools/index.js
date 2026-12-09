import { UnsupportedOnDeploymentError } from '../backend.js';
import { getSharedDir } from '../local/inputs.js';
import { searchTools } from './search.js';
import { ticketTools } from './tickets.js';
import { selectionTools } from './selections.js';
import { sendToTool } from './sendTo.js';

export function createTools(ctx, { inputDir = null } = {}) {
    return [
        {
            name: 'get_shared_dir',
            description: 'Verified local shared-directory paths for imports and exported artifacts. ' +
                         'The caller must still confirm that its own session can read the mount.',
            inputSchema: { type: 'object', properties: {} },
            handler() {
                return getSharedDir(ctx, { localTransport: !!inputDir });
            },
        },

        ...searchTools(ctx, { inputDir }),
        ...ticketTools(ctx, { localTransport: !!inputDir }),
        ...selectionTools(ctx),
        sendToTool(ctx),
    ];
}

export async function runTool(tools, name, args = {}) {
    const tool = tools.find(t => t.name === name);
    if (!tool) return { isError: true, code: 'UNKNOWN_TOOL', error: `unknown tool: ${name}` };
    try {
        return await tool.handler(args ?? {});
    } catch (err) {
        if (err instanceof UnsupportedOnDeploymentError) {
            return {
                isError: true, code: 'UNSUPPORTED_ON_DEPLOYMENT',
                error: err.message, unsupportedTool: err.tool,
            };
        }
        const code = err.code ?? (err.status === 404 ? 'UNKNOWN_TICKET' : 'INTERNAL_ERROR');
        return { isError: true, code, error: err.message };
    }
}
