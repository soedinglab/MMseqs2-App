import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const DIST_DIR = path.resolve(process.cwd(), 'dist');
const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.wasm': 'application/wasm',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.json': 'application/json',
};

function startStaticServer(root) {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            const urlPath = (req.url || '/').split('?')[0];
            let filePath = path.join(root, urlPath === '/' ? 'index.html' : urlPath);
            if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
                filePath = path.join(root, 'index.html');
            }
            const ext = path.extname(filePath);
            res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
            fs.createReadStream(filePath).pipe(res);
        });
        server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
    });
}

// Synthetic fixtures: zero external network calls, zero committed JSON blobs.
const MOCK_PDB = Array.from({ length: 10 }, (_, i) => {
    const x = (i * 3.8).toFixed(3).padStart(8);
    const y = (Math.sin(i) * 2).toFixed(3).padStart(8);
    const z = (Math.cos(i) * 2).toFixed(3).padStart(8);
    return `ATOM  ${String(i + 1).padStart(5)}  CA  ALA A${String(i + 1).padStart(4)}    ${x}${y}${z}  1.00 90.00           C`;
}).join('\n') + '\nEND\n';
const MOCK_CA = Array.from({ length: 10 }, (_, i) => `${(i * 3.8).toFixed(2)},${(Math.sin(i) * 2).toFixed(2)},${(Math.cos(i) * 2).toFixed(2)}`).join(',');
const MOCK_SEQ = 'AAAAAAAAAA';

function mockFoldseekResult(dbCount = 2, hitsPerDb = 60) {
    const results = [];
    for (let d = 0; d < dbCount; d++) {
        const hits = [];
        for (let i = 0; i < hitsPerDb; i++) {
            const score = 500 - d * 20 - i;
            hits.push({
                query: 'query_A',
                target: `AF-P${String(d * 1000 + i).padStart(5, '0')}-F1-model_v4 Synthetic hit ${d}-${i}`,
                seqId: 90 - (i % 50),
                alnLength: 10,
                missmatches: 0,
                gapsopened: 0,
                qStartPos: 1,
                qEndPos: 10,
                dbStartPos: 1,
                dbEndPos: 10,
                prob: 0.99 - i * 0.001,
                eval: Number((1e-10 * (i + 1)).toExponential(2)),
                score,
                qLen: 10,
                dbLen: 10,
                qAln: MOCK_SEQ,
                dbAln: MOCK_SEQ,
                tCa: MOCK_CA,
                tSeq: MOCK_SEQ,
                taxId: 9606 + (i % 3),
                taxName: ['Homo sapiens', 'Mus musculus', 'Danio rerio'][i % 3],
            });
        }
        results.push({ db: d === 0 ? 'afdb50' : 'pdb100', alignments: [hits] });
    }
    return {
        type: 'search',
        mode: '3diaa',
        queries: [{ header: 'query_A', sequence: MOCK_SEQ }],
        results,
    };
}

const MOCK_DATABASES = {
    databases: [
        { name: 'AFDB50', path: 'afdb50', status: 'COMPLETE', default: true, complex: true, motif: true, interface: true, rna: true },
        { name: 'PDB100', path: 'pdb100', status: 'COMPLETE', default: true, complex: true, motif: true, interface: false, rna: false },
    ],
};

