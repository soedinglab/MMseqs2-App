import fs from 'node:fs/promises';
import path from 'node:path';

import { ARTIFACT_ID, ROOT_MARKER } from '../export/artifacts.js';
import { containedRealPath, treeBytes, DROP_MARKER } from './inputs.js';

const BUILD_PREFIX = '.build-';
const READY = 'READY';

export const DEFAULT_RESULT_TTL_SECONDS = 86400;

const STALE_BUILD_SECONDS = 3600;
const MAX_DELETIONS = 200;
const AUDIT_MAX_BYTES = 4 * 1024 * 1024;

function fileAudit(file) {
    return async (entry) => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        const size = await fs.stat(file).then(s => s.size).catch(() => 0);
        if (size >= AUDIT_MAX_BYTES) await fs.rename(file, `${file}.1`).catch(() => {});
        await fs.appendFile(file, `${JSON.stringify(entry)}\n`);
    };
}

/** Routine entries are emitted only for explicit operator audits. */
const ROUTINE_RESULTS = new Set(['kept']);
const ROUTINE_REASONS = new Set(['WITHIN_TTL', 'BUILD_IN_PROGRESS', 'INCOMPLETE_RECENT']);

function newReport({ now, dryRun }, { preserved = false } = {}) {
    return {
        startedAt: now.toISOString(),
        dryRun,
        examined: 0,
        deleted: 0,
        wouldDelete: 0,
        kept: 0,
        ...(preserved ? { preserved: 0 } : {}),
        skipped: 0,
        errors: 0,
        bytesReclaimed: 0,
        remaining: 0,
        maxDeletions: MAX_DELETIONS,
    };
}

function recorder(scope, { audit, auditKeeps, now }) {
    return async (entry) => {
        const routine = ROUTINE_RESULTS.has(entry.result) && ROUTINE_REASONS.has(entry.reason);
        if (routine && !auditKeeps) return;
        await audit({ ts: now.toISOString(), scope, ...entry }).catch(() => {});
    };
}

// A candidate is { id, label?, path, age, reason, bytes? }: label adds fields to its audit entry,
// and bytes is measured when absent.
async function deleteOldest(candidates, { report, record, dryRun, now, refuse }) {
    candidates.sort((a, b) => b.age - a.age);

    for (const candidate of candidates) {
        if (report.deleted + report.wouldDelete >= MAX_DELETIONS) {
            report.remaining += 1;
            continue;
        }
        const unsafe = await refuse(candidate);
        if (unsafe) {
            report.skipped += 1;
            await record({ ...candidate.id, reason: unsafe, result: 'skipped' });
            continue;
        }

        const bytes = candidate.bytes ?? await treeBytes(candidate.path);
        const entry = {
            ...(candidate.label ?? candidate.id),
            reason: candidate.reason,
            ageSeconds: Math.round(candidate.age),
            bytes,
        };
        if (dryRun) {
            report.wouldDelete += 1;
            report.bytesReclaimed += bytes;
            await record({ ...entry, result: 'would-delete' });
            continue;
        }
        try {
            await fs.rm(candidate.path, { recursive: true, force: true });
            report.deleted += 1;
            report.bytesReclaimed += bytes;
            await record({ ...entry, result: 'deleted' });
        } catch (err) {
            report.errors += 1;
            await record({ ...entry, result: 'error', error: err.message });
        }
    }

    report.finishedAt = new Date(now.getTime()).toISOString();
    return report;
}

async function readdirSafe(dir, withFileTypes = false) {
    try { return await fs.readdir(dir, { withFileTypes }); } catch { return []; }
}

/** null when `relative` still resolves to itself inside root, else why it does not. */
async function escapesRoot(root, relative) {
    const real = await containedRealPath([root], path.join(root, relative));
    return real === path.join(await fs.realpath(root), relative) ? null : 'ESCAPES_ROOT';
}

async function newestMtimeMs(dir, depth = 2) {
    let newest = await fs.lstat(dir).then(s => s.mtimeMs).catch(() => 0);
    if (depth === 0) return newest;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return newest; }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const at = entry.isDirectory()
            ? await newestMtimeMs(full, depth - 1)
            : await fs.lstat(full).then(s => s.mtimeMs).catch(() => 0);
        if (at > newest) newest = at;
    }
    return newest;
}

