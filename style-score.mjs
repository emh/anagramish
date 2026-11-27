import {canonicalStylePattern} from './style-pattern.mjs';
import {surveyStyleRatings} from './style-ratings.mjs';

// Use the same palette for the board, share squares, and style scoring.
export const getTileKind = (pair, char) => char == null || char === '' ? 'normal'
    : pair[0].includes(char) ? 'start' : pair[1].includes(char) ? 'end' : 'misc';

// A rectangular share can reflect across either axis or rotate by half a turn.
const symmetryScore = grid => {
    const reversed = grid.map(row => [...row].reverse().join(''));
    const transforms = [reversed, grid.slice().reverse(), reversed.slice().reverse()];
    if (grid.length === grid[0].length) {
        const transpose = grid.map((_, x) => grid.map(row => row[x]).join(''));
        transforms.push(transpose, transpose.slice().reverse().map(row => [...row].reverse().join('')));
    }
    const matches = target => transforms.some(rows => rows.every((row, y) => row === target[y]));
    if (matches(grid)) return 5;
    const swapped = grid.map(row => row.replace(/[01]/g, bit => bit === '0' ? '1' : '0'));
    return matches(swapped) ? 4 : 0;
};

const fullyContiguous = grid => {
    const height = grid.length, width = grid[0].length;
    const visited = new Set(), regions = new Set();
    for (const [y, row] of grid.entries()) {
        for (let x = 0; x < width; x++) {
            const color = row[x];
            const first = y * width + x;
            if (visited.has(first)) continue;
            if (regions.has(color)) return false;
            regions.add(color);
            const pending = [first];
            visited.add(first);
            while (pending.length) {
                const cell = pending.pop(), cy = Math.floor(cell / width), cx = cell % width;
                for (const [ny, nx] of [[cy - 1, cx], [cy + 1, cx], [cy, cx - 1], [cy, cx + 1]]) {
                    if (ny < 0 || ny >= height || nx < 0 || nx >= width || grid[ny][nx] !== color) continue;
                    const next = ny * width + nx;
                    if (visited.has(next)) continue;
                    visited.add(next);
                    pending.push(next);
                }
            }
        }
    }
    return true;
};

// Endpoints are fixed and do not appear in the share.
export const getStyleScore = (board, pair) => {
    const rows = board.slice(1, -1);
    const width = rows[0]?.length ?? 0;
    if (!width || !rows.every(row => row.length === width && row.every(char => typeof char === 'string' && char.length === 1))) return 0;
    const palette = { start: '0', end: '1', misc: 'w' };
    const grid = rows.map(row => row.map(char => palette[getTileKind(pair, char)]).join(''));
    // These conditions are impossible in a valid hard-mode completion. Apply them
    // to the shared rows themselves so a mode-setting change cannot bypass them.
    if (grid.some(row => row.includes('w'))) return 0;
    if (grid.length > 4) return 1;
    if (grid.length === 4 && width === 5) {
        const observed = surveyStyleRatings[canonicalStylePattern(grid)];
        if (observed !== undefined) return observed;
    }
    return symmetryScore(grid) || (fullyContiguous(grid) ? 3 : 2);
};

export const getStyleRating = getStyleScore;
