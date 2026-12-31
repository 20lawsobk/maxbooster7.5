// A RECORDING OF YOURS, PLAYED ON. A recording that is listened to (its tempo to a hundredth, where its bars begin, the chord of every
// bar, its key, its sections) can be made again three ways: its chords and form played by the model in any of its styles (a cover), the
// model playing on from where the recording ends, and a band of the model's set under the recording. What is carried over is what can be
// heard reliably: tempo, bars, chords, key and form. The tune of a recording and the pattern of its drums are not (hear.js says why), so a
// cover has a tune of its own, and what plays on after a recording is the model's band, not the band that was recorded.
import { compose, ALL_STYLES, KEY_NAMES } from './music.js'; import { render, RATE } from './sound.js'; import { hear, barPhase } from './hear.js'; import { stretch } from './cut.js'; import { master } from './mix.js';
const fail = (m) => { throw Object.assign(new Error(m), { status: 400 }); }, clamp = (x, a, b) => Math.min(b, Math.max(a, x));
// The chords a key calls its own: [steps above the key note, minor?]. A minor key takes its fifth both ways.
const OWN = { major: [[0, 0], [2, 1], [4, 1], [5, 0], [7, 0], [9, 1]], minor: [[0, 1], [3, 0], [5, 1], [7, 1], [7, 0], [8, 0], [10, 0]] };
// The key a row of heard chords stands in: the one whose own chords cover the most bars. A major key and the minor a third below share
// their chords; between those two, the one whose home chord is heard most and stands first or last, and then the one the spectrum said.
export function keyOfChords(chords, guess) {
  const w = new Float64Array(24); for (const c of chords) w[c.root * 2 + (c.minor ? 1 : 0)] += 0.3 + (c.sure ?? 0.5); const total = w.reduce((a, v) => a + v, 0) || 1, ends = [chords[0], chords[chords.length - 1]].filter(Boolean); let best = null;
  for (let k = 0; k < 12; k++) for (const mode of ['major', 'minor']) { let s = 0; for (const [d, m] of OWN[mode]) s += w[((k + d) % 12) * 2 + m]; const home = k * 2 + (mode === 'minor' ? 1 : 0), v = s / total + 0.25 * (w[home] / total) + 0.04 * ends.filter((c) => c.root * 2 + (c.minor ? 1 : 0) === home).length + (guess && guess.key === k && guess.mode === mode ? 0.05 : 0); if (!best || v > best.v) best = { key: k, mode, v, inside: s / total }; }
  return { key: best.key, mode: best.mode, inside: +best.inside.toFixed(2) };
}
// A key as a request may give it: 'A minor', 'F#', 9, { key, mode }.
const keyAsked = (k) => { if (k === undefined || k === null || k === '') return null; if (typeof k === 'object') return Number.isInteger(k.key) ? { key: ((k.key % 12) + 12) % 12, mode: k.mode === 'major' ? 'major' : 'minor' } : null; if (typeof k === 'number' || /^\d+$/.test(String(k))) return { key: ((+k % 12) + 12) % 12, mode: null }; const m = String(k).trim().match(/^([A-Ga-g])([#b]?)\s*(major|minor|maj|min|m)?/i); if (!m) fail(`A key is a note and major or minor, such as "A minor" or "F# major".`); const at = KEY_NAMES.indexOf(m[1].toUpperCase()); return { key: (((at + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0)) % 12) + 12) % 12, mode: m[3] ? (/^maj/i.test(m[3]) ? 'major' : 'minor') : null }; };
const NAME = { intro: 'intro', verse: 'verse', chorus: 'hook', bridge: 'break', outro: 'outro', full: 'hook' };
// The sections that were heard, in bars, each long one in blocks of eight so that every eight bars there is a fill and a new start.
function formOf(sections, first, bar, bars) {
  if (!Array.isArray(sections) || sections.length < 2) return null; const out = []; let used = 0;
  for (const s of sections) { const to = Math.min(bars, Math.round((s.end - first) / bar)); let n = to - used; if (n < 1) continue; const name = NAME[s.label] || 'verse'; while (n > 0) { const b = n > 10 ? 8 : n; out.push({ name, bars: b }); n -= b; } used = to; }
  if (!out.length) return null; if (used < bars) out[out.length - 1].bars += bars - used; return out.length > 1 ? out : null;
}
const level = (x, a, z) => { a = Math.max(0, Math.round(a)); z = Math.min(x.L.length, Math.round(z)); let s = 0, n = 0; for (let i = a; i < z; i += 3) { const v = (x.L[i] + (x.R || x.L)[i]) / 2; s += v * v; n++; } return n ? Math.sqrt(s / n) : 0; };

// What a recording is, for a song to be written to it. rec: { L, R } at 44.1 kHz; t: its timeline (analyze.js). A tempo, a key or the
// second its first bar begins at that the request gives is taken as given: a voice alone has no beat to find.
// -> { seconds, bpm, heard_bpm, first, bar, bars, full (bars that are whole), key, mode, keyName, chords: [{ root, minor, name, sure }], round, roundChords, sections, levels, sure }
export function listenTo(rec, t, given = {}) {
  const seconds = rec.L.length / RATE; if (seconds < 6) fail('A recording to work on is at least six seconds long.'); const heardBpm = t.bpm || 120; let bpm, first;
  if (given.bpm !== undefined && given.bpm !== null && given.bpm !== '') { bpm = Number(given.bpm); if (!(bpm >= 40 && bpm <= 220)) fail('A tempo is 40 to 220 beats a minute.'); first = given.first !== undefined ? Math.max(0, Number(given.first) || 0) : t.silence?.startSeconds || 0; }
  else { const fine = stretch({ L: rec.L, R: rec.R || rec.L, bpm: heardBpm, downbeats: t.downbeats || [] }, seconds, 0), down = t.downbeats?.[0] ?? t.beats?.[0] ?? 0; bpm = fine.bpm || heardBpm; first = given.first !== undefined ? Math.max(0, Number(given.first) || 0) : fine.beats?.length ? fine.beats.reduce((q, x) => (Math.abs(x - down) < Math.abs(q - down) ? x : q), fine.beats[0]) : down; }
  // Where the bars begin is heard from where the chords change and the low end comes in, unless the request says where the first bar is.
  let moved = 0, doubled = false; if (given.first === undefined) { const ph = barPhase([rec.L, rec.R || rec.L], RATE, first, bpm); first = ph.first; moved = ph.moved; if (ph.doubled && (given.bpm === undefined || given.bpm === null || given.bpm === '')) { bpm = ph.bpm; doubled = true; } }
  const bar = 240 / bpm, h = hear([rec.L, rec.R || rec.L], RATE, { ...t, bpm, downbeats: [first] }); if (h.bars < 2) fail('The recording is shorter than two bars.');
  const said = String(t.musical_key || '').match(/^([A-G]#?)\s*(major|minor)?/), guess = said ? { key: KEY_NAMES.indexOf(said[1]), mode: said[2] || 'major' } : null, asked = keyAsked(given.key), found = keyOfChords(h.chords, guess), key = asked ? asked.key : found.key, mode = asked?.mode || (asked ? (found.key === asked.key ? found.mode : guess?.mode || 'minor') : found.mode);
  const chords = h.chords.map((c) => ({ root: c.root, minor: c.minor, name: c.name, sure: c.sure })), full = Math.max(1, Math.min(h.bars, Math.floor((seconds - first + 0.02) / bar))), levels = Array.from({ length: h.bars }, (_, i) => level(rec, (first + i * bar) * RATE, (first + (i + 1) * bar) * RATE));
  // The chords it goes round on: at every place of the round, the chord most bars have there.
  const p = h.round || Math.min(4, chords.length), roundChords = Array.from({ length: p }, (_, at) => { const votes = new Map(); for (let i = at; i < chords.length; i += p) { const id = chords[i].root * 2 + (chords[i].minor ? 1 : 0); votes.set(id, (votes.get(id) || 0) + 0.3 + chords[i].sure); } const [id] = [...votes.entries()].sort((a, b) => b[1] - a[1])[0]; return { root: id >> 1, minor: !!(id & 1), name: KEY_NAMES[id >> 1] + (id & 1 ? 'm' : '') }; });
  return { seconds: +seconds.toFixed(2), bpm: +bpm.toFixed(2), heard_bpm: heardBpm, first: +first.toFixed(3), bar: +bar.toFixed(4), bars: h.bars, full, key, mode, keyName: `${KEY_NAMES[key]} ${mode}`, chords, round: h.round || 0, roundChords, sections: (t.sections || []).map((x) => ({ start: x.start, end: x.end, label: x.label })), levels, sure: +(chords.reduce((a, c) => a + c.sure, 0) / chords.length).toFixed(2), in_key: found.inside, moved, doubled };
}
// A style for a tempo, when the request names none.
export const styleFor = (bpm) => (bpm < 80 ? 'rnb' : bpm < 100 ? 'boombap' : bpm < 118 ? 'pop' : bpm <= 132 ? 'house' : 'trap');
const styleOf = (ask, bpm) => { if (ask.style && !ALL_STYLES.includes(ask.style)) fail(`style must be one of: ${ALL_STYLES.join(', ')}.`); return ask.style || styleFor(bpm); };

// A cover: the chords of every bar, the form, the key and the tempo of the recording, played by the model in the style asked for, with
// drums, bass and a tune of its own. `ask.bpm` gives it another tempo.
export function cover(M, r, heard, ask = {}) {
  const song = compose(M, r, { style: styleOf(ask, heard.bpm), mood: ask.mood, bpm: ask.bpm || heard.bpm, key: heard.key, mode: heard.mode, chords: heard.roundChords, bars: heard.chords, form: formOf(heard.sections, heard.first, heard.bar, heard.bars) || undefined, metre: ask.metre, instruments: ask.instruments });
  if (!ask.bpm) song.bpm = heard.bpm; return song;
}

// Steady company for a recording in which no sections were heard: a lighter first eight bars, then the full band, a soft last few.
const steady = (bars) => { const out = [], end = bars >= 16 ? 4 : bars >= 8 ? 2 : 0; let n = bars - end, k = 0; while (n > 0) { const b = n > 10 ? 8 : n; out.push({ name: k === 0 && bars > 8 ? 'verse' : 'hook', bars: b }); n -= b; k++; } if (end) out.push({ name: 'outro', bars: end }); return out; };
export const BAND_PARTS = ['drums', 'bass', 'keys', 'lead'];
// A band under the recording: drums, bass and keys (or the parts asked for) written to its bars and chords, to start on its first bar.
// -> the song; `under` puts it with the recording.
export function band(M, r, heard, ask = {}) {
  const parts = Array.isArray(ask.parts) && ask.parts.length ? ask.parts.map((p) => String(p).toLowerCase()) : ['drums', 'bass', 'keys']; for (const p of parts) if (!BAND_PARTS.includes(p)) fail(`A band has: ${BAND_PARTS.join(', ')}.`);
  const song = compose(M, r, { style: styleOf(ask, heard.bpm), mood: ask.mood, bpm: heard.bpm, key: heard.key, mode: heard.mode, chords: heard.roundChords, bars: heard.chords.slice(0, heard.full), form: formOf(heard.sections, heard.first, heard.bar, heard.full) || steady(heard.full), instruments: ask.instruments }); song.bpm = heard.bpm;
  for (const s of song.sections) { if (!parts.includes('drums')) s.drums = null; if (!parts.includes('bass')) s.bass = 0; if (!parts.includes('keys')) { s.keys = 0; s.pad = 0; } if (!parts.includes('lead')) { s.lead = 0; s.double = 0; } else if (s.name !== 'intro' && s.name !== 'outro') s.lead = 1; s.rise = 0; }
  song.parts = parts; return song;
}
// The recording with the band under it: the band comes in on the first bar, `below` decibels under the recording (3 by default), and
// the whole is brought to one loudness. -> { stereo, band: the band alone as it sounds in the mix, from, gain }
export function under(rec, heard, song, { below = 3, loud = -14 } = {}) {
  const made = render(song, { dry: true }), n = rec.L.length, a = Math.round(heard.first * RATE), part = { L: new Float32Array(n), R: new Float32Array(n) }, end = Math.min(n - a, made.L.length), fade = Math.round(0.4 * RATE);
  const span = Math.min(end, Math.round(heard.full * heard.bar * RATE)), lr = level(rec, a, a + span), lb = level(made, 0, span), g = lb > 1e-6 ? clamp((lr / lb) * 10 ** (-clamp(Number(below) || 0, -12, 24) / 20), 0.05, 8) : 1;
  for (let i = 0; i < end; i++) { const f = Math.min(1, (end - i) / fade); part.L[a + i] = made.L[i] * g * f; part.R[a + i] = made.R[i] * g * f; }
  const mix = { L: new Float32Array(n), R: new Float32Array(n) }, R = rec.R || rec.L; for (let i = 0; i < n; i++) { mix.L[i] = rec.L[i] + part.L[i]; mix.R[i] = R[i] + part.R[i]; }
  return { stereo: master(mix, n, clamp(Number(loud) || -14, -30, -6)), band: part, from: heard.first, gain: +g.toFixed(3) };
}

// Where the music of a recording stops: the end of its last whole bar that is still about as loud as the recording usually is. A fade or
// a last chord ringing out after that is left behind.
export function lastBar(heard) { const lv = heard.levels.slice(0, heard.full), usual = [...lv].sort((a, b) => a - b)[Math.floor(lv.length * 0.6)] || 0; let i = lv.length - 1; while (i > 0 && lv[i] < usual * 0.5) i--; return i; }
// The model plays on: `seconds` more (30 by default) in the key, the tempo and on the chords of the recording, going round as it went
// round, from the bar line after its last full bar. -> { song, at (the second it is joined at), bar (the bar it takes over at), bars }
export function carryOn(M, r, heard, ask = {}) {
  const last = lastBar(heard), at = heard.first + (last + 1) * heard.bar, want = clamp(Number(ask.seconds) || 30, 4, 600), n = clamp(Math.round(want / heard.bar / 4) * 4, 4, 256), p = heard.roundChords.length;
  // The round goes on from the place it had reached; without a round, the last four bars are what it goes round on.
  const next = heard.round ? Array.from({ length: n }, (_, j) => heard.roundChords[(last + 1 + j) % p]) : Array.from({ length: n }, (_, j) => heard.chords[Math.max(0, last - 3) + (j % Math.min(4, last + 1))]);
  const lv = heard.levels.slice(0, last + 1), usual = [...lv].sort((a, b) => a - b)[lv.length >> 1] || 0, high = lv.slice(-4).reduce((a, v) => a + v, 0) / Math.min(4, lv.length) >= usual * 0.9;
  const form = n <= 4 ? [{ name: 'hook', bars: n }] : n <= 8 ? [{ name: 'hook', bars: n - 2 }, { name: 'outro', bars: 2 }] : (() => { const out = []; let left = n - 4, k = high ? 1 : 0; while (left > 0) { const b = left > 10 ? 8 : left; out.push({ name: k % 2 ? 'hook' : 'verse', bars: b }); left -= b; k++; } if (out.length > 1 && out[out.length - 1].name === 'verse') out[out.length - 1].name = 'hook'; out.push({ name: 'outro', bars: 4 }); return out; })();
  const song = compose(M, r, { style: styleOf(ask, heard.bpm), mood: ask.mood, bpm: heard.bpm, key: heard.key, mode: heard.mode, chords: heard.roundChords, bars: next, form, instruments: ask.instruments }); song.bpm = heard.bpm;
  return { song, at: +at.toFixed(3), bar: last + 1, bars: n };
}
// The recording and what the model plays after it, as one: the recording is kept to the sample up to the join, its ring after the join
// fades under the new part, and the new part is set to the level the recording had before the join and kept under its peaks.
export function joined(rec, heard, more, { part } = {}) {
  const made = part || render(more.song, { dry: true }), a = Math.min(rec.L.length, Math.round(more.at * RATE)), n = a + made.L.length, out = { L: new Float32Array(n), R: new Float32Array(n) }, R = rec.R || rec.L, span = Math.round(Math.min(8, more.bar) * heard.bar * RATE), ring = Math.round(Math.min(0.5, heard.bar / 4) * RATE);
  const lr = level(rec, a - span, a), lm = level(made, 0, Math.min(made.L.length, span)), g = lm > 1e-6 ? clamp(lr / lm, 0.1, 8) : 1; let top = 0; for (let i = 0; i < a; i += 2) top = Math.max(top, Math.abs(rec.L[i]), Math.abs(R[i])); top = clamp(top, 0.3, 0.98);
  out.L.set(rec.L.subarray(0, a)); out.R.set(R.subarray(0, a)); for (let i = 0; i < ring && a + i < rec.L.length; i++) { const f = 1 - i / ring; out.L[a + i] += rec.L[a + i] * f; out.R[a + i] += R[a + i] * f; }
  const knee = top * 0.75, soft = (v) => { const m = Math.abs(v); return m < knee ? v : Math.sign(v) * (knee + (top - knee) * Math.tanh((m - knee) / (top - knee))); }, end = Math.round(2.5 * RATE);
  for (let j = 0; j < made.L.length; j++) { const f = Math.min(1, (made.L.length - j) / end); out.L[a + j] = soft(out.L[a + j] + made.L[j] * g * f); out.R[a + j] = soft(out.R[a + j] + made.R[j] * g * f); }
  return { stereo: out, at: a / RATE, seconds: n / RATE, gain: +g.toFixed(3) };
}
