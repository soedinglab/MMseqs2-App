import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
    CallToolRequestSchema, ListToolsRequestSchema,
    ErrorCode, McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { randomUUID } from 'node:crypto';

import { createApp } from './app.js';
import { ensureSharedDirs } from './local/inputs.js';
import { collectGarbage } from './local/gc.js';

import { createTools, runTool } from './tools/index.js';
import { readConfigFromEnv, readTransportFromArgv } from './config.js';
import { VERSION } from './version.js';
import { analysisInstructions } from './analysis/catalog.js';

/** Warnings go to stderr: stdout carries the protocol. */
const warn = message => process.stderr.write(`marv-api: ${message}\n`);

// The AlphaFold DB API refuses Node's default User-Agent with 403.
const USER_AGENT = `marv-mcp/${VERSION} (+https://github.com/soedinglab/MMseqs2-App)`;

function identifyRequests(fetchImpl) {
    return (input, init = {}) => {
        const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
        if (!headers.has('user-agent')) headers.set('user-agent', USER_AGENT);
        return fetchImpl(input, { ...init, headers });
    };
}

function createServer(config, transport = { kind: 'stdio' }) {
    const ctx = createApp({ ...config, onWarning: warn });
    const tools = createTools(ctx, {
        inputDir: readRoot(ctx, transport),
    });
    const server = new Server(
        { name: 'Marv API', version: VERSION },
        {
            capabilities: { tools: {} },
            ...(ctx.analysis ? { instructions: analysisInstructions(ctx.analysis) } : {}),
        },
    );

    server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const { name, arguments: args } = request.params;
        if (!tools.some(t => t.name === name)) {
            throw new McpError(ErrorCode.InvalidParams, `unknown tool: ${name}`);
        }

        const result = await runTool(tools, name, args);
        return {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: !!result?.isError,
        };
    });

    return { server, ctx, tools };
}

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1|localhost)$/i;

/** Expose shared imports only over stdio or loopback HTTP. */
function readRoot(ctx, transport = { kind: 'stdio' }) {
    const importsDir = ctx.sharedDirs?.importsDir;
    const remote = transport.kind === 'http' && !LOOPBACK.test(transport.host);
    return importsDir && !remote ? importsDir : null;
}

async function listenHttp(server, { host, port }) {
    const { createServer: createHttpServer } = await import('node:http');
    let transport = null;

    const http = createHttpServer((req, res) => {
        if (!transport) { res.writeHead(503).end(); return; }
        transport.handleRequest(req, res).catch(() => {
            if (!res.headersSent) res.writeHead(500).end();
        });
    });
    await new Promise((resolve, reject) => {
        http.once('error', reject);
        http.listen(port, host, resolve);
    });

    // The host check needs the port actually bound, which differs from 0 for an ephemeral one.
    const bound = http.address().port;
    const allowedHosts = [host, `${host}:${bound}`];
    transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        allowedHosts,
        enableDnsRebindingProtection: true,
    });
    await server.connect(transport);
    return http;
}

export async function main(env = process.env, argv = process.argv.slice(2)) {
    globalThis.fetch = identifyRequests(globalThis.fetch);
    const transport = readTransportFromArgv(argv);
    const config = readConfigFromEnv(env);
    const { server, ctx } = createServer(config, transport);

    // Create the shared folder before the host grants or uses it.
    if (ctx.sharedDirs) {
        // Shared-folder failure does not block remote searches.
        await ensureSharedDirs(ctx.sharedDirs.shared)
            .catch(err => process.stderr.write(`marv-api: ${err.message}\n`));
    }

    if (transport.kind === 'http') {
        await listenHttp(server, transport);
        process.stderr.write(
            `marv-api: streamable http on http://${transport.host}:${transport.port}\n`);
    } else {
        await server.connect(new StdioServerTransport());
        process.stderr.write('marv-api: stdio\n');
    }

    // Sweep after the handshake and report only to stderr.
    collectGarbage(ctx)
        .then(({ artifacts, results, inputs }) => {
            const errors = artifacts.errors + results.errors + (inputs.errors ?? 0);
            if (artifacts.deleted || results.deleted || inputs.deleted || errors) {
                process.stderr.write(
                    `marv-api: startup GC removed ${artifacts.deleted} artifact(s), ` +
                    `${results.deleted} cached result(s) and ${inputs.deleted ?? 0} dropped file(s), ` +
                    `${errors} error(s)\n`);
            }
        })
        .catch(err => process.stderr.write(`marv-api: startup GC failed: ${err.message}\n`));
}

export async function runGc(env = process.env, { dryRun = false } = {}) {
    const { ctx } = createServer(readConfigFromEnv(env));
    const report = await collectGarbage(ctx, { dryRun, auditKeeps: true });
    process.stderr.write(`${JSON.stringify(report, null, 2)}\n`);
    return report;
}
