import dictionaryText from '../data/dictionary.txt';
import pairsText from '../data/pairs.txt';
import { difficultyFromSolutions } from '../../../puzzle-difficulty.mjs';
import { compareWords } from '../../../utils.js';

const dictionary = new Set(dictionaryText.split('\n'));
// Index the start of each row without allocating a string for every puzzle.
// The trailing empty row still counts toward the historical daily schedule.
const offsets = [0];
for (let end = pairsText.indexOf('\n'); end !== -1; end = pairsText.indexOf('\n', end + 1)) {
 offsets.push(end + 1);
}
export const pairCount = offsets.length;
const playablePairCount = pairsText.endsWith('\n') ? pairCount - 1 : pairCount;
function puzzleAt(offset, puzzleNumber) {
 if (offset < 0 || offset >= pairsText.length) throw new Error('This puzzle is unavailable.');
 const end = pairsText.indexOf('\n', offset);
 const [start, finish, , solutions] = pairsText.slice(offset, end === -1 ? undefined : end).split(',');
 const solutionCount = Number(solutions);
 return {pair: [start, finish], puzzleNumber, solutionCount, difficulty: difficultyFromSolutions(solutionCount)};
}
function savedOffset(pair) {
 if (!Array.isArray(pair) || ![pair[0], pair[1]].every(w => typeof w === 'string' && /^[a-z]{5}$/.test(w))) return -1;
 return pairsText.indexOf(`${pair[0]},${pair[1]},`);
}
export const calcIndex = (date) => {
 const s = new Date(date).valueOf() / 1000;
 const r = s * (Math.PI - 3) - Math.floor(s * (Math.PI - 3));
 return Math.floor(pairCount * r);
};
export function validDate(date) {
 return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0,10) === date && date <= new Date(Date.now()+86400000).toISOString().slice(0,10);
}
export function puzzle(date) {
 if (!validDate(date)) throw new Error('Choose a valid puzzle date.');
 const puzzleNumber = calcIndex(date);
 return puzzleAt(offsets[puzzleNumber], puzzleNumber);
}
export function practicePuzzle(saved) {
 const offset = savedOffset(saved);
 if (offset >= 0) return puzzleAt(offset, null);
 const index = crypto.getRandomValues(new Uint32Array(1))[0] % playablePairCount;
 return puzzleAt(offsets[index], null);
}
export function savedPuzzle(pair, puzzleNumber) {
 const numberedOffset = offsets[puzzleNumber];
 if (numberedOffset !== undefined && pairsText.startsWith(`${pair[0]},${pair[1]},`, numberedOffset)) {
  return puzzleAt(numberedOffset, puzzleNumber);
 }
 const offset = savedOffset(pair);
 return offset < 0 ? {pair, puzzleNumber, solutionCount: null, difficulty: null} : puzzleAt(offset, puzzleNumber);
}
export function checkStep(word, previous, pair, hard, row) {
 if (!/^[a-z]{5}$/.test(word) || !dictionary.has(word)) return `${word} is not in our dictionary`;
 if (compareWords(word,previous)!==4) return `${word} can only differ by one letter from ${previous}`;
 if (hard && (!Array.from(word).every(c=>pair.join('').includes(c)) || compareWords(word,pair[1])!==row)) return `${word} must have ${5-row} blue letters and ${row} orange letters`;
 return null;
}
export function checkLadder(words,pair,hard,complete=false) {
 if(!Array.isArray(words)||words.length>200||words.some(w=>typeof w!=='string')) return 'Invalid ladder.';
 if(hard&&words.length>4) return 'Hard mode allows four words.';
 let previous=pair[0];
 for(let i=0;i<words.length;i++) {const error=checkStep(words[i],previous,pair,hard,i+1);if(error)return error;previous=words[i];}
 if(complete && (words.length<4 || (hard&&words.length!==4) || compareWords(previous,pair[1])!==4)) return 'The ladder does not reach the end word.';
 return null;
}
