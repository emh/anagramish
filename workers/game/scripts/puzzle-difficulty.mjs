import {mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {difficultyFromSolutions} from '../../../puzzle-difficulty.mjs';

function indexDictionary(words) {
    const bySignature = new Map();
    const byWord = new Map();
    const coreIds = new Map();
    const coreSizes = [];

    for (const word of new Set(words)) {
        if (!/^[a-z]{5}$/.test(word)) throw new Error(`Invalid dictionary word: ${word}`);
        const signature = [...word].sort().join('');
        let group = bySignature.get(signature);
        if (!group) {
            const cores = [];
            for (let i = 0; i < signature.length; i++) {
                if (i > 0 && signature[i] === signature[i - 1]) continue;
                const core = signature.slice(0, i) + signature.slice(i + 1);
                if (!coreIds.has(core)) {
                    coreIds.set(core, coreSizes.length);
                    coreSizes.push(0);
                }
                cores.push(coreIds.get(core));
            }
            group = {id: bySignature.size, size: 0, cores};
            bySignature.set(signature, group);
        }
        group.size++;
        byWord.set(word, group);
        for (const core of group.cores) coreSizes[core]++;
    }

    const groups = [...bySignature.values()];
    for (const group of groups) {
        // Distinct signatures are one move apart iff they share one four-letter core.
        group.neighbours = group.cores.reduce((n, core) => n + coreSizes[core] - group.size, 0);
    }
    return {groups, byWord, coreCount: coreSizes.length};
}

function countFiveMoveLadders(index, start) {
    let paths = new Float64Array(index.groups.length);
    let next = new Float64Array(paths.length);
    const throughCore = new Float64Array(index.coreCount);
    paths[start.id] = 1; // The starting spelling is fixed.

    for (let move = 1; move <= 5; move++) {
        throughCore.fill(0);
        for (const {id, cores} of index.groups) {
            if (paths[id] === 0) continue;
            for (const core of cores) throughCore[core] += paths[id];
        }
        for (const {id, cores, size} of index.groups) {
            let ways = 0;
            for (const core of cores) ways += throughCore[core] - paths[id];
            // Each intermediate spelling gives a distinct ladder. On the last
            // move we want the count for one specific finish word in the group.
            next[id] = move === 5 ? ways : ways * size;
        }
        [paths, next] = [next, paths];
    }
    return paths;
}

function describeEndpoints(index, start, finish) {
    const from = index.byWord.get(start);
    const to = index.byWord.get(finish);
    if (!from || !to) throw new Error(`Missing dictionary endpoint in ${start} → ${finish}`);
    return {start, finish, startNeighbours: from.neighbours, finishNeighbours: to.neighbours,
        neighbourSum: from.neighbours + to.neighbours};
}

export function ratePuzzles(dictionaryWords, pairs) {
    const index = indexDictionary(dictionaryWords);
    const byStart = new Map();
    const rows = pairs.map(([start, finish]) => {
        const row = describeEndpoints(index, start, finish);
        const from = index.byWord.get(start);
        if (!byStart.has(from)) byStart.set(from, []);
        byStart.get(from).push(row);
        return row;
    });
    for (const [from, puzzles] of byStart) {
        const counts = countFiveMoveLadders(index, from);
        for (const row of puzzles) {
            row.solutions = counts[index.byWord.get(row.finish).id];
            row.difficulty = difficultyFromSolutions(row.solutions);
        }
    }
    return rows;
}

async function runExperiment(args) {
    const refresh = args.length === 1 && args[0] === '--refresh-counts';
    if (args.length && !refresh) throw new Error('Usage: puzzle-difficulty.mjs [--refresh-counts]');
    const [dictionary, catalog] = await Promise.all(['dictionary', 'pairs'].map(name =>
        readFile(new URL(`../data/${name}.txt`, import.meta.url), 'utf8')));
    const words = dictionary.trimEnd().split(/\r?\n/);
    const entries = catalog.trimEnd().split(/\r?\n/).map(line => line.split(','));
    if (refresh) {
        const rows = ratePuzzles(words, entries);
        const lines = rows.map(({start, finish, solutions, difficulty}, i) => {
            if (!difficulty) throw new Error(`No five-move solution for ${start} → ${finish}`);
            return [start, finish, entries[i][2], solutions].join(',');
        });
        // Daily puzzle numbers depend on line order and the trailing empty slot.
        const updated = lines.join(catalog.includes('\r\n') ? '\r\n' : '\n') + catalog.slice(catalog.trimEnd().length);
        if (updated === catalog) {
            console.log(`All ${rows.length.toLocaleString('en-US')} stored solution counts match the full dictionary.`);
            return;
        }
        const path = fileURLToPath(new URL('../data/pairs.txt', import.meta.url));
        const temporary = `${path}.${process.pid}.tmp`;
        try {
            await writeFile(temporary, updated);
            await rename(temporary, path);
        } finally {
            await rm(temporary, {force: true});
        }
        console.log(`Updated full-dictionary counts for ${rows.length.toLocaleString('en-US')} puzzles.`);
        return;
    }

    const index = indexDictionary(words);
    const rows = entries.map(([start, finish, , storedCount]) => {
        const solutions = Number(storedCount);
        const difficulty = difficultyFromSolutions(solutions);
        if (!difficulty) throw new Error(`Missing or invalid solution count for ${start} → ${finish}. Run with --refresh-counts.`);
        return {...describeEndpoints(index, start, finish), solutions, difficulty};
    });
    const header = 'puzzle_number,start,finish,five_move_solutions,difficulty_1_to_5,start_neighbours,finish_neighbours,neighbour_sum';
    const lines = rows.map((row, i) => [i, row.start, row.finish, row.solutions, row.difficulty,
        row.startNeighbours, row.finishNeighbours, row.neighbourSum].join(','));
    const output = fileURLToPath(new URL('../../../experiments/puzzle-difficulty.csv', import.meta.url));
    await mkdir(dirname(output), {recursive: true});
    await writeFile(output, [header, ...lines, ''].join('\n'));
    console.log(`Wrote difficulty ratings for ${rows.length.toLocaleString('en-US')} puzzles to ${output}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await runExperiment(process.argv.slice(2));
