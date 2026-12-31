// MUSIC. The model writes chords, drums, bass and melody as tokens. This turns them into a song plan, and sound.js plays it.
import { write } from './model.js';
import { render, wav, METRES, STEMS, GROUP, VOICES_OF_THE_BAND, recordedIn, ownIn } from './sound.js'; import { MORE, MORE_STYLES, dress, withSevenths } from './styles.js';
export const STYLES = ['trap', 'drill', 'boombap', 'lofi', 'rnb', 'house', 'techno', 'afrobeat', 'pop', 'ambient', 'cinematic', 'reggaeton', 'synthwave'];
// Every style a song can be asked for: the thirteen the model was taught, and those that stand on one of them (styles.js).
export const ALL_STYLES = [...STYLES, ...MORE_STYLES], baseOf = (style) => MORE[style]?.base || style;
export { METRES, STEMS };
export const TEMPO = { trap: [130, 160], drill: [138, 146], boombap: [86, 96], lofi: [70, 88], rnb: [64, 80], house: [120, 126], techno: [126, 134], afrobeat: [100, 112], pop: [100, 124], ambient: [60, 80], cinematic: [70, 100], reggaeton: [88, 98], synthwave: [96, 118], ...Object.fromEntries(MORE_STYLES.map((k) => [k, MORE[k].tempo])) };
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
// A chord by its name ('Am', 'F#', 'Bbm') or as { root (0 = C), minor } -> { root, minor }, or null.
export const chordNamed = (c) => { if (c && typeof c === 'object' && Number.isFinite(c.root)) return { root: ((Math.round(c.root) % 12) + 12) % 12, minor: !!c.minor }; const m = String(c || '').trim().match(/^([A-Ga-g])([#b]?)(m(?!aj)|min)?/); if (!m) return null; const at = KEYS.indexOf(m[1].toUpperCase()); return { root: (((at + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0)) % 12) + 12) % 12, minor: !!m[3] }; };
const SHAPE = (name, quiet, soft, full) => ({ intro: { pad: 1, keys: !quiet, rise: 1 }, verse: { pad: !quiet, keys: 1, bass: 1, drums: quiet ? null : soft, fill: 1 }, hook: { pad: 1, keys: 1, bass: 1, lead: 1, double: !quiet, drums: quiet ? soft : full, crash: 1, fill: 1 }, break: { pad: 1, lead: 1, shift: 2, rise: 1 }, outro: { pad: 1, keys: 1, drums: quiet ? null : soft, soft: 1 } }[name]);
const FORM_NAME = { intro: 'intro', verse: 'verse', hook: 'hook', chorus: 'hook', full: 'hook', break: 'break', bridge: 'break', outro: 'outro' };
// ask.chords: the chords the song goes round on, given (names or { root, minor }; needs ask.key) instead of written by the model.
// ask.bars: a chord for every bar of the song, from its first; the sections then carry their own. ask.form: [{ name, bars }].
export function compose(M, r, ask = {}) {
  const style = ALL_STYLES.includes(ask.style) ? ask.style : r.any(STYLES), base = baseOf(style), metre = METRES[ask.metre] ? ask.metre : MORE[style]?.metre || '4/4', steps = METRES[metre].steps, mood = ask.mood || r.any(['dark', 'calm', 'happy', 'energetic', 'dreamy', 'romantic', 'epic', 'sad']);
  const [lo, hi] = TEMPO[style], bpm = Math.round(ask.bpm ? Math.max(50, Math.min(190, ask.bpm)) : r.int(lo, hi)), mode = ask.mode || MORE[style]?.mode || (LIGHT.includes(mood) ? (r.yes(0.7) ? 'major' : 'minor') : r.yes(0.12) ? 'major' : 'minor');
  const keyGiven = Number.isInteger(ask.key) && ask.key >= 0 && ask.key < 12, token = (c) => `c${(((c.root - ask.key) % 12) + 12) % 12}${c.minor ? 'm' : 'M'}`, round = keyGiven && Array.isArray(ask.chords) ? ask.chords.map(chordNamed).filter(Boolean) : [], perBar = keyGiven && Array.isArray(ask.bars) ? ask.bars.map(chordNamed) : [], given = round.length ? round : perBar.filter(Boolean).slice(0, 4);
  let chords = []; if (given.length) chords = given.map(token); else for (let k = 0; k < 5; k++) { chords = write(M, ['<s>', 'music', '@chords', '%' + base, '&' + mode], r, { allow: ALLOW.chords, heat: 0.9 + k * 0.1, max: 4 }); if (new Set(chords).size >= (['house', 'techno'].includes(base) ? 1 : 3) || k === 4) break; }
  while (chords.length < 4) chords.push(chords[chords.length - 1] || (mode === 'major' ? 'c0M' : 'c0m'));
  const groove = (e) => bars(write(M, ['<s>', 'music', '@drums', '%' + base, '&' + e], r, { allow: ALLOW.drums, heat: 0.85, max: 120 })); let soft = groove('low'), full = groove('high');
  let bass = bars(write(M, ['<s>', 'music', '@bass', '%' + base, '&mid'], r, { allow: ALLOW.bass, heat: 0.75, max: 90 })).map((b) => triples(b));
  // The tune is written to chords the model was taught; a given chord it never met stands in as the home chord while the tune is written.
  const cond = given.length ? chords.map((c) => (M.id.has(c) ? c : mode === 'major' ? 'c0M' : 'c0m')) : chords;
  let melody = []; for (const k of [0, 2]) for (const b of bars(write(M, ['<s>', 'music', '@melody', '%' + base, '&' + mode, '*' + mood, cond[k], cond[k + 1]], r, { allow: ALLOW.melody, heat: 0.8, max: 100 }))) melody.push(triples(b));
  const key = ask.key !== undefined ? ask.key : r.int(0, 11), sc = SCALE[mode];
  let chordList = chords.map((c) => { const [, root, q] = c.match(/^c(\d+)(\w+)$/); return { name: KEYS[(key + +root) % 12] + (q.startsWith('m') ? 'm' : q === 's' ? 'sus4' : '') + (q.endsWith('7') ? '7' : q.endsWith('9') ? '9' : ''), root: +root > 6 ? +root - 12 : +root, notes: TONE[q] || TONE.m }; });
  // A style that stands on a learned one brings its own beat and bass; a bar that is not four-four brings its own too, and the tune is laid on its grid.
  if (MORE[style] || metre !== '4/4') { const d = dress({ style, metre, key, drums: { soft, full }, bass, melody, chords: chordList, given: given.length > 0 }, r, KEYS); soft = d.drums.soft; full = d.drums.full; bass = d.bass; melody = d.melody; chordList = d.chords; }
  // The instruments a request names take the place of the style's own.
  const sounds = soundsOf(ask.instruments || ask.sounds);
  // Form: from the length asked. Intro, verse, hook, a break, the hook again, an end.
  const sec = (60 / bpm / 4) * steps, want = Math.max(8, Math.min(600, ask.seconds || 60)), fit = (want - 1.5) / sec, form = Array.isArray(ask.form) ? ask.form.map((f) => ({ name: FORM_NAME[String(f?.name || '').toLowerCase()] || 'verse', bars: Math.max(1, Math.min(64, Math.round(Number(f?.bars) || 0))) })).filter((f) => f.bars > 0) : [], barsTotal = form.length ? form.reduce((a, f) => a + f.bars, 0) : perBar.length ? perBar.length : fit < 16 ? Math.max(2, Math.round(fit)) : Math.round(fit / 4) * 4, quiet = ['ambient', 'cinematic'].includes(base);
  const plan = [], push = (name, n, p) => n > 0 && plan.push({ name, bars: n, ...p });
  if (form.length) for (const f of form) push(f.name, f.bars, SHAPE(f.name, quiet, soft, full));
  else if (barsTotal <= 3) push('hook', barsTotal, { pad: 1, keys: 1, bass: 1, lead: 1, drums: full });
  else if (barsTotal <= 8) { push('intro', 2, { pad: 1, keys: 1, drums: soft, soft: 1 }); push('hook', barsTotal - 2, { pad: 1, keys: 1, bass: 1, lead: 1, drums: full, crash: 1 }); }
  else if (barsTotal <= 16) { const intro = barsTotal >= 12 ? 4 : 2, outro = 2, verse = Math.floor((barsTotal - intro - outro) / 2 / 2) * 2; push('intro', intro, { pad: 1, keys: !quiet, rise: 1 }); push('verse', verse, { pad: !quiet, keys: 1, bass: 1, drums: quiet ? null : soft, fill: 1 }); push('hook', barsTotal - intro - outro - verse, { pad: 1, keys: 1, bass: 1, lead: 1, double: !quiet, drums: quiet ? soft : full, crash: 1 }); push('outro', outro, { pad: 1, keys: 1, soft: 1 }); }
  else { const intro = barsTotal >= 32 ? 8 : 4, outro = barsTotal >= 48 ? 8 : 4; let mid = barsTotal - intro - outro; const parts = []; const order = quiet ? ['verse', 'hook', 'break', 'hook'] : ['verse', 'hook', 'verse', 'break', 'hook', 'hook']; for (const p of order) { if (mid <= 0) break; const n = Math.min(mid, p === 'break' ? 4 : 8); parts.push([p, n]); mid -= n; } const more = quiet ? ['verse', 'hook', 'break'] : ['verse', 'hook', 'verse', 'hook', 'break', 'hook']; for (let k = 0; mid > 0; k++) { const p = more[k % more.length], n = Math.min(mid, p === 'break' ? 4 : 8); parts.push([p, n]); mid -= n; } if (parts.length > 6 && parts[parts.length - 1][0] !== 'hook') parts[parts.length - 1][0] = 'hook';
    push('intro', intro, { pad: 1, keys: !quiet, drums: quiet ? null : null, rise: 1 }); for (const [p, n] of parts) push(p, n, p === 'verse' ? { pad: !quiet, keys: 1, bass: 1, drums: quiet ? null : soft, fill: 1 } : p === 'hook' ? { pad: 1, keys: 1, bass: 1, lead: 1, double: !quiet, drums: quiet ? soft : full, crash: 1, fill: 1 } : { pad: 1, lead: 1, shift: 2, rise: 1 }); push('outro', outro, { pad: 1, keys: 1, drums: quiet ? null : soft, soft: 1 }); }
  // A chord for every bar: each section carries the chords of its own bars (a bar that was not heard takes the one before it).
  if (perBar.length) { const tone = (c) => ({ name: KEYS[c.root] + (c.minor ? 'm' : ''), root: (((c.root - key) % 12) + 12) % 12 > 6 ? (((c.root - key) % 12) + 12) % 12 - 12 : (((c.root - key) % 12) + 12) % 12, notes: c.minor ? TONE.m : TONE.M }); let at = 0, last = perBar.find(Boolean) || { root: key, minor: mode === 'minor' }; for (const s of plan) { const own = []; for (let b = 0; b < s.bars; b++) { last = perBar[at + b] || last; own.push(tone(last)); } s.chords = withSevenths(style, own); at += s.bars; } }
  return { style, mood, bpm, mode, key, keyName: KEYS[key] + (mode === 'minor' ? ' minor' : ' major'), seed: Math.floor(r() * 1e9), scale: sc, chords: chordList, tokens: cond, drums: { soft, full }, bass, melody, sections: plan, ...(base !== style ? { base } : {}), ...(metre !== '4/4' ? { metre } : {}), ...(sounds ? { sounds } : {}), band: ask.band === 'synth' ? 'synth' : 'recorded' }; // the recorded band plays what it has (sound.js), unless the synthesizer alone is asked for
}
// Which instrument plays which part, when the request says so: { bass, keys, lead, pad, second } by the name of a voice of the band,
// { kick: 'deep' | 'punch', snare: 'snare' | 'tight' | 'clap' }. A name it does not know is refused, with the names it has.
const PLAYED = ['bass', 'keys', 'lead', 'pad', 'second'];
export function soundsOf(given) { if (!given || typeof given !== 'object') return null; const out = {}; for (const [part, name] of Object.entries(given)) { const v = String(name || '').toLowerCase().trim(); if (!v) continue; if (PLAYED.includes(part)) { if (!VOICES_OF_THE_BAND.includes(v)) throw Object.assign(new Error(`There is no instrument "${name}". There are: ${VOICES_OF_THE_BAND.join(', ')}.`), { status: 400 }); out[part] = v; } else if (part === 'kick' && ['deep', 'punch'].includes(v)) out.kick = v; else if (part === 'snare' && ['snare', 'tight', 'clap'].includes(v)) out.snare = v; else throw Object.assign(new Error(`An instrument is set for one of: ${PLAYED.join(', ')}, kick (deep, punch), snare (snare, tight, clap).`), { status: 400 }); } return Object.keys(out).length ? out : null; }
export const INSTRUMENTS = VOICES_OF_THE_BAND;
// One part of a song written again by the model, for the same style, mode and chords: 'drums', 'bass' or 'melody'.
export function rewrite(M, r, song, part) {
  const style = song.base || song.style, mode = song.mode, ruled = (song.metre && song.metre !== '4/4') || MORE[song.style]?.low, turn = (pair) => [pair[1], pair[0]];
  if (part === 'drums' && ruled) return { soft: turn(song.drums.soft), full: turn(song.drums.full) }; if (part === 'bass' && ((song.metre && song.metre !== '4/4') || MORE[song.style]?.bass)) return turn(song.bass);
  if (part === 'drums') { const groove = (e) => bars(write(M, ['<s>', 'music', '@drums', '%' + style, '&' + e], r, { allow: ALLOW.drums, heat: 0.85, max: 120 })); return { soft: groove('low'), full: groove('high') }; }
  if (part === 'bass') return bars(write(M, ['<s>', 'music', '@bass', '%' + style, '&mid'], r, { allow: ALLOW.bass, heat: 0.75, max: 90 })).map((b) => triples(b));
  if (part === 'melody') { const c = song.tokens || song.chords.map((x) => 'c' + ((x.root + 12) % 12) + (x.notes.length === 3 && x.notes[1] === 4 ? 'M' : 'm')), out = []; for (const k of [0, 2]) for (const b of bars(write(M, ['<s>', 'music', '@melody', '%' + style, '&' + mode, '*' + song.mood, c[k % c.length], c[(k + 1) % c.length]], r, { allow: ALLOW.melody, heat: 0.8, max: 100 }))) out.push(triples(b)); return song.metre && song.metre !== '4/4' ? dress({ style: song.style, metre: song.metre, key: song.key, drums: song.drums, bass: song.bass, melody: out, chords: song.chords }, r, KEYS).melody : out; }
  throw Object.assign(new Error(`A song has drums, bass and a melody to write again; "${part}" is none of them.`), { status: 400 });
}
export const KEY_NAMES = KEYS;
export function play(song, { raw } = {}) { const s = render(song); return { wav: raw ? null : wav(s), stereo: raw ? s : undefined, seconds: s.seconds, kicks: s.kicks, bar: s.bar, gain: s.gain }; }
// One part alone (drums, bass, keys, lead), at the level it has in the full mix.
export const PARTS = ['drums', 'bass', 'keys', 'lead'];
export const stem = (song, part, gain) => wav(render(song, { only: [part], gain }));
export const describe = (s) => ({ style: s.style, mood: s.mood, bpm: s.bpm, key: s.keyName, ...(s.metre ? { metre: s.metre } : {}), chords: s.chords.map((c) => c.name), form: s.sections.map((x) => `${x.name} ${x.bars}`), ...(s.sounds ? { instruments: s.sounds } : {}), ...(s.band ? { band: s.band, recorded: recordedIn(s) } : {}), ...(s.own ? { own: ownIn(s) } : {}) });
