// THE DESK OF A SONG. A song the model wrote is notes, so every kind of sound in it can be played by itself: eleven stems of the band,
// and the voice and its doubles when the song has words. Here each stem gets a fader, a place between left and right, three bands of
// tone, a room, an echo, some drive, two filters, and a level that moves over time; then the song is put together again from its stems.
// Nothing is taken apart after the fact, so nothing of one stem is in another.
import { render, STEMS, GROUP, RATE, room } from './sound.js'; import { eq3, master } from './mix.js';
const fail = (m) => { throw Object.assign(new Error(m), { status: 400 }); }, clamp = (x, a, b) => Math.min(b, Math.max(a, x)), num = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v)) ? Number(v) : null;
export const VOICE_STEMS = ['vocals', 'backing'], DESK_STEMS = [...STEMS, ...VOICE_STEMS], ECHO = { sixteenth: 1, eighth: 2, dotted: 3, quarter: 4, half: 8 };
// What a request may set for one stem; what it does not name stays as the song has it.
function strip(o, name) {
  if (!o || typeof o !== 'object') fail(`What is set for ${name} is a list of settings: gain, pan, mute, solo, eq, reverb, echo, drive, lowpass, highpass, moves.`); const out = {}, put = (k, lo, hi) => { const v = num(o[k]); if (o[k] !== undefined && v === null) fail(`${k} of ${name} is a number.`); if (v !== null) out[k] = clamp(v, lo, hi); };
  put('gain', -60, 12); put('pan', -1, 1); put('reverb', 0, 1); put('drive', 0, 1); put('lowpass', 200, 20000); put('highpass', 20, 5000); if (o.mute) out.mute = true; if (o.solo) out.solo = true;
  if (o.eq && typeof o.eq === 'object') { const e = {}; for (const b of ['low', 'mid', 'high']) { const v = num(o.eq[b]); if (v !== null) e[b] = clamp(v, -18, 18); } if (Object.keys(e).length) out.eq = e; }
  const echo = o.echo ?? o.delay; if (echo && typeof echo === 'object') { const t = typeof echo.time === 'string' && ECHO[echo.time] ? echo.time : num(echo.time) !== null ? clamp(num(echo.time), 0.02, 2) : 'eighth'; out.echo = { time: t, feedback: clamp(num(echo.feedback) ?? 0.35, 0, 0.85), mix: clamp(num(echo.mix) ?? 0.3, 0, 1) }; }
  // A level that moves: points in seconds or bars, each with the decibels the fader stands at there; between two points it goes straight.
  const moves = o.moves ?? o.auto ?? o.automation; if (Array.isArray(moves)) { const pts = moves.slice(0, 200).map((p) => ({ ...(num(p?.bar) !== null ? { bar: Math.max(0, num(p.bar)) } : { at: Math.max(0, num(p?.at) ?? 0) }), gain: clamp(num(p?.gain) ?? 0, -60, 12) })); if (pts.length) out.moves = pts; }
  return out;
}
// The whole desk of a request: { stems: { bass: { gain: -3 }, drums: { eq: { high: 2 } }, vocals: { reverb: 0.3 } }, master: { loud: -14 } }.
// A group (drums, keys, lead) sets each of its stems.
export function tidyDesk(desk) {
  if (!desk || typeof desk !== 'object') return null; const out = { stems: {}, master: {} }, given = desk.stems && typeof desk.stems === 'object' ? desk.stems : Object.fromEntries(Object.entries(desk).filter(([k]) => k !== 'master'));
  for (const [name, o] of Object.entries(given)) { const names = GROUP[name] || (DESK_STEMS.includes(name) ? [name] : null); if (!names) fail(`A song has these stems: ${DESK_STEMS.join(', ')} (and the groups drums, bass, keys, lead). "${name}" is none of them.`); const s = strip(o, name); for (const n of names) out.stems[n] = { ...(out.stems[n] || {}), ...s }; }
  for (const k of Object.keys(out.stems)) if (!Object.keys(out.stems[k]).length) delete out.stems[k];
  const loud = num(desk.master?.loud); if (loud !== null) out.master.loud = clamp(loud, -30, -6); if (desk.master?.eq && typeof desk.master.eq === 'object') out.master.eq = strip({ eq: desk.master.eq }, 'the whole').eq;
  return Object.keys(out.stems).length || Object.keys(out.master).length ? out : null;
}
const pole = (x, f, high) => { const k = 1 - Math.exp((-2 * Math.PI * f) / RATE); for (let pass = 0; pass < 2; pass++) { let y = 0; for (let i = 0; i < x.length; i++) { y += k * (x[i] - y); x[i] = high ? x[i] - y : y; } } };
// One stem through its strip of the desk. `bar` is the length of a bar in seconds, for echoes on the beat and moves told in bars.
export function through(buf, s, { bar = 2, steps = 16 } = {}) {
  if (!s) return buf; const n = buf.L.length;
  if (s.highpass) { pole(buf.L, s.highpass, true); pole(buf.R, s.highpass, true); } if (s.lowpass) { pole(buf.L, s.lowpass, false); pole(buf.R, s.lowpass, false); } if (s.eq) eq3(buf, s.eq);
  if (s.drive) { const k = 1 + 9 * s.drive, norm = Math.tanh(k * 0.5) / 0.5; for (const c of [buf.L, buf.R]) for (let i = 0; i < n; i++) c[i] = Math.tanh(c[i] * k) / norm; }
  if (s.echo) { const d = Math.max(1, Math.round((typeof s.echo.time === 'string' ? (bar / steps) * ECHO[s.echo.time] : s.echo.time) * RATE)); for (const [c, o] of [[buf.L, 0], [buf.R, Math.round(d * 0.5)]]) { /* the right side answers half an echo later, so it goes from side to side */ const line = new Float32Array(d + o); let j = 0; for (let i = 0; i < n; i++) { const e = line[j]; line[j] = c[i] + e * s.echo.feedback; c[i] += e * s.echo.mix; j = (j + 1) % line.length; } } }
  if (s.reverb) room(buf, s.reverb * 1.6);
  const g0 = 10 ** ((s.gain || 0) / 20), p = s.pan || 0, gl = g0 * Math.min(1, 1 - p), gr = g0 * Math.min(1, 1 + p);
  if (s.moves) { const pts = s.moves.map((m) => [(m.bar !== undefined ? m.bar * bar : m.at) * RATE, m.gain]).sort((a, b) => a[0] - b[0]); let k = 0; for (let i = 0; i < n; i++) { while (k < pts.length - 1 && pts[k + 1][0] <= i) k++; const a = pts[k], b = pts[k + 1], db = i <= a[0] || !b ? a[1] : a[1] + ((b[1] - a[1]) * (i - a[0])) / Math.max(1, b[0] - a[0]), g = 10 ** (db / 20); buf.L[i] *= gl * g; buf.R[i] *= gr * g; } }
  else if (gl !== 1 || gr !== 1) for (let i = 0; i < n; i++) { buf.L[i] *= gl; buf.R[i] *= gr; }
  return buf;
}
const settings = (s) => s && Object.keys(s).some((k) => k !== 'solo'), heard = (b) => { for (let i = 0; i < b.L.length; i += 5) if (Math.abs(b.L[i]) > 1e-4 || Math.abs(b.R[i]) > 1e-4) return true; return false; };
// The band put together from its stems. Stems the desk does not touch are played in one pass; each one it does touch by itself.
// -> { band: { L, R }, gain, stems: () => every stem as it sounds on this desk }
export function bandOn(song, desk, { voices = false } = {}) {
  const D = desk || { stems: {}, master: {} }, full = render(song), g = full.gain, n = full.L.length, grid = { bar: full.bar, steps: Math.round(full.bar / (60 / song.bpm / 4)) }, solo = DESK_STEMS.filter((s) => D.stems[s]?.solo), hear = (s) => !D.stems[s]?.mute && (!solo.length || solo.includes(s));
  const own = STEMS.filter((s) => settings(D.stems[s]) && hear(s)), rest = STEMS.filter((s) => !own.includes(s) && hear(s)), band = { L: new Float32Array(n), R: new Float32Array(n) }, add = (b) => { for (let i = 0; i < n; i++) { band.L[i] += b.L[i]; band.R[i] += b.R[i]; } };
  const one = (names) => { const r = render(song, { stems: names, gain: g, dry: true }); return { L: r.L, R: r.R }; };
  if (rest.length) add(one(rest)); for (const s of own) add(through(one([s]), D.stems[s], grid));
  if (D.master.eq) eq3(band, D.master.eq);
  // The master as a song without a desk has it: fade in and out, and a gentle limiter (a song with a voice gets its loudness with the voice).
  if (!voices) for (const c of [band.L, band.R]) for (let i = 0; i < n; i++) { const f = Math.min(1, i / (RATE * 0.02), (n - i) / (RATE * 2.5)), v = c[i] * f; c[i] = Math.abs(v) < 0.6 ? v : Math.sign(v) * (0.6 + 0.29 * Math.tanh((Math.abs(v) - 0.6) / 0.29)); }
  return { band, gain: g, grid, hear, stems: () => Object.fromEntries(STEMS.filter(hear).map((s) => [s, one([s])]).filter(([, b]) => heard(b)).map(([s, b]) => [s, through(b, D.stems[s], grid)])) };
}
// A song without words on its desk: the finished sound, at the loudness asked for if one is.
export function mixdown(song, desk) { const D = tidyDesk(desk) || { stems: {}, master: {} }, b = bandOn(song, D), n = b.band.L.length; return { stereo: D.master.loud !== undefined ? master(b.band, n, D.master.loud) : b.band, gain: b.gain, stems: b.stems, desk: D }; }
// The stems of a song that sound at all (a style without a pad has no pad to hand out), each played by itself at the level it has in the
// whole: { kick: { L, R }, ... }. `gain` is the level of the whole song, when it is known already.
export function sounding(song, gain) { const g = gain ?? render(song).gain, out = {}; for (const s of STEMS) { const r = render(song, { stems: [s], gain: g, dry: true }); if (heard(r)) out[s] = { L: r.L, R: r.R }; } return out; }
