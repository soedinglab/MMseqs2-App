import path from 'node:path';

import { Store, defaultStateDir } from './local/store.js';
import { createArtifactStore, serverNamespaceFor } from './export/artifacts.js';
import { DEFAULT_RESULT_TTL_SECONDS } from './local/gc.js';
import { DEFAULT_INPUT_TTL_SECONDS, sharedPaths } from './local/inputs.js';
import { createBackendClient } from './backend.js';
import { loadAnalysis } from './analysis/catalog.js';

export function createApp({
    baseUrl,
    apiPath = '/api',
    stateDir = defaultStateDir(),
    basicAuth = null,
    onWarning = null,
    resultRowCap = null,
    sharedDir = null,
    resultTtlSeconds = DEFAULT_RESULT_TTL_SECONDS,
    inputTtlSeconds = DEFAULT_INPUT_TTL_SECONDS,
    artifacts = {},
    analysis = {},
} = {}) {
    const backend = createBackendClient({ baseUrl, apiPath, basicAuth });

    const shared = sharedDir ? path.resolve(sharedDir) : null;
    if (shared) {
        const toState = path.relative(shared, stateDir);
        if (toState === '' || (!toState.startsWith('..') && !path.isAbsolute(toState))) {
            throw new Error(`sharedDir ${shared} contains the state directory ${stateDir} — ` +
                            'pick a directory outside it');
        }
    }
    const { exportsDir, importsDir } = shared ? sharedPaths(shared) : {};

    return {
        backend,
        store: new Store(stateDir),
        stateDir,
        artifacts: createArtifactStore({
            root: exportsDir || path.join(stateDir, 'artifacts'),
            pathPrefix: shared ? 'exports' : null,
            ttlSeconds: artifacts.ttlSeconds,
        }),
        serverNamespace: serverNamespaceFor({
            baseUrl: backend.baseUrl, apiPath: backend.apiRoot.slice(backend.baseUrl.length),
        }),
        sharedDirs: shared ? { shared, exportsDir, importsDir } : null,
        exposeLocalPaths: artifacts.exposeLocalPaths !== false,
        analysis: loadAnalysis(analysis, onWarning),
        resultRowCap,
        resultTtlSeconds,
        inputTtlSeconds,
        onWarning,
        parsedResults: new Map(),
    };
}
