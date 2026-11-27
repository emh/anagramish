import test from 'node:test';
import assert from 'node:assert/strict';
import {getStyleScore, getTileKind} from '../../../style-score.mjs';
import {readFileSync} from 'node:fs';
import {canonicalStylePattern} from '../../../style-pattern.mjs';
import {surveyStyleRatings} from '../../../style-ratings.mjs';

const pair = ['bbbbb', 'ooooo'];
const score = rows => getStyleScore([pair[0], ...rows, pair[1]].map(row => [...row]), pair);

test('unrated designs keep the geometry fallback', () => {
    assert.equal(score(['bbobb', 'obbbo', 'obobo', 'ooboo']), 5);
    assert.equal(score(['bbobb', 'obbbo', 'obbbo', 'bbobb']), 5);
});

test('submitted ratings improve the staircase and near-staircase scores', () => {
    assert.equal(score(['bbbbo', 'bbboo', 'bbooo', 'boooo']), 5);
    assert.equal(score(['bbbbo', 'bbboo', 'bbooo', 'obooo']), 4);
});

test('asymmetric connected boards earn three, including the old one-swap tier', () => {
    assert.equal(score(['bbbbo', 'bbboo', 'boboo', 'boooo']), 3);
    assert.equal(score(['bbbbo', 'bbboo', 'boooo', 'boooo']), 3);
});

test('submitted scores override the heuristic in both directions', () => {
    assert.equal(score(['bbbbo', 'obbbo', 'oobbo', 'ooboo']), 3);
    const fromSurvey = bits => score(bits.match(/.{5}/g).map(row => row.replaceAll('0', 'b').replaceAll('1', 'o')));
    assert.equal(fromSurvey('00001101000101111110'), 3); // Previously 4.
    assert.equal(fromSurvey('00010101000101111101'), 2); // Previously 4.
    assert.equal(score(['bobbb', 'obbbb', 'oboob', 'ooboo']), 2); // Unrated normal-mode example.
});

test('any white share tile gives zero, taking priority over row count or symmetry', () => {
    for (const rows of [['bbwoo'], Array(4).fill('bbwoo'), Array(5).fill('bbwoo'), ['bbbbw', 'bbboo', 'bbooo', 'boooo']]) {
        assert.equal(score(rows), 0);
    }
});

test('more than four share rows give one, and the fixed endpoints do not count', () => {
    assert.equal(score(Array(5).fill('bbooo')), 1);
    assert.equal(score(Array(12).fill('bbooo')), 1);
    const inner = Array.from({length: 5}, () => [...'bbooo']);
    assert.equal(getStyleScore([['w'], ...inner, ['w']], pair), 1);
    const staircase = ['bbbbo', 'bbboo', 'bbooo', 'boooo'].map(row => [...row]);
    assert.equal(getStyleScore([['w'], ...staircase, ['w']], pair), 5);
});

test('uses the board palette, including start-letter precedence', () => {
    const overlappingPair = ['caulk', 'louse'];
    assert.equal(getTileKind(overlappingPair, 'l'), 'start');
    assert.equal(getTileKind(overlappingPair, 's'), 'end');
    assert.equal(getTileKind(overlappingPair, 'z'), 'misc');
    assert.equal(getTileKind(overlappingPair, null), 'normal');
    const board = ['caulk', 'lacks', 'hacks', 'shake', 'share', 'horse'].map(row => [...row]);
    assert.equal(getStyleScore(board, ['caulk', 'horse']), 3);
});

test('all recorded designs and equivalent orientations use the rounded submitted average', () => {
    const snapshot = JSON.parse(readFileSync(new URL('../../../scripts/data/style-ratings-2026-11-27.json', import.meta.url)));
    assert.equal(snapshot.ratings.length, 78);
    assert.equal(snapshot.ratings.flatMap(row => row.counts).reduce((sum, n) => sum + n, 0), 124);
    assert.equal(Object.keys(surveyStyleRatings).length, 78);
    for (const {board, counts} of snapshot.ratings) {
        const expected = Math.round(counts.reduce((sum, n, i) => sum + (i + 1) * n, 0) / counts.reduce((sum, n) => sum + n, 0));
        const rows = board.match(/.{5}/g);
        for (const candidate of [rows, rows.map(row => [...row].reverse().join('')), rows.slice().reverse(), rows.map(row => row.replace(/[01]/g, bit => bit === '0' ? '1' : '0'))]) {
            assert.equal(canonicalStylePattern(candidate), canonicalStylePattern(rows));
            assert.equal(score(candidate.map(row => row.replaceAll('0', 'b').replaceAll('1', 'o'))), expected);
        }
    }
});

test('incomplete and ragged boards still produce a safe fallback', () => {
    for (const rows of [[], [''], ['bbbbo', 'bboo']]) assert.equal(score(rows), 0);
    assert.equal(getStyleScore([['b'], ['b', null], ['o']], pair), 0);
});
