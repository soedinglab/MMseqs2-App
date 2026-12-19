import { compressResiduesByChain, exportStructureEntries, structuresToCif } from './structureExport.js';
import { MolScriptBuilder as MS } from 'molstar/lib/mol-script/language/builder';
import {
    addUniformRepresentation,
    ballAndStickParams,
    cartoonParams,
    chainExpression,
    isValidLoci,
    loadStructureFromData,
    lociFromExpression,
    mat4FromCommaStrings,
    mergeExpressions,
    normalizedPdbSourceFromText,
    residueExpression,
    residueInfoFromLoci,
    representationRef,
    structuresMatch,
    transformStructureConformation,
} from './molstarStructure.js';

const QueryColor = 0x1e88e5;
const TargetColor = 0xffc107;
const QueryLightColor = 0xa5cff5;
const TargetLightColor = 0xffe699;
const MotifRadius = 0.20;
const UnmatchedAlpha = 0.3;

async function addRepresentation(plugin, structure, label, expression, color, alpha = 1, type = 'cartoon', qualityPreset = 'viewer') {
    return addUniformRepresentation(
        plugin,
        structure,
        {
            label,
            expression,
            color,
            type,
            typeParams: type === 'ball-and-stick'
                ? ballAndStickParams({ alpha, sizeFactor: MotifRadius })
                : cartoonParams({ alpha, sizeFactor: 0.2, qualityPreset }),
        },
    );
}

function parseMotif(value = '') {
    const residues = [];
    const chains = new Set();
    const seen = new Set();
    for (const raw of String(value).split(',')) {
        const item = raw.trim();
        if (!item || item === '_') continue;
        const [chain, numeric] = splitAlphaNum(item);
        if (!chain || !numeric) {
            continue;
        }
        const residue = Number(numeric);
        if (!Number.isFinite(residue)) {
            continue;
        }
        const key = `${chain}:${residue}`;
        if (seen.has(key)) continue;
        seen.add(key);
        residues.push({ chain, residue });
        chains.add(chain);
    }
    return { residues, chains: Array.from(chains) };
}

function splitAlphaNum(str) {
    const value = String(str || '').split(':')[0];
    const match = /^([A-Za-z0-9]+?)(-?\d+)$/.exec(value);
    return match ? [match[1], match[2]] : ['', ''];
}

function motifExpression(motif) {
    return mergeExpressions(parseMotif(motif).residues.map(({ chain, residue }) => residueExpression(chain, residue)));
}

// Query motif residues split by whether the hit has a partner for them ('_' marks a missing partner).
function splitQueryMotif(queryResidues = '', targetResidues = '') {
    const query = String(queryResidues).split(',');
    const target = String(targetResidues).split(',');
    const matched = [];
    const unmatched = [];
    query.forEach((residue, i) => {
        const partner = target[i]?.trim();
        (partner && partner !== '_' ? matched : unmatched).push(residue);
    });
    return { matched: matched.join(','), unmatched: unmatched.join(',') };
}

function chainSetExpression(motif) {
    return mergeExpressions(parseMotif(motif).chains.map(chain => chainExpression(chain)));
}

function nonChainSetExpression(motif) {
    const chains = chainSetExpression(motif);
    if (!chains) return null;
    return MS.struct.modifier.exceptBy({
        0: MS.struct.generator.all(),
        by: chains,
    });
}

async function deleteReprGroup(plugin, state) {
    for (const ref of state.reprRefs || []) {
        await plugin.state.data.build().delete(ref).commit();
    }
    state.reprRefs = [];
}

async function addRepr(plugin, state, input, structure, label, expression, color, alpha, type) {
    const repr = await addRepresentation(
        plugin,
        structure,
        label,
        expression,
        color,
        alpha,
        type,
        input?.representationQuality || 'viewer',
    );
    const ref = representationRef(repr);
    if (ref) state.reprRefs.push(ref);
}

async function applyRepresentations(plugin, state, input) {
    const key = `${input.showQuery}:${input.showTarget}:${input.alignment?.queryresidues}:${input.alignment?.targetresidues}`;
    if (state.reprKey === key) return;
    state.reprKey = key;
    await deleteReprGroup(plugin, state);

    const queryMotifSplit = splitQueryMotif(input.alignment?.queryresidues, input.alignment?.targetresidues);
    const queryMotif = motifExpression(queryMotifSplit.matched);
    const queryUnmatched = motifExpression(queryMotifSplit.unmatched);
    const targetMotif = motifExpression(input.alignment?.targetresidues);
    const queryChains = chainSetExpression(input.alignment?.queryresidues);
    const targetChains = chainSetExpression(input.alignment?.targetresidues);

    if (input.showQuery === 2) {
        await addRepr(plugin, state, input, state.query, 'query-rest', nonChainSetExpression(input.alignment?.queryresidues), QueryLightColor, 0.3, 'cartoon');
    }
    if (input.showQuery >= 1) {
        await addRepr(plugin, state, input, state.query, 'query-matched', queryChains, QueryLightColor, 0.8, 'cartoon');
    }
    await addRepr(plugin, state, input, state.query, 'query-motif', queryMotif, QueryColor, 1, 'ball-and-stick');
    await addRepr(plugin, state, input, state.query, 'query-motif-unmatched', queryUnmatched, QueryColor, UnmatchedAlpha, 'ball-and-stick');

    if (input.showTarget === 2) {
        await addRepr(plugin, state, input, state.target, 'target-rest', nonChainSetExpression(input.alignment?.targetresidues), TargetLightColor, 0.3, 'cartoon');
    }
    if (input.showTarget >= 1) {
        await addRepr(plugin, state, input, state.target, 'target-matched', targetChains, TargetLightColor, 0.8, 'cartoon');
    }
    await addRepr(plugin, state, input, state.target, 'target-motif', targetMotif, TargetColor, 1, 'ball-and-stick');
}

