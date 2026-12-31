// YOUR SOUND AND YOUR VOICES. What recordings of yours say about how you make music (your tempos, your keys, major or minor, the chords
// you go round on, how bright and how loud you finish), kept as a profile that leads a new song wherever the request leaves things open.
// And personas: a voice kept the same from song to song, by a name you give it. Nothing here is the sound of your recordings: a style
// cannot be heard reliably, so a profile never picks one.
import { KEY_NAMES, TEMPO } from './music.js'; import { tidyDesk, VOICE_STEMS } from './desk.js';
const fail = (m) => { throw Object.assign(new Error(m), { status: 400 }); }, mid = (l) => [...l].sort((a, b) => a - b)[l.length >> 1], at = (l, q) => { const s = [...l].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))]; };

// One recording, as far as it says something about its maker. heard: what remake.js heard; t: the analysis of the file.
export function traitsOf(heard, t = {}) {
  const round = heard.round && heard.sure >= 0.12 && heard.in_key >= 0.6 ? heard.roundChords.map((c) => ({ step: (((c.root - heard.key) % 12) + 12) % 12, minor: !!c.minor })) : null, b = t.balance || null;
  return { seconds: heard.seconds, bpm: heard.bpm, key: heard.key, mode: heard.mode, round, sure: heard.sure, loud: t.loudness?.integratedLUFS ?? null, tone: b ? { low: (b.sub || 0) + (b.low || 0), mid: b.lowMid || 0, high: (b.high || 0) + (b.air || 0) } : null };
}
// The profile of several recordings (or of the traits kept from earlier ones):
// { songs, tempo: { low, mid, high }, mode, modes: { minor, major }, keys: [{ key, name, share }], rounds: [{ mode, chords: [{ step, minor }], in_c: [names], count }], loud, tone }
export function profileOf(list) {
  const all = (Array.isArray(list) ? list : []).filter((x) => x && Number.isFinite(x.bpm)); if (!all.length) fail('A profile needs at least one recording that was listened to.');
  const bpms = all.map((x) => x.bpm), modes = { minor: all.filter((x) => x.mode === 'minor').length, major: all.filter((x) => x.mode === 'major').length }, keys = new Map(), rounds = new Map();
  for (const x of all) { keys.set(x.key, (keys.get(x.key) || 0) + 1); if (x.round?.length) { const id = x.mode + ':' + x.round.map((c) => c.step + (c.minor ? 'm' : '')).join('-'), had = rounds.get(id); if (had) had.count++; else rounds.set(id, { mode: x.mode, chords: x.round, in_c: x.round.map((c) => KEY_NAMES[c.step] + (c.minor ? 'm' : '')), count: 1 }); } }
  const louds = all.map((x) => x.loud).filter(Number.isFinite), tones = all.map((x) => x.tone).filter(Boolean), share = modes.minor / all.length;
  return { songs: all.length, tempo: { low: Math.round(at(bpms, 0.25)), mid: Math.round(mid(bpms)), high: Math.round(at(bpms, 0.75)) }, mode: share >= 0.6 ? 'minor' : share <= 0.4 ? 'major' : null, modes,
    keys: [...keys.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([key, n]) => ({ key, name: KEY_NAMES[key], share: +(n / all.length).toFixed(2) })), rounds: [...rounds.values()].sort((a, b) => b.count - a.count).slice(0, 6),
    loud: louds.length ? +mid(louds).toFixed(1) : null, tone: tones.length ? { low: +mid(tones.map((x) => x.low)).toFixed(1), mid: +mid(tones.map((x) => x.mid)).toFixed(1), high: +mid(tones.map((x) => x.high)).toFixed(1) } : null };
}
const one = (list, weight, r) => { const total = list.reduce((a, x) => a + weight(x), 0); let v = r() * total; for (const x of list) { v -= weight(x); if (v <= 0) return x; } return list[list.length - 1]; };
// A request led by a profile. What the request names stays as it is; what it leaves open is taken from the profile, by the dice of the
// song: a tempo from your usual range (inside the style's own, when a style is named), major or minor as you mostly write, one of your
// keys, and one of the rounds of chords you go round on. -> { ask, took: what was taken from the profile }
export function ledBy(profile, ask, r) {
  if (!profile || typeof profile !== 'object' || !profile.tempo) fail('A profile is what `profile` gave for your recordings.'); const out = { ...ask }, took = {};
  if (!out.bpm) { const [lo, hi] = out.style && TEMPO[out.style] ? TEMPO[out.style] : [50, 190], a = Math.max(profile.tempo.low, lo), b = Math.min(profile.tempo.high, hi); if (a <= b) { out.bpm = Math.round(a + r() * (b - a)); took.bpm = out.bpm; } }
  if (!out.mode && profile.mode) { out.mode = profile.mode; took.mode = out.mode; }
  if (out.key === undefined && profile.keys?.length) { out.key = one(profile.keys, (k) => k.share, r).key; took.key = KEY_NAMES[out.key]; }
  if (!out.chords && profile.rounds?.length && Number.isInteger(out.key)) { const fit = profile.rounds.filter((x) => !out.mode || x.mode === out.mode), round = one(fit.length ? fit : profile.rounds, (x) => x.count, r); if (!out.mode) { out.mode = round.mode; took.mode = out.mode; } out.chords = round.chords.map((c) => ({ root: (out.key + c.step) % 12, minor: c.minor })); took.chords = out.chords.map((c) => KEY_NAMES[c.root] + (c.minor ? 'm' : '')); }
  return { ask: out, took };
}
// How a finished song is brought to the loudness and the tone of your own: the master of its desk. `own` is the tone of the song as the
// model played it ({ low, mid, high } shares of its sound, as analyze.js gives them); the difference to yours is evened out, gently.
export function finishLike(profile, own) {
  const m = {}; if (Number.isFinite(profile?.loud)) m.loud = Math.max(-18, Math.min(-8, profile.loud));
  if (profile?.tone && own) { const eq = {}; for (const b of ['low', 'mid', 'high']) if (profile.tone[b] > 0 && own[b] > 0) { const d = Math.max(-4, Math.min(4, 5 * Math.log10(profile.tone[b] / own[b]))); if (Math.abs(d) >= 0.5) eq[b] = +d.toFixed(1); } if (Object.keys(eq).length) m.eq = eq; }
  return m;
}

