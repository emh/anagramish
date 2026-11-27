// Ignore orientation and which of the two word colors comes first. In the survey,
// 0 is a start-word tile (shown white there, blue in the game), never a neutral tile.
export const canonicalStylePattern = grid => {
    const horizontal = grid.map(row => [...row].reverse().join(''));
    const variants = [grid, horizontal, grid.slice().reverse(), horizontal.slice().reverse()];
    if (grid.length === grid[0].length) {
        const transpose = grid.map((_, x) => grid.map(row => row[x]).join(''));
        variants.push(transpose, transpose.map(row => [...row].reverse().join('')),
            transpose.slice().reverse(), transpose.slice().reverse().map(row => [...row].reverse().join('')));
    }
    return variants.flatMap(rows => {
        const pattern = rows.join('');
        return [pattern, pattern.replace(/[01]/g, bit => bit === '0' ? '1' : '0')];
    }).sort()[0];
};