async function refuseArtifact(root, name) {
    if (!ARTIFACT_ID.test(name) && !name.startsWith(BUILD_PREFIX)) return 'UNRECOGNIZED_NAME';
    if (name.includes('/') || name.includes('\\') || name.includes('..') || path.isAbsolute(name)) {
        return 'UNSAFE_NAME';
    }
    let stat;
    try { stat = await fs.lstat(path.join(root, name)); } catch { return 'VANISHED'; }
    if (stat.isSymbolicLink()) return 'SYMLINK';
    if (!stat.isDirectory()) return 'NOT_A_DIRECTORY';
    return escapesRoot(root, name);
}

async function artifactAge(store, dir, name, now) {
    const stamp = await store.lastAccessedAt(name).catch(() => null);
    if (stamp) {
        const at = Date.parse(stamp);
        if (Number.isFinite(at)) return (now.getTime() - at) / 1000;
    }
    // Fall back to directory age so unreadable artifacts do not become immortal.
    try { return (now.getTime() - (await fs.lstat(dir)).mtimeMs) / 1000; } catch { return Infinity; }
}

async function collectArtifacts(store, options) {
    const { now } = options;
    const root = store.root;
    const report = newReport(options);

    let names;
    try { names = await fs.readdir(root); } catch { return report; }

    // Sweep only roots carrying our ownership marker.
    if (!names.includes(ROOT_MARKER)) {
        report.refused = 'NOT_AN_ARTIFACT_ROOT';
        return report;
    }

    const record = recorder('artifacts', options);
    const candidates = [];
    for (const name of names) {
        if (name === ROOT_MARKER) continue;
        const isArtifact = ARTIFACT_ID.test(name);
        const isScratch = name.startsWith(BUILD_PREFIX);
        if (!isArtifact && !isScratch) {
            report.skipped += 1;
            await record({ artifactId: name, reason: 'UNRECOGNIZED_NAME', result: 'skipped' });
            continue;
        }
        report.examined += 1;
        const dir = path.join(root, name);
        const id = { artifactId: name };

        if (isScratch) {
            const age = (now.getTime() - await newestMtimeMs(dir)) / 1000;
            if (age <= STALE_BUILD_SECONDS) {
                report.kept += 1;
                await record({ artifactId: name, reason: 'BUILD_IN_PROGRESS', result: 'kept' });
            } else {
                candidates.push({ id, path: dir, age, reason: 'STALE_BUILD' });
            }
            continue;
        }

        if (store.isActive(name)) {
            report.skipped += 1;
            await record({ artifactId: name, reason: 'ACTIVE', result: 'skipped' });
            continue;
        }

        const ready = await fs.access(path.join(dir, READY)).then(() => true).catch(() => false);
        const age = await artifactAge(store, dir, name, now);
        if (!ready) {
            if (age <= STALE_BUILD_SECONDS) {
                report.kept += 1;
                await record({ artifactId: name, reason: 'INCOMPLETE_RECENT', result: 'kept' });
            } else {
                candidates.push({ id, path: dir, age, reason: 'INCOMPLETE' });
            }
            continue;
        }
        if (age <= store.ttlSeconds) {
            report.kept += 1;
            await record({ artifactId: name, reason: 'WITHIN_TTL', result: 'kept', ageSeconds: Math.round(age) });
            continue;
        }
        candidates.push({ id, path: dir, age, reason: 'EXPIRED' });
    }

    return deleteOldest(candidates, {
        ...options, report, record, refuse: c => refuseArtifact(root, c.id.artifactId),
    });
}

const RESULT_PAYLOAD = /^(?:result-\d+|foldmason|folddisco)\.json$/;

async function refusePayload(root, relative) {
    if (!RESULT_PAYLOAD.test(path.basename(relative))) return 'UNRECOGNIZED_NAME';
    if (relative.includes('..')) return 'UNSAFE_NAME';
    let stat;
    try { stat = await fs.lstat(path.join(root, relative)); } catch { return 'VANISHED'; }
    if (stat.isSymbolicLink()) return 'SYMLINK';
    if (!stat.isFile()) return 'NOT_A_FILE';
    return escapesRoot(root, relative);
}

