// For voice training: the sounds each recorded line may consist of. stdin: ["text", ...]  ->  stdout: [[{ ways: [[...]], pause, weak, end }...], ...]
import { reading, ways } from '../src/say.js'; let s = ''; for await (const c of process.stdin) s += c;
const V = { the: [['DH', 'AH0'], ['DH', 'IY0']], a: [['AH0'], ['EY1']], to: [['T', 'UW1'], ['T', 'AH0']], and: [['AH0', 'N', 'D'], ['AE1', 'N', 'D'], ['AH0', 'N']], or: [['AO1', 'R'], ['ER0']], for: [['F', 'AO1', 'R'], ['F', 'ER0']], of: [['AH1', 'V'], ['AH0']] };
process.stdout.write(JSON.stringify(JSON.parse(s).map((t) => reading(t).map((x) => ({ w: x.w, ways: (!x.letter && V[x.w]) || ways(x).slice(0, 3), pause: x.pause || 0, end: x.end || '' })))));
