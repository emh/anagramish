// Counts are distinct five-move ladders through the full gameplay dictionary.
export function difficultyFromSolutions(count) {
    if (!Number.isSafeInteger(count) || count < 1) return null;
    if (count <= 100) return 5;
    if (count <= 1_000) return 4;
    if (count <= 10_000) return 3;
    if (count <= 50_000) return 2;
    return 1;
}