function resetSceneState(state) {
    state.query = null;
    state.target = null;
    state.reprRefs = [];
    state.reprKey = null;
}

async function rebuildScene(plugin, state, input) {
    await plugin.clear();
    resetSceneState(state);
    // Faded residues stay hoverable; molstar only picks objects at least this opaque.
    plugin.canvas3d?.setProps({ renderer: { pickingAlphaThreshold: UnmatchedAlpha } });

    state.query = await loadStructureFromData(plugin, normalizedPdbSourceFromText(input.queryPdb, 'queryStructure'));
    const targetSource = normalizedPdbSourceFromText(input.targetPdb, 'targetStructure', { dropConect: true });
    const targetTransform = mat4FromCommaStrings(input.alignment?.tmat, input.alignment?.umat);
    state.target = await loadStructureFromData(plugin, targetSource, 'targetStructure');
    state.target = await transformStructureConformation(plugin, state.target, targetTransform);
    await applyRepresentations(plugin, state, input);
    const loci = lociFromExpression(state.query, motifExpression(input.alignment?.queryresidues));
    if (loci) plugin.managers.camera.focusLoci(loci, { durationMs: 100, extraRadius: 10, minRadius: 5 });
    else plugin.managers.camera.reset();
}

function structureEvent(state, current, type) {
    if (!isValidLoci(current?.loci)) {
        return { type, hasLoci: false };
    }
    const side = structuresMatch(current.loci.structure, state.query?.cell?.obj?.data)
        ? 'query'
        : 'target';
    const residue = residueInfoFromLoci(current.loci);
    if (!residue) return { type, side, hasLoci: true };

    return {
        type,
        side,
        hasLoci: true,
        chain: residue.authChain || residue.chain,
        // Motifs are written in author numbering.
        residue: residue.authResidue ?? residue.residue,
        residueName: residue.threeLetter,
    };
}

function makeCIF(state) {
    return structuresToCif([
        { name: 'query', structure: state.query?.cell?.obj?.data },
        { name: 'target', structure: state.target?.cell?.obj?.data },
    ]);
}

function motifComponent(label, motif, color, alpha = 1) {
    const chains = compressResiduesByChain(
        parseMotif(motif).residues.map(({ chain, residue }) => ({ chain, seq: residue })),
    );
    if (!Object.keys(chains).length) return null;
    return { label, type: 'ball-and-stick', color, alpha, typeParams: { sizeFactor: MotifRadius }, chains };
}

function exportEntries(state, input) {
    const split = splitQueryMotif(input?.alignment?.queryresidues, input?.alignment?.targetresidues);
    const targetLabel = (input?.alignment?.target || 'target').replace(/\.(pdb|cif)$/i, '');
    return exportStructureEntries([
        {
            id: `folddisco-query:${input?.alignment?.queryresidues || ''}:${input?.queryPdb?.length || 0}`,
            label: 'query',
            structure: state.query?.cell?.obj?.data,
            style: {
                baseColor: QueryLightColor,
                extraComponents: [
                    motifComponent('Motif', split.matched, QueryColor, 1),
                    motifComponent('Motif (unmatched)', split.unmatched, QueryColor, UnmatchedAlpha),
                ].filter(Boolean),
            },
        },
        {
            id: `folddisco-target:${input?.alignment?.dbkey || input?.alignment?.target || targetLabel}`,
            label: targetLabel,
            structure: state.target?.cell?.obj?.data,
            style: {
                baseColor: TargetLightColor,
                extraComponents: [
                    motifComponent('Motif', input?.alignment?.targetresidues, TargetColor, 1),
                ].filter(Boolean),
            },
        },
    ]);
}

export const folddiscoResult = {
    async update(plugin, state, input) {
        const key = `${input.alignment?.dbkey || input.alignment?.target}:${input.alignment?.queryresidues}:${input.alignment?.targetresidues}`;
        if (state.loadKey !== key) {
            state.loadKey = key;
            state.queryPdbSource = input.queryPdb;
            state.targetPdbSource = input.targetPdb;
            await rebuildScene(plugin, state, input);
            return;
        }
        if (state.queryPdbSource !== input.queryPdb || state.targetPdbSource !== input.targetPdb) {
            state.queryPdbSource = input.queryPdb;
            state.targetPdbSource = input.targetPdb;
            await rebuildScene(plugin, state, input);
            return;
        }
        await applyRepresentations(plugin, state, input);
    },

    onHover(plugin, state, input, event) {
        return structureEvent(state, event?.current, 'structure-hover');
    },

    resetView(plugin, state, input, options = {}) {
        const loci = lociFromExpression(state.query, motifExpression(input.alignment?.queryresidues));
        if (loci) plugin.managers.camera.focusLoci(loci, { durationMs: options.durationMs ?? 250, extraRadius: 10, minRadius: 5 });
        else plugin.managers.camera.reset();
    },

    async makeCIF(plugin, state) {
        return makeCIF(state);
    },

    async exportEntries(plugin, state, input) {
        return exportEntries(state, input);
    },
};