// Only result payloads expire; ticket metadata and selections stay.
async function collectResultCache(store, { ttlSeconds, ...options }) {
    const { now } = options;
    const root = path.join(store.stateDir, 'tickets');
    const report = newReport(options, { preserved: true });
    const record = recorder('results', options);

    const candidates = [];
    for (const a of await readdirSafe(root)) {
        for (const b of await readdirSafe(path.join(root, a))) {
            for (const ticket of await readdirSafe(path.join(root, a, b))) {
                for (const entry of await readdirSafe(path.join(root, a, b, ticket), true)) {
                    if (!RESULT_PAYLOAD.test(entry.name)) {
                        report.preserved += 1;
                        continue;
                    }
                    const relative = path.join(a, b, ticket, entry.name);
                    if (!entry.isFile()) {
                        report.skipped += 1;
                        await record({
                            file: relative, result: 'skipped',
                            reason: entry.isSymbolicLink() ? 'SYMLINK' : 'NOT_A_FILE',
                        });
                        continue;
                    }
                    report.examined += 1;
                    let stat;
                    try { stat = await fs.lstat(path.join(root, relative)); } catch { continue; }
                    const age = (now.getTime() - stat.mtimeMs) / 1000;
                    if (age <= ttlSeconds) {
                        report.kept += 1;
                        await record({
                            file: relative, reason: 'WITHIN_TTL', result: 'kept',
                            ageSeconds: Math.round(age),
                        });
                        continue;
                    }
                    candidates.push({
                        id: { file: relative },
                        label: { file: relative, ticket },
                        path: path.join(root, relative),
                        age,
                        reason: 'EXPIRED',
                        bytes: stat.size,
                    });
                }
            }
        }
    }

    return deleteOldest(candidates, {
        ...options, report, record, refuse: c => refusePayload(root, c.id.file),
    });
}

async function collectDroppedInputs(root, { ttlSeconds, ...options }) {
    const { now } = options;
    const report = newReport(options, { preserved: true });
    const record = recorder('imports', options);

    const entries = await readdirSafe(root, true);
    // The ownership marker is the safety boundary for arbitrary input names.
    if (!entries.some(entry => entry.name === DROP_MARKER)) {
        report.refused = 'NOT_A_DROP_DIRECTORY';
        return report;
    }

    const candidates = [];
    for (const entry of entries) {
        if (entry.name === DROP_MARKER) {
            report.preserved += 1;
            continue;
        }
        if (entry.isSymbolicLink()) {
            report.skipped += 1;
            await record({ name: entry.name, result: 'skipped', reason: 'SYMLINK' });
            continue;
        }
        report.examined += 1;
        const full = path.join(root, entry.name);
        let stat;
        try { stat = await fs.lstat(full); } catch { continue; }
        const age = (now.getTime() - stat.mtimeMs) / 1000;
        if (age <= ttlSeconds) {
            report.kept += 1;
            await record({
                name: entry.name, reason: 'WITHIN_TTL', result: 'kept', ageSeconds: Math.round(age),
            });
            continue;
        }
        candidates.push({
            id: { name: entry.name },
            path: full,
            age,
            reason: 'EXPIRED',
            bytes: entry.isDirectory() ? null : stat.size,
        });
    }

    return deleteOldest(candidates, {
        ...options, report, record, refuse: c => escapesRoot(root, c.id.name),
    });
}

export async function collectGarbage(ctx, {
    minIntervalSeconds = 0, dryRun = false, auditKeeps = false,
} = {}) {
    const stateFile = path.join(ctx.stateDir, 'artifact-gc-state.json');
    const audit = fileAudit(path.join(ctx.stateDir, 'artifact-gc-audit.jsonl'));
    const importsDir = ctx.sharedDirs?.importsDir ?? null;
    const now = new Date();
    if (minIntervalSeconds > 0) {
        const last = await fs.readFile(stateFile, 'utf8')
            .then(text => Date.parse(JSON.parse(text).lastSweepAt))
            .catch(() => NaN);
        if (Number.isFinite(last) && (now.getTime() - last) / 1000 < minIntervalSeconds) {
            return {
                throttled: true,
                lastSweepAt: new Date(last).toISOString(),
                nextDueAt: new Date(last + minIntervalSeconds * 1000).toISOString(),
            };
        }
    }

    const options = { audit, dryRun, auditKeeps, now };
    const report = {
        artifacts: await collectArtifacts(ctx.artifacts, options),
        results: await collectResultCache(ctx.store, {
            ...options, ttlSeconds: ctx.resultTtlSeconds,
        }),
        inputs: importsDir
            ? await collectDroppedInputs(importsDir, {
                ...options, ttlSeconds: ctx.inputTtlSeconds,
            })
            : { skipped: 'NO_SHARED_DIR' },
    };
    await fs.mkdir(ctx.stateDir, { recursive: true })
        .then(() => fs.writeFile(stateFile, JSON.stringify({ lastSweepAt: now.toISOString() })))
        .catch(err => ctx.onWarning?.(`could not record the GC sweep time: ${err.message}`));
    return report;
}
