import fs from 'node:fs/promises';
import { artifactCacheKey, artifactWriter } from './artifacts.js';
import { resolveUnit, getQueryStructure } from '../results/results.js';
import { collectGarbage } from '../local/gc.js';

const GC_MIN_INTERVAL_SECONDS = 600;

export async function exportResult(ctx, ticket, queryIdx = 0) {
    const { artifacts, serverNamespace } = ctx;
    const unit = await resolveUnit(ctx, ticket, queryIdx);
    if (unit.status !== 'COMPLETE') {
        // Same codes as a summary of an unfinished ticket.
        const failed = unit.status === 'ERROR' || unit.status === 'UNKNOWN';
        const err = new Error(failed
            ? `ticket ${ticket} is ${unit.status}; it has no result to export`
            : `ticket ${ticket} is ${unit.status}; nothing to export yet`);
        err.code = failed ? 'RESULT_FAILED' : 'RESULT_NOT_READY';
        err.status = unit.status;
        throw err;
    }

    const artifactId = artifactCacheKey({
        serverNamespace, ticketId: ticket, queryIdx: unit.queryIdx,
    });
    const hit = await artifacts.read(artifactId);
    if (hit.ok) {
        await artifacts.touch(artifactId);
        return artifacts.descriptor(hit.manifest, { cacheHit: true });
    }
    if (hit.reason !== 'ABSENT') {
        ctx.onWarning?.(`rebuilding artifact ${artifactId.slice(0, 12)}: ${hit.reason}`);
        await fs.rm(artifacts.dirFor(artifactId), { recursive: true, force: true });
    }

    const catalog = await ctx.backend.getDatabases().catch(() => null);
    const queryStructure = unit.kind === 'folddisco'
        ? (await getQueryStructure(ctx, ticket, { encodeComplex: false })).content
        : null;
    const { manifest, cacheHit } = await artifacts.build(artifactId, artifactWriter({
        artifactId,
        serverNamespace,
        ticket,
        queryIdx: unit.queryIdx,
        jobType: unit.jobType,
        table: unit.table ?? null,
        foldMasonResult: unit.foldMasonResult ?? null,
        record: unit.record,
        catalog,
        queries: unit.queries ?? null,
        queryStructure,
        configuredCap: ctx.resultRowCap,
    }));
    await collectGarbage(ctx, { minIntervalSeconds: GC_MIN_INTERVAL_SECONDS })
        .catch(err => ctx.onWarning?.(`GC failed: ${err.message}`));
    return artifacts.descriptor(manifest, { cacheHit });
}
