// MUSIC. The model writes chords, drums, bass and melody as tokens. This turns them into a song plan, and sound.js plays it.
import { write } from './model.js';
import { render, wav } from './sound.js';
export const STYLES = ['trap', 'drill', 'boombap', 'lofi', 'rnb', 'house', 'techno', 'afrobeat', 'pop', 'ambient', 'cinematic', 'reggaeton', 'synthwave'];
export const TEMPO = { trap: [130, 160], drill: [138, 146], boombap: [86, 96], lofi: [70, 88], rnb: [64, 80], house: [120, 126], techno: [126, 134], afrobeat: [100, 112], pop: [100, 124], ambient: [60, 80], cinematic: [70, 100], reggaeton: [88, 98], synthwave: [96, 118] };
const SCALE = { minor: [0, 2, 3, 5, 7, 8, 10], major: [0, 2, 4, 5, 7, 9, 11] }, TONE = { m: [0, 3, 7], M: [0, 4, 7], m7: [0, 3, 7, 10], M7: [0, 4, 7, 11], m9: [0, 3, 7, 10, 14], M9: [0, 4, 7, 11, 14], s: [0, 5, 7] };
const KEYS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const LIGHT = ['happy', 'romantic', 'dreamy', 'calm'];
// Shapes the model must keep: drums are hits and two bar lines, bass and melody come as place, pitch and length.
const triple = (a) => (t, out) => { const i = out.filter((x) => x !== '|').length % 3, bars = out.filter((x) => x === '|').length; if (bars >= 2) return false; if (i === 0) return t[0] === 's' || (t === '|' && out.length > 0) ; if (i === 1) return t[0] === a; return t[0] === 'l'; };
const ALLOW = {
  drums: (t, out) => (out.filter((x) => x === '|').length < 2 && (/^[KSCHOPR]\d+$/.test(t) || (t === '|' && out.length > 0 && out[out.length - 1] !== '|'))),
  chords: (t, out) => out.length < 4 && /^c\d+(?:m|M|s)\d?$/.test(t),
  bass: triple('i'), melody: triple('p'),
};
const bars = (toks) => { const out = [[]]; for (const t of toks) t === '|' ? out.push([]) : out[out.length - 1].includes(t) && /^[KSCHOPR]/.test(t) ? 0 : out[out.length - 1].push(t); const two = out.slice(0, 2); while (two.length < 2) two.push(two[0] || []); return two; };
const triples = (l) => { const out = []; for (let i = 0; i + 2 < l.length; i += 3) out.push([+l[i].slice(1), +l[i + 1].slice(1), +l[i + 2].slice(1)]); return out.filter((x) => x.every(Number.isFinite)).sort((x, y) => x[0] - y[0]); };
export function compose(M, r, ask = {}) {
  const style = STYLES.includes(ask.style) ? ask.style : r.any(STYLES), mood = ask.mood || r.any(['dark', 'calm', 'happy', 'energetic', 'dreamy', 'romantic', 'epic', 'sad']);
  const [lo, hi] = TEMPO[style], bpm = Math.round(ask.bpm ? Math.max(50, Math.min(190, ask.bpm)) : r.int(lo, hi)), mode = ask.mode || (LIGHT.includes(mood) ? (r.yes(0.7) ? 'major' : 'minor') : r.yes(0.12) ? 'major' : 'minor');
  let chords = []; for (let k = 0; k < 5; k++) { chords = write(M, ['<s>', 'music', '@chords', '%' + style, '&' + mode], r, { allow: ALLOW.chords, heat: 0.9 + k * 0.1, max: 4 }); if (new Set(chords).size >= (['house', 'techno'].includes(style) ? 1 : 3) || k === 4) break; }
  while (chords.length < 4) chords.push(chords[chords.length - 1] || (mode === 'major' ? 'c0M' : 'c0m'));
  const groove = (e) => bars(write(M, ['<s>', 'music', '@drums', '%' + style, '&' + e], r, { allow: ALLOW.drums, heat: 0.85, max: 120 })), soft = groove('low'), full = groove('high');
  const bass = bars(write(M, ['<s>', 'music', '@bass', '%' + style, '&mid'], r, { allow: ALLOW.bass, heat: 0.75, max: 90 })).map((b) => triples(b));
  const melody = []; for (const k of [0, 2]) for (const b of bars(write(M, ['<s>', 'music', '@melody', '%' + style, '&' + mode, '*' + mood, chords[k], chords[k + 1]], r, { allow: ALLOW.melody, heat: 0.8, max: 100 }))) melody.push(triples(b));
  const key = ask.key !== undefined ? ask.key : r.int(0, 11), sc = SCALE[mode];
  const chordList = chords.map((c) => { const [, root, q] = c.match(/^c(\d+)(\w+)$/); return { name: KEYS[(key + +root) % 12] + (q.startsWith('m') ? 'm' : q === 's' ? 'sus4' : '') + (q.endsWith('7') ? '7' : q.endsWith('9') ? '9' : ''), root: +root > 6 ? +root - 12 : +root, notes: TONE[q] || TONE.m }; });
  // Form: from the length asked. Intro, verse, hook, a break, the hook again, an end.
  const sec = (60 / bpm) * 4, want = Math.max(8, Math.min(600, ask.seconds || 60)), fit = (want - 1.5) / sec, barsTotal = fit < 16 ? Math.max(2, Math.round(fit)) : Math.round(fit / 4) * 4, quiet = ['ambient', 'cinematic'].includes(style);
  const plan = [], push = (name, n, p) => n > 0 && plan.push({ name, bars: n, ...p });
  if (barsTotal <= 3) push('hook', barsTotal, { pad: 1, keys: 1, bass: 1, lead: 1, drums: full });
  else if (barsTotal <= 8) { push('intro', 2, { pad: 1, keys: 1, drums: soft, soft: 1 }); push('hook', barsTotal - 2, { pad: 1, keys: 1, bass: 1, lead: 1, drums: full, crash: 1 }); }
  else if (barsTotal <= 16) { const intro = barsTotal >= 12 ? 4 : 2, outro = 2, verse = Math.floor((barsTotal - intro - outro) / 2 / 2) * 2; push('intro', intro, { pad: 1, keys: !quiet, rise: 1 }); push('verse', verse, { pad: !quiet, keys: 1, bass: 1, drums: quiet ? null : soft, fill: 1 }); push('hook', barsTotal - intro - outro - verse, { pad: 1, keys: 1, bass: 1, lead: 1, double: !quiet, drums: quiet ? soft : full, crash: 1 }); push('outro', outro, { pad: 1, keys: 1, soft: 1 }); }
  else { const intro = barsTotal >= 32 ? 8 : 4, outro = barsTotal >= 48 ? 8 : 4; let mid = barsTotal - intro - outro; const parts = []; const order = quiet ? ['verse', 'hook', 'break', 'hook'] : ['verse', 'hook', 'verse', 'break', 'hook', 'hook']; for (const p of order) { if (mid <= 0) break; const n = Math.min(mid, p === 'break' ? 4 : 8); parts.push([p, n]); mid -= n; } const more = quiet ? ['verse', 'hook', 'break'] : ['verse', 'hook', 'verse', 'hook', 'break', 'hook']; for (let k = 0; mid > 0; k++) { const p = more[k % more.length], n = Math.min(mid, p === 'break' ? 4 : 8); parts.push([p, n]); mid -= n; } if (parts.length > 6 && parts[parts.length - 1][0] !== 'hook') parts[parts.length - 1][0] = 'hook';
    push('intro', intro, { pad: 1, keys: !quiet, drums: quiet ? null : null, rise: 1 }); for (const [p, n] of parts) push(p, n, p === 'verse' ? { pad: !quiet, keys: 1, bass: 1, drums: quiet ? null : soft, fill: 1 } : p === 'hook' ? { pad: 1, keys: 1, bass: 1, lead: 1, double: !quiet, drums: quiet ? soft : full, crash: 1, fill: 1 } : { pad: 1, lead: 1, shift: 2, rise: 1 }); push('outro', outro, { pad: 1, keys: 1, drums: quiet ? null : soft, soft: 1 }); }
  return { style, mood, bpm, mode, key, keyName: KEYS[key] + (mode === 'minor' ? ' minor' : ' major'), seed: Math.floor(r() * 1e9), scale: sc, chords: chordList, tokens: chords, drums: { soft, full }, bass, melody, sections: plan };
}
// One part of a song written again by the model, for the same style, mode and chords: 'drums', 'bass' or 'melody'.
export function rewrite(M, r, song, part) {
  const style = song.style, mode = song.mode;
  if (part === 'drums') { const groove = (e) => bars(write(M, ['<s>', 'music', '@drums', '%' + style, '&' + e], r, { allow: ALLOW.drums, heat: 0.85, max: 120 })); return { soft: groove('low'), full: groove('high') }; }
  if (part === 'bass') return bars(write(M, ['<s>', 'music', '@bass', '%' + style, '&mid'], r, { allow: ALLOW.bass, heat: 0.75, max: 90 })).map((b) => triples(b));
  if (part === 'melody') { const c = song.tokens || song.chords.map((x) => 'c' + ((x.root + 12) % 12) + (x.notes.length === 3 && x.notes[1] === 4 ? 'M' : 'm')), out = []; for (const k of [0, 2]) for (const b of bars(write(M, ['<s>', 'music', '@melody', '%' + style, '&' + mode, '*' + song.mood, c[k % c.length], c[(k + 1) % c.length]], r, { allow: ALLOW.melody, heat: 0.8, max: 100 }))) out.push(triples(b)); return out; }
  throw Object.assign(new Error(`A song has drums, bass and a melody to write again; "${part}" is none of them.`), { status: 400 });
}
export const KEY_NAMES = KEYS;
export function play(song, { raw } = {}) { const s = render(song); return { wav: raw ? null : wav(s), stereo: raw ? s : undefined, seconds: s.seconds, kicks: s.kicks, bar: s.bar, gain: s.gain }; }
// One part alone (drums, bass, keys, lead), at the level it has in the full mix.
export const PARTS = ['drums', 'bass', 'keys', 'lead'];
export const stem = (song, part, gain) => wav(render(song, { only: [part], gain }));
export const describe = (s) => ({ style: s.style, mood: s.mood, bpm: s.bpm, key: s.keyName, chords: s.chords.map((c) => c.name), form: s.sections.map((x) => `${x.name} ${x.bars}`) });
