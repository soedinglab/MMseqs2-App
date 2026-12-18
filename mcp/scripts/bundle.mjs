// frontend/lib reaches molstar from outside this package, so the server ships as one inlined file;
// minifying keeps molstar's share of it down.

import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ROOT = path.resolve(PACKAGE, '..');
const MOLSTAR_ESM = path.join(ROOT, 'frontend', 'lib', 'node_modules', 'molstar', 'lib');

export function bundleServer(options) {
    return build({
        absWorkingDir: PACKAGE,
        entryPoints: [path.join(PACKAGE, 'src', 'server.js')],
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node18',
        minify: true,
        // frontend/lib names molstar's commonjs tree so Node can run it unbundled; esbuild
        // tree-shakes the ESM one far better.
        alias: { 'molstar/lib/commonjs': MOLSTAR_ESM },
        metafile: true,
        logLevel: 'warning',
        ...options,
    });
}
