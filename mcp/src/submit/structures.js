import {
    fetchAccession, searchBindingSites, fetchBindingSite, structureRemarkLine,
} from '../shared/web.js';
import { checkMotif, normalizeChainNames } from './motif.js';
import { coded } from '../shared/errors.js';

const CG2ALL_URL = 'https://3di.foldseek.com/cg2all/predict';
const RECONSTRUCT_TIMEOUT_MS = 180_000;
const FOLDDISCO_STRUCTURE_RETRIES = 4;
const FOLDDISCO_RETRY_DELAY_MS = 500;

function prependRemark(pdbstr) {
    const line = structureRemarkLine(
        pdbstr, 'This model is rebuilt with cg2all(https://github.com/huhlim/cg2all)', 90);
    return `${line}\n${pdbstr}`;
}

export async function reconstructFullAtom(pdbText) {
    const form = new FormData();
    form.append('file', new Blob([pdbText], { type: 'text/plain' }), 'tmp.pdb');

    let res;
    try {
        res = await fetch(CG2ALL_URL, {
            method: 'POST', body: form, headers: { Accept: 'text/plain' },
            signal: AbortSignal.timeout(RECONSTRUCT_TIMEOUT_MS),
        });
    } catch (err) {
        if (err?.name === 'TimeoutError') {
            throw new Error(`cg2all did not answer within ${RECONSTRUCT_TIMEOUT_MS}ms`);
        }
        throw new Error(`could not reach cg2all at ${CG2ALL_URL}: ${err?.message ?? err}`);
    }
    if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(
            `cg2all reconstruction failed: ${res.status}${body ? ` ${body.slice(0, 200)}` : ''}`);
    }
    const text = await res.text();
    if (!/^(ATOM|HETATM|data_|#)/m.test(text)) {
        throw new Error('cg2all returned no structure records');
    }
    return prependRemark(text);
}

export async function fetchFoldDiscoStructure(request, ticket, { id, database } = {}) {
    if (!id) throw new Error('fetchFoldDiscoStructure({ id }) is required');
    const qs = new URLSearchParams({ id: String(id) });
    if (database !== undefined && database !== null) qs.set('database', String(database));
    const path = `/result/folddisco/${encodeURIComponent(ticket)}?${qs}`;

    let lastErr;
    for (let attempt = 0; attempt < FOLDDISCO_STRUCTURE_RETRIES; attempt++) {
        try {
            return await request(path, { as: 'text' });
        } catch (err) {
            lastErr = err;
            if (attempt < FOLDDISCO_STRUCTURE_RETRIES - 1) {
                await new Promise(r => setTimeout(r, FOLDDISCO_RETRY_DELAY_MS * (attempt + 1)));
            }
        }
    }
    throw lastErr;
}

export function describeLoadedStructure(loaded) {
    return {
        id: loaded.id, source: loaded.source, name: loaded.name,
        bytes: Buffer.byteLength(loaded.text ?? ''),
        ...(loaded.motif ? { motif: loaded.motif, motifSource: loaded.motifSource } : {}),
        ...(loaded.motifProblem ? { motifProblem: loaded.motifProblem } : {}),
        ...(loaded.motifWarnings ? { motifWarnings: loaded.motifWarnings } : {}),
        ...(loaded.motifDropped ? { motifDropped: loaded.motifDropped } : {}),
        ...(loaded.motifRenumbered ? { motifRenumbered: loaded.motifRenumbered } : {}),
        ...(loaded.chainsRenamed ? { chainsRenamed: loaded.chainsRenamed } : {}),
        ...(loaded.qbiolipSites ? { qbiolipSites: loaded.qbiolipSites } : {}),
        ...(loaded.resolvedFrom ? { resolvedFrom: loaded.resolvedFrom } : {}),
    };
}

const QBIOLIP_SOURCE = 'PDB';

export async function loadAccession(id, { source = 'PDB', autoMotif = true } = {}) {
    const { name, text } = await fetchAccession(id, source).catch(() => {
        throw coded('UPSTREAM_FAILED', `could not load ${id} from ${source}`);
    });

    const loaded = { id, source, name, text };
    if (!autoMotif || source !== QBIOLIP_SOURCE) return loaded;

    let sites = [];
    try {
        sites = await searchBindingSites(id);
    } catch {
        return loaded;
    }
    const withSites = (Array.isArray(sites) ? sites : [])
        .filter(item => String(item?.Complex?.bs ?? '').trim() !== '');
    if (withSites.length === 0) return loaded;

    loaded.qbiolipSites = withSites.map((item, index) => ({
        index,
        label: item.Complex.bs.trim(),
        ligand: item?.Ligand?.name ?? null,
    }));
    try {
        const site = await fetchBindingSite(withSites[0]);
        if (site.motif) {
            let { text, motif } = site;

            let checked = await checkMotif(motif, text);
            if (checked.ambiguous || checked.unnameableChains) {
                const normalized = await normalizeChainNames(text, { motif });
                if (normalized.changed) {
                    const after = await checkMotif(normalized.motif, normalized.text);
                    // Keep chain renaming only when it makes the motif usable.
                    if (after.valid && !after.ambiguous) {
                        ({ text, motif } = normalized);
                        loaded.chainsRenamed = normalized.renames;
                        checked = after;
                    }
                }
            }

            loaded.name = site.name;
            loaded.text = text;
            loaded.motif = motif;
            loaded.motifSource = 'qbiolip';
            loaded.resolvedFrom = 'qbiolip-assembly';
            if (!checked.valid) loaded.motifProblem = checked.reason;
            if (checked.warnings) loaded.motifWarnings = checked.warnings;
            if (site.dropped?.length) {
                loaded.motifDropped = site.dropped.map(d => `${d.chain}${d.resno}`);
            }
            if (site.translated) loaded.motifRenumbered = site.translated;
        }
    } catch {
        // Keep the structure when optional motif lookup fails.
    }
    return loaded;
}

export async function loadAccessions(ids, { source } = {}) {
    const settled = await Promise.allSettled(
        (ids ?? []).map(id => loadAccession(id, { source, autoMotif: false })));
    const structures = [];
    const failed = [];
    settled.forEach((r, i) => {
        if (r.status === 'fulfilled') structures.push(r.value);
        else failed.push({ id: ids[i], reason: r.reason?.message ?? String(r.reason) });
    });
    return { structures, failed };
}
