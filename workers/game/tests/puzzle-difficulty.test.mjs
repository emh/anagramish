import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {difficultyFromSolutions} from '../../../puzzle-difficulty.mjs';
import {ratePuzzles} from '../scripts/puzzle-difficulty.mjs';

test('counts merging and branching ladders by spelling and neighbours by legal move', () => {
    const dictionary = [
        'aaabb', 'baaab',                       // start and its anagram
        'aacbb', 'bacab', 'aacbb', 'aabbd',    // three distinct first words
        'accbb', 'acdbb',
        'cccbb', 'ccdbb',
        'cccdb', 'cddcb',                      // seven and five paths reach these
        'cccdd', 'cdcdc',                      // finish and its anagram
        'aaaeb', 'eccdd'                       // neighbours that require a detour
    ];
    const pairs = [['cccdd', 'aaabb'], ['aaabb', 'cccdd']];
    const results = ratePuzzles(dictionary, pairs);
    assert.deepEqual(results.map(({start, finish}) => [start, finish]), pairs);
    assert.deepEqual(results.map(row => row.solutions), [12, 12]);
    assert.deepEqual(results.map(row => [row.startNeighbours, row.finishNeighbours, row.neighbourSum]),
        [[3, 4, 7], [4, 3, 7]]);
    assert.deepEqual(results.map(row => row.difficulty), [5, 5]);
});

test('rates positive solution counts using inclusive, fixed star thresholds', () => {
    const boundaries = [[1, 5], [100, 5], [101, 4], [1000, 4], [1001, 3],
        [10000, 3], [10001, 2], [50000, 2], [50001, 1], [1731438, 1]];
    for (const [solutions, stars] of boundaries) assert.equal(difficultyFromSolutions(solutions), stars);
    for (const unknown of [undefined, null, 0, -1, 1.5, '100', Infinity, NaN]) {
        assert.equal(difficultyFromSolutions(unknown), null);
    }
});

test('counts five-move ladders for CAULK to HORSE with the full game dictionary', async () => {
    const text = await readFile(new URL('../data/dictionary.txt', import.meta.url), 'utf8');
    const [row] = ratePuzzles(text.trimEnd().split('\n'), [['caulk', 'horse']]);
    assert.equal(row.solutions, 53770);
    assert.equal(row.difficulty, 1); // A one-puzzle run uses the same cutoff as the full catalog.
    assert.equal(row.startNeighbours, 38);
    assert.equal(row.finishNeighbours, 191);
    assert.equal(row.neighbourSum, 229);
});

test('persists full-dictionary counts alongside the original scheduled pairs and counts', async () => {
    const catalog = await readFile(new URL('../data/pairs.txt', import.meta.url), 'utf8');
    const rows = catalog.split('\n');
    assert.equal(rows.length, 333782);
    assert.equal(rows.at(-1), ''); // The date index includes the trailing empty slot.
    assert.equal(rows[0], 'sleep,chart,5020,936335');
    assert.equal(rows[94315], 'caulk,horse,73,53770');
    assert.equal(rows[101251], 'sleep,horny,65,53170');
    assert.equal(rows.at(-2), 'aback,lousy,1,1295');
});