// A persona: { name, voice (a built-in voice or the folder of a voice of your own), flow ('sing' | 'rap'), above (decibels over the
// band), desk: { vocals: { reverb, echo, eq ... }, backing: { ... } } }. What a request says itself comes first.
export function tidyPersona(p) {
  if (!p || typeof p !== 'object') fail('A persona is a name, a voice, and how it sings.'); const name = String(p.name || '').trim().slice(0, 60); if (!name) fail('A persona needs a name.');
  const out = { name }; if (p.voice) out.voice = String(p.voice); if (p.flow) { if (!['sing', 'rap'].includes(p.flow)) fail('flow is "sing" or "rap".'); out.flow = p.flow; } if (p.above !== undefined && Number.isFinite(Number(p.above))) out.above = Math.max(-6, Math.min(12, Number(p.above)));
  if (p.desk) { const d = tidyDesk(p.desk); if (d) { for (const k of Object.keys(d.stems)) if (!VOICE_STEMS.includes(k)) fail(`A persona sets the voice: ${VOICE_STEMS.join(', ')}. "${k}" belongs to the song.`); if (Object.keys(d.stems).length) out.desk = { stems: d.stems }; } }
  return out;
}
export function withPersona(req, persona) {
  const p = tidyPersona(persona), out = { ...req }; if (out.voice === undefined && p.voice) out.voice = p.voice; if (out.flow === undefined && p.flow) out.flow = p.flow; if (out.above === undefined && p.above !== undefined) out.above = p.above;
  if (p.desk) { const mine = out.desk && typeof out.desk === 'object' ? (out.desk.stems && typeof out.desk.stems === 'object' ? out.desk : { stems: Object.fromEntries(Object.entries(out.desk).filter(([k]) => k !== 'master')), master: out.desk.master }) : { stems: {} }; out.desk = { ...mine, stems: { ...p.desk.stems, ...mine.stems } }; }
  if (out.vocals === undefined && !out.lyrics) out.vocals = true; /* a persona is asked for to be heard */ return { req: out, persona: p };
}
