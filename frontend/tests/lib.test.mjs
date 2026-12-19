import test from 'node:test';
import assert from 'node:assert/strict';

import { parseResultsFoldDisco, parseResultsRiboseek, freezeDeep, splitAlphaNum } from '../lib/parseResults.js';
import { getChainName, getAccession } from '../lib/targetName.js';
import { rgb2hsl } from '../lib/ColorSpace.js';
import { makeGroupPredicate, rangeBounds } from '../lib/resultFilter.js';
import { buildSortBucket, makeComparator, sortIndices } from '../lib/resultSort.js';

test('freezeDeep freezes nested result structures', () => {
    const obj = freezeDeep({ results: [{ alignments: { 0: [{ score: 10 }] } }] });
    assert.ok(Object.isFrozen(obj));
    assert.ok(Object.isFrozen(obj.results[0].alignments[0][0]));
    assert.throws(() => { obj.results[0].alignments[0][0].score = 99; }, TypeError);
});

test('parseResultsFoldDisco and parseResultsRiboseek compute counts and strand', () => {
    const fd = parseResultsFoldDisco({
        results: [{
            db: 'pdb100',
            alignments: [{
                target: 'dir/1g2f_F.pdb',
                targetresidues: 'F207,_,F225',
                queryresidues: 'F207,F212,F225',
                idfscore: 12.3456,
                rmsd: 0.4567,
            }],
        }],
    });
    assert.equal(fd.results[0].alignmentCount, 1);
    assert.equal(fd.results[0].alignments[0][0].gaps, '101');
    assert.equal(fd.results[0].alignments[0][0].idfscore, '12.346');

    const rb = parseResultsRiboseek({
        results: [{
            db: 'rnacentral',
            alignments: [[{
                target: 'URS0000000001_9606 test rna',
                eval: 1e-5,
                score: 100,
                qStartPos: 80,
                qEndPos: 10,
            }]],
        }],
    });
    assert.equal(rb.results[0].alignments[0].strand, '-');
    assert.equal(rb.results[0].alignments[0].evalStr, '1.00e-5');
});

test('getChainName handles AFDB filenames with extensions', () => {
    assert.equal(getChainName('AF-P12345-F1-model_v4.cif.gz'), 'A');
    assert.equal(getChainName('AF-P12345-F1-model_v4'), 'A');
    assert.equal(getChainName('1g2f_F'), 'F');
    assert.equal(getAccession('AF-P12345-F1-model_v4.cif.gz'), 'P12345');
});

test('rgb2hsl returns finite hue and saturation for gray colors', () => {
    for (const hex of ['#7f7f7f', '#c7c7c7', '#000000', '#ffffff']) {
        const [h, s, l] = rgb2hsl(hex);
        assert.ok(Number.isFinite(h) && Number.isFinite(s) && Number.isFinite(l), `non-finite HSL for ${hex}`);
    }
});

test('resultFilter and resultSort filter and order alignments accurately', () => {
    const alignments = {
        0: [{ target: 'alpha', score: 10, eval: '1e-1', prob: '0.50', seqId: 20 }],
        1: [{ target: 'beta', score: 50, eval: '1e-9', prob: '0.99', seqId: 80 }],
        2: [{ target: 'gamma', score: 30, eval: '1e-4', prob: '0.80', seqId: 50 }],
    };
    assert.deepEqual(sortIndices(alignments, 'score', -1), [1, 2, 0]);
    const bucket = buildSortBucket(alignments, 'score');
    assert.deepEqual([0, 1, 2].sort(makeComparator(alignments, 'score', -1, bucket)), [1, 2, 0]);

    const bounds = rangeBounds(Object.values(alignments), 'score');
    assert.deepEqual(bounds, { min: 10, max: 50, minPositive: 10 });
    const pred = makeGroupPredicate({ target: 'bet' }, ['target']);
    assert.equal(pred(alignments[0]), false);
    assert.equal(pred(alignments[1]), true);
    assert.deepEqual(splitAlphaNum('F207:A'), ['F', '207', ':A']);
});