async function run() {
    assert.ok(fs.existsSync(path.join(DIST_DIR, 'index.html')), 'dist/index.html missing — run webpack build first');
    const { server, url } = await startStaticServer(DIST_DIR);
    const launchOpts = {};
    if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
        launchOpts.executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    }
    const browser = await chromium.launch(launchOpts);
    const errors = [];

    try {
        const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1440, height: 900 } });
        const page = await context.newPage();
        page.on('pageerror', (err) => errors.push(`PAGEERROR: ${err.message}`));
        page.on('console', (msg) => {
            if (msg.type() === 'error') errors.push(`CONSOLE: ${msg.text()}`);
        });

        await page.route('**/api/**', async (route) => {
            const reqUrl = route.request().url();
            if (reqUrl.includes('/api/databases/all')) {
                return route.fulfill({ json: MOCK_DATABASES });
            }
            if (reqUrl.includes('/api/result/queries/')) {
                return route.fulfill({ json: { lookup: [{ id: 0, name: 'query_A', set: 0 }], hasNext: false, groupBySet: false } });
            }
            if (reqUrl.endsWith('/query')) {
                return route.fulfill({ contentType: 'text/plain', body: MOCK_PDB });
            }
            if (reqUrl.includes('/api/result/mock-ticket/')) {
                return route.fulfill({ json: mockFoldseekResult() });
            }
            if (reqUrl.includes('/api/tickets')) {
                return route.fulfill({ json: [] });
            }
            return route.fulfill({ status: 404, json: {} });
        });

        // 1. All main routes mount cleanly without errors
        for (const r of ['/search', '/multimer', '/interface', '/folddisco', '/foldmason', '/riboseek', '/preferences']) {
            await page.goto(`${url}${r}`, { waitUntil: 'networkidle' });
            await page.waitForTimeout(200);
        }

        // 2. /interface header link redirects cleanly (no blank page)
        await page.goto(`${url}/interface`, { waitUntil: 'networkidle' });
        await page.locator('header a').first().click();
        await page.waitForTimeout(200);
        assert.ok(page.url().includes('/interface'), `Expected /interface, got ${page.url()}`);
        assert.ok(await page.locator('textarea').count() > 0);

        // 3. FoldDisco Edit Motif (resno -2 & 10) + LigandMotifSelection (same resno)
        await page.goto(`${url}/folddisco`, { waitUntil: 'networkidle' });
        const edgePdb = [
            'ATOM      1  CA  ALA A  -2       1.000   2.000   3.000  1.00  0.00           C',
            'ATOM      2  CA  GLY A  10       4.000   5.000   6.000  1.00  0.00           C',
            'ATOM      3  CA  SER B  10       7.000   8.000   9.000  1.00  0.00           C',
            'HETATM    4  ZN   ZN B  10       8.000   8.000   9.000  1.00  0.00          ZN',
            'END',
        ].join('\n') + '\n';
        await page.locator('textarea').first().fill(edgePdb);
        await page.waitForTimeout(450);
        await page.locator('.motif-select-wrapper .v-input__append-outer button').first().click();
        await page.waitForTimeout(250);
        assert.equal(await page.locator('.v-dialog--active .residue.selectable').count(), 3);
        await page.locator(".v-dialog--active button:has-text('Close')").click();
        await page.waitForTimeout(250);
        assert.equal(await page.locator('.v-dialog--active').count(), 0);

        await page.locator('.motif-select-wrapper .v-input__append-outer button').nth(1).click();
        await page.waitForTimeout(250);
        assert.ok((await page.locator('.v-dialog--active').innerText()).includes('B10'));
        await page.locator(".v-dialog--active button:has-text('Close')").click();

        // 4. Same-file re-upload on /search and /foldmason
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmseqs-smoke-'));
        try {
            const pdbPath = path.join(tmpDir, 'query.pdb');
            fs.writeFileSync(pdbPath, MOCK_PDB);

            await page.goto(`${url}/search`, { waitUntil: 'networkidle' });
            await page.locator('#file input[type=file]').setInputFiles(pdbPath);
            await page.waitForTimeout(200);
            assert.equal(await page.locator('textarea').first().inputValue(), MOCK_PDB);
            await page.locator('textarea').first().fill('');
            await page.locator('#file input[type=file]').setInputFiles(pdbPath);
            await page.waitForTimeout(200);
            assert.equal(await page.locator('textarea').first().inputValue(), MOCK_PDB);

            await page.goto(`${url}/foldmason`, { waitUntil: 'networkidle' });
            await page.locator('.drag-upload-box input[type=file]').setInputFiles(pdbPath);
            await page.waitForTimeout(200);
            assert.equal(await page.locator('.v-chip').count(), 1);
            await page.locator('.v-chip .v-chip__close').first().click();
            await page.waitForTimeout(200);
            await page.locator('.drag-upload-box input[type=file]').setInputFiles(pdbPath);
            await page.waitForTimeout(200);
            assert.equal(await page.locator('.v-chip').count(), 1);

            // 5. Foldseek result invariants: frozen hits, Select All booleans, fast-close filter, Mol*, JSON roundtrip
            await page.goto(`${url}/result/mock-ticket/0`, { waitUntil: 'networkidle' });
            await page.waitForTimeout(800);

            const frozenOk = await page.evaluate(() => {
                function findRV(vm) {
                    if (!vm) return null;
                    if (vm.$options?.name === 'ResultView') return vm;
                    for (const c of vm.$children || []) { const r = findRV(c); if (r) return r; }
                    return null;
                }
                const rv = findRV(document.querySelector('#app').__vue__);
                const hit = rv?.hits?.results?.[0]?.alignments?.[0]?.[0];
                return Boolean(rv?.hits && Object.isFrozen(rv.hits) && hit && Object.isFrozen(hit) && !('__ob__' in hit));
            });
            assert.ok(frozenOk, 'Expected ResultView.hits to be deeply frozen with no Vue __ob__');

            // Top 100 Select All -> boolean states
            await page.locator('#top\\#select-all').click();
            await page.waitForTimeout(200);
            const selInfo = await page.evaluate(() => {
                function findRV(vm) {
                    if (!vm) return null;
                    if (vm.$options?.name === 'ResultView') return vm;
                    for (const c of vm.$children || []) { const r = findRV(c); if (r) return r; }
                    return null;
                }
                const rv = findRV(document.querySelector('#app').__vue__);
                let count = 0, nonBool = 0;
                for (const db of Object.values(rv?.selectedStates || {})) {
                    for (const v of Object.values(db || {})) {
                        if (v) { count++; if (typeof v !== 'boolean') nonBool++; }
                    }
                }
                return { count, nonBool };
            });
            assert.equal(selInfo.count, 100);
            assert.equal(selInfo.nonBool, 0);
            await page.locator('#top\\#select-all').click();

            // DB tab 1: fast-close text filter flush & 0 hidden DOM rows
            await page.locator('.v-tabs-bar .v-tab').nth(1).click();
            await page.waitForTimeout(400);
            assert.ok(await page.locator('tbody tr.hit').count() > 0);
            await page.locator('button.column-menu-btn').first().click();
            await page.waitForTimeout(200);
            await page.locator('.menuable__content__active input').first().fill('no_such_target_xyz');
            await page.keyboard.press('Escape');
            await page.waitForTimeout(250);
            assert.equal(await page.locator('tbody tr.hit').count(), 0);

            // Download JSON -> Upload JSON -> Open Mol* alignment -> Reload user-*
            const [dl] = await Promise.all([
                page.waitForEvent('download'),
                page.evaluate(() => { document.querySelector('#app').__vue__.$root.$emit('downloadJSON'); }),
            ]);
            const jsonPath = path.join(tmpDir, dl.suggestedFilename());
            await dl.saveAs(jsonPath);

            await page.goto(`${url}/search`, { waitUntil: 'networkidle' });
            await page.locator('#localFile input[type=file]').setInputFiles(jsonPath);
            await page.waitForURL(/\/result\/user-/, { waitUntil: 'commit' });
            await page.waitForTimeout(600);
            assert.ok(await page.locator('tbody tr.hit').count() > 0);
            await page.locator('tbody tr.hit .alignment-action button, tbody tr.hit td button').first().click();
            await page.waitForTimeout(1500);
            assert.ok(await page.locator('.molstar-structure-canvas').count() > 0);

            // Open full Mol* in a new tab, verify BroadcastChannel delivery and close cleanup
            const [molstarPage] = await Promise.all([
                context.waitForEvent('page'),
                page.locator('button[title="Open in Mol*"]').click(),
            ]);
            molstarPage.on('pageerror', (err) => errors.push(`MOLSTAR PAGEERROR: ${err.message}`));
            molstarPage.on('console', (msg) => {
                if (msg.type() === 'error') errors.push(`MOLSTAR CONSOLE: ${msg.text()}`);
            });
            await molstarPage.waitForFunction(
                () => window.__molstarViewer?.plugin?.managers?.structure?.hierarchy?.current?.structures?.length >= 1,
                { timeout: 20000 },
            );
            await page.locator('button[title="Add structure to Mol*"]').waitFor({ state: 'visible', timeout: 10000 });
            await molstarPage.close();
            await page.locator('button[title="Open in Mol*"]').waitFor({ state: 'visible', timeout: 10000 });

            await page.reload({ waitUntil: 'networkidle' });
            await page.waitForTimeout(400);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }

        assert.deepEqual(errors, [], `Unexpected console/page errors:\n${errors.join('\n')}`);
        console.log('All frontend smoke checks passed (0 errors).');
    } finally {
        await browser.close();
        server.close();
    }
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
