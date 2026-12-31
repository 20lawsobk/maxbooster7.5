// Checks for the band: styles and bars that are not four-four, the instruments, the stems and their desk, a recording of yours listened
// to and made again (a cover, a band under it, the model playing on), your sound and your voices. node --test tests/band.test.mjs
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'fs'; import os from 'os'; import path from 'path'; import { fileURLToPath } from 'url';
import { open } from '../src/studio.js'; import { compose, ALL_STYLES, STYLES, METRES, INSTRUMENTS } from '../src/music.js'; import { render, wav, gridOf, STEMS } from '../src/sound.js'; import { DESK_STEMS } from '../src/desk.js'; import { dice } from '../src/rand.js'; import { load } from '../src/model.js'; import { timeline, decode, loudness } from '../src/analyze.js'; import { listenTo, keyOfChords } from '../src/remake.js'; import { takeApart, chordsOf } from '../src/hear.js'; import { profileOf, ledBy, tidyPersona } from '../src/yours.js';
process.env.STUDIO_CACHE ||= path.join(os.tmpdir(), 'studio-voices');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), M = load(path.join(ROOT, 'model/model.json')), S = open({ learned: false }), R = 44100, TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'band-'));
const rms = (x, a = 0, z = x.length) => { let s = 0, n = 0; for (let i = Math.max(0, Math.round(a)); i < Math.min(x.length, Math.round(z)); i += 3) { s += x[i] * x[i]; n++; } return Math.sqrt(s / Math.max(1, n)); }, db = (v) => 20 * Math.log10(v + 1e-12);
// A song of the model's as a recording on disk, with the notes it was written as: what a recording of yours is, with the answer known.
const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const written = (song) => { const out = []; for (const s of song.sections) for (let b = 0; b < s.bars; b++) { const c = s.chords ? s.chords[b % s.chords.length] : song.chords[(b + (s.shift || 0)) % song.chords.length]; out.push(NAMES[(((song.key + c.root) % 12) + 12) % 12] + (c.notes[1] === 3 ? 'm' : '')); } return out; };
const recorded = (name, ask, lead = 0) => { const song = compose(M, dice('rec' + name), ask), r = render(song), pad = Math.round(lead * R), L = new Float32Array(r.L.length + pad), Rr = new Float32Array(r.L.length + pad); L.set(r.L, pad); Rr.set(r.R, pad); const file = path.join(TMP, name + '.wav'); fs.writeFileSync(file, wav({ L, R: Rr })); return { file, song, chords: written(song), bar: 240 / song.bpm, lead, rec: { L, R: Rr } }; };
const POP = recorded('pop', { style: 'pop', seconds: 40 }, 0.37);

test('every style plays, the thirteen that were taught and those that stand on them; a style it does not have is refused', () => {
  assert.ok(ALL_STYLES.length >= 39); for (const style of ALL_STYLES) { const song = compose(M, dice('all' + style), { style, seconds: 9 }), r = render(song); assert.ok(r.seconds > 5, style); assert.ok(rms(r.L) > 0.02, `${style} sounds`); assert.ok(song.sections.length >= 1); if (!STYLES.includes(style)) assert.ok(STYLES.includes(song.base), `${style} stands on a taught style`); }
  assert.throws(() => S.calls.song({ style: 'polka-metal', seconds: 8 }), /style must be one of/);
  // the words of a request find them
  assert.equal(S.calls.song({ prompt: 'a slow jazz tune for a late bar', seconds: 8, seed: 1 }).info.style, 'jazz'); assert.equal(S.calls.song({ prompt: 'drum and bass, fast and dark', seconds: 8, seed: 1 }).info.style, 'dnb');
});

test('bars that are not four-four: three, six, twelve, two, five and seven to the bar, each as long as it should be', () => {
  for (const [metre, m] of Object.entries(METRES)) { const song = compose(M, dice('m' + metre), { style: 'pop', metre, bpm: 120, seconds: 12 }), g = gridOf(song), r = render(song); assert.equal(g.steps, m.steps, metre); assert.ok(Math.abs(r.bar - (m.steps * 60) / 120 / 4) < 1e-9, `${metre}: a bar of ${m.steps} sixteenths`); for (const k of r.kicks) { const s = k / g.sixteenth, off = Math.abs(s - Math.round(s * 3) / 3); assert.ok(off < 0.34, `${metre}: kicks on its grid`); } }
  const w = S.calls.song({ prompt: 'a waltz for a wedding', seconds: 12, seed: 3 }); assert.equal(w.info.metre, '3/4'); assert.throws(() => S.calls.song({ metre: '9/8', seconds: 8 }), /A bar is one of/);
});

test('the songs of before sound as before', () => {
  // The band was rebuilt for stems, new instruments and other bars; a song asked for the old way must not have changed.
  // What is kept is the length and the level of eight stretches of each song: a change of one note moves these by far more than
  // another machine's arithmetic does.
  const KEPT = {"trap": {"n": 589164, "e": [0.127626, 0.121476, 0.262989, 0.269245, 0.262552, 0.259499, 0.102504, 1e-06]}, "house": {"n": 559075, "e": [0.161751, 0.151802, 0.225826, 0.270118, 0.277302, 0.261054, 0.035247, 1e-06]}, "lofi": {"n": 624580, "e": [0.130295, 0.162734, 0.125582, 0.281603, 0.283739, 0.286936, 0.045385, 0.000897]}};
  for (const [style, was] of Object.entries(KEPT)) { const r = render(compose(M, dice('same' + style), { style, seconds: 12 })), n = r.L.length; assert.equal(n, was.n, `${style}: as long as before`); for (let k = 0; k < 8; k++) { let q = 0; const a = Math.floor((k * n) / 8), z = Math.floor(((k + 1) * n) / 8); for (let i = a; i < z; i++) q += r.L[i] * r.L[i]; const now = Math.sqrt(q / (z - a)); assert.ok(Math.abs(now - was.e[k]) <= 1e-4 * Math.max(1e-3, was.e[k]) + 2e-6, `${style}: stretch ${k + 1} sounds as before (${now} for ${was.e[k]})`); } }
});

test('instruments by name take the place of the style\'s own; a name it does not have is refused with those it has', () => {
  const plain = S.calls.song({ style: 'pop', seconds: 10, seed: 5 }), piano = S.calls.song({ style: 'pop', seconds: 10, seed: 5, instruments: { keys: 'piano', bass: 'upright' } }); assert.deepEqual(piano.info.instruments, { keys: 'piano', bass: 'upright' }); assert.deepEqual(piano.info.chords, plain.info.chords, 'the same song');
  let differs = 0; for (let i = 0; i < plain.stereo.L.length; i += 11) if (Math.abs(plain.stereo.L[i] - piano.stereo.L[i]) > 1e-4) differs++; assert.ok(differs > 1000, 'and it sounds different'); assert.ok(INSTRUMENTS.length >= 20);
  assert.throws(() => S.calls.song({ style: 'pop', seconds: 8, instruments: { keys: 'theremin' } }), /There is no instrument "theremin"/);
});

test('twelve stems: each kind of sound by itself, nothing of one in another, and together they are the song', () => {
  const s = S.calls.song({ style: 'pop', seconds: 16, seed: 9, lyrics: '[Hook]\nTurn it up loud let the low end shine\nMidnight on the sleeve and the city is mine' }), fine = s.stems({ fine: true }), names = Object.keys(fine);
  assert.ok(names.length >= 9 && names.every((n) => DESK_STEMS.includes(n)), names.join(' ')); assert.ok(names.includes('kick') && names.includes('bass') && names.includes('vocals')); assert.equal(DESK_STEMS.length, 13);
  // the kick alone has no highs to speak of, the hats alone no lows: nothing bleeds
  const k = decode(fine.kick).ch[0], h = decode(fine.hats).ch[0], hi = (x) => { let y = 0, s2 = 0; const c = 1 - Math.exp((-2 * Math.PI * 6000) / R); for (let i = 0; i < x.length; i++) { y += c * (x[i] - y); s2 += (x[i] - y) ** 2; } return Math.sqrt(s2 / x.length); }; assert.ok(hi(k) < rms(k) * 0.2, 'kick without hiss'); assert.ok(hi(h) > rms(h) * 0.5, 'hats are highs');
  // together they are the band as it is before the limiter of the master, to the sample: nothing is lost between them, nothing is there
  // twice, and a plucked string or the crackle of a record is the same alone as in the whole
  for (const style of ['pop', 'lofi', 'rock', 'salsa']) { const d = S.calls.song({ style, seconds: 12, seed: 9 }), g = render(d.song).gain, whole = render(d.song, { dry: true, gain: g }), sum = new Float32Array(whole.L.length); for (const st of STEMS) { const r = render(d.song, { stems: [st], gain: g, dry: true }); for (let i = 0; i < sum.length; i++) sum[i] += r.L[i]; } let worst = 0; for (let i = 0; i < sum.length; i++) worst = Math.max(worst, Math.abs(sum[i] - whole.L[i])); assert.ok(worst < 1e-5, `${style}: stems add up to the song (${worst})`); }
  // the stem called keys is the keys, the part called keys is the keys and the pad
  const two = S.calls.song({ style: 'pop', seconds: 12, seed: 9 }), g2 = render(two.song).gain; assert.ok(rms(render(two.song, { only: ['keys'], gain: g2, dry: true }).L) > rms(render(two.song, { stems: ['keys'], gain: g2, dry: true }).L) * 1.02);
});

test('the desk: a fader, a place, tone, room, echo, drive and a level that moves, for one stem; solo; a stem it has not is refused', () => {
  const ask = { style: 'house', seconds: 12, seed: 4 }, lev = (r, name) => { const f = r.stems({ fine: true })[name]; return f ? db(rms(decode(f).ch[0])) : -200; }, base = S.calls.song({ ...ask, desk: { pad: { gain: 0 } } });
  const low = S.calls.song({ ...ask, desk: { bass: { gain: -12 } } }); assert.ok(Math.abs(lev(low, 'bass') - (lev(base, 'bass') - 12)) < 0.3, 'the bass twelve decibels down'); assert.ok(Math.abs(lev(low, 'kick') - lev(base, 'kick')) < 0.05, 'and nothing else moved');
  const left = S.calls.song({ ...ask, desk: { hats: { pan: -1 } } }), hl = decode(left.stems({ fine: true }).hats); assert.ok(rms(hl.ch[1]) < rms(hl.ch[0]) * 0.02, 'hats all the way left');
  const solo = S.calls.song({ ...ask, desk: { drums: { solo: true } } }), names = Object.keys(solo.stems({ fine: true })); assert.ok(names.length && names.every((n) => ['kick', 'snare', 'clap', 'hats', 'percussion', 'cymbals'].includes(n)), names.join(' '));
  const moved = S.calls.song({ ...ask, desk: { kick: { moves: [{ bar: 0, gain: 0 }, { bar: 2, gain: -30 }] } } }), km = decode(moved.stems({ fine: true }).kick).ch[0], bar = moved.timeline.bar; assert.ok(rms(km, 0, bar * R * 0.5) > rms(km, bar * R * 2.2, bar * R * 3.5) * 10, 'the kick fades over two bars');
  const hit = ['snare', 'clap', 'hats'].find((n) => base.stems({ fine: true })[n]), wet = S.calls.song({ ...ask, desk: { [hit]: { echo: { time: 'eighth', feedback: 0.5, mix: 0.6 }, reverb: 0.5 } } }); assert.ok(lev(wet, hit) > lev(base, hit) + 0.5, `an echo adds to the ${hit}`);
  const loud = S.calls.song({ ...ask, desk: { master: { loud: -18 } } }); assert.ok(Math.abs(loudness([loud.stereo.L, loud.stereo.R], R).integrated - -18) < 0.7, 'the loudness asked for');
  assert.throws(() => S.calls.song({ ...ask, desk: { triangle: { gain: 3 } } }), /A song has these stems/); assert.throws(() => S.calls.song({ ...ask, desk: { bass: { gain: 'loud' } } }), /gain of bass is a number/);
  // a finished song takes the same changes one at a time
  const e = S.calls.songEdit({ timeline: base.timeline, ops: [{ op: 'level', stem: 'bass', gain: -6 }, { op: 'reverb', stem: 'snare', amount: 0.4 }, { op: 'instrument', part: 'keys', name: 'organ' }] }); assert.equal(e.changed.length, 3); assert.equal(e.timeline.desk.stems.bass.gain, -6); assert.equal(e.timeline.instruments.keys, 'organ');
});

test('a recording listened to: its tempo, where its bars begin, its key and the chord of every bar', () => {
  const t = timeline(fs.readFileSync(POP.file)), h = listenTo(POP.rec, t); assert.ok(Math.abs(h.bpm - POP.song.bpm) < 0.3, `tempo ${h.bpm} for ${POP.song.bpm}`);
  const off = (((h.first - POP.lead) % POP.bar) + POP.bar) % POP.bar; assert.ok(Math.min(off, POP.bar - off) < 0.06, `the first bar at ${h.first} s`); assert.equal(h.keyName, POP.song.keyName);
  const shift = Math.round((h.first - POP.lead) / POP.bar); let right = 0; h.chords.forEach((c, i) => { if (c.name === POP.chords[i + shift]) right++; }); assert.ok(right >= h.chords.length * 0.8, `chords right in ${right} of ${h.chords.length} bars`);
  const c = S.calls.chords({ audio_file: POP.file }); assert.equal(c.chords.length, h.bars); assert.equal(c.chords[0].bar, 1); assert.ok(c.chords[1].start > c.chords[0].start); assert.equal(c.key, POP.song.keyName);
  // what the request says about the recording is taken as said
  const said = listenTo(POP.rec, t, { bpm: 100, first: 1.5, key: 'A minor' }); assert.equal(said.bpm, 100); assert.equal(said.first, 1.5); assert.equal(said.keyName, 'A minor');
  // the key of a row of chords: C, G, Am, F is C major; Am, F, C, G is A minor
  const row = (names) => names.map((n) => ({ root: NAMES.indexOf(n.replace('m', '')), minor: n.endsWith('m'), sure: 0.5 })); assert.deepEqual(keyOfChords(row(['C', 'G', 'Am', 'F', 'C', 'G', 'Am', 'F', 'C'])).key, 0); assert.equal(keyOfChords(row(['Am', 'F', 'C', 'G', 'Am', 'F', 'C', 'G', 'Am'])).mode, 'minor');
  assert.throws(() => S.calls.chords({}), /audio_file is required/);
});

test('a cover: the chords, the form and the tempo of the recording in another style, with a tune of its own; sung when words come with it', () => {
  const c = S.calls.cover({ audio_file: POP.file, style: 'jazz', seed: 2 }), from = c.info.from; assert.equal(c.info.style, 'jazz'); assert.ok(Math.abs(c.info.bpm - POP.song.bpm) < 0.3); assert.equal(c.info.key, POP.song.keyName);
  const bars = c.song.sections.reduce((a, s) => a + s.bars, 0); assert.equal(bars, from.bars); const played = c.song.sections.flatMap((s) => s.chords.map((x) => x.name.replace(/(maj7|7)$/, ''))); assert.deepEqual(played, from.chords, 'every bar plays the chord that was heard in it');
  assert.ok(c.timeline.sections.length >= 2); assert.ok(c.stems({ fine: true }).bass);
  const waltz = S.calls.cover({ audio_file: POP.file, prompt: 'as a waltz', seed: 2 }); assert.equal(waltz.info.metre, '3/4'); assert.equal(waltz.song.sections.reduce((a, s) => a + s.bars, 0), from.bars);
  const sung = S.calls.cover({ audio_file: POP.file, style: 'rnb', seed: 2, lyrics: '[Hook]\nTurn it up loud let the low end shine\nMidnight on the sleeve and the city is mine' }); assert.ok(sung.words.length >= 10 && sung.lrc.includes('Turn it up'));
  const fast = S.calls.cover({ audio_file: POP.file, style: 'dnb', bpm: 172, seed: 2 }); assert.equal(fast.info.bpm, 172);
});

test('a band under a recording: on its bars, in its chords, under its level, and only the parts asked for', () => {
  const b = S.calls.band({ audio_file: POP.file, seed: 6 }); assert.deepEqual(b.info.parts, ['drums', 'bass', 'keys']); assert.equal(b.stereo.L.length, POP.rec.L.length, 'as long as the recording');
  const played = render(b.song, { dry: true }), six = 60 / POP.song.bpm / 4; let worst = 0; for (const k of played.kicks) { const tt = k + b.info.from - POP.lead, o = ((tt % six) + six) % six; worst = Math.max(worst, Math.min(o, six - o)); } assert.ok(played.kicks.length > 8 && worst < 0.012, `its kicks on the recording's grid (${(worst * 1000).toFixed(1)} ms)`);
  const st = b.stems(), band = decode(st.band), rec = decode(st.recording), a = Math.round(b.info.from * R), z = a + Math.round(8 * POP.bar * R); assert.ok(rms(band.ch[0], 0, a - 400) < 1e-5, 'silent before the first bar'); const under = db(rms(rec.ch[0], a, z)) - db(rms(band.ch[0], a, z)); assert.ok(under > 0.5 && under < 7, `the band ${under.toFixed(1)} dB under the recording`);
  assert.ok(b.song.sections.every((s) => !s.lead), 'no lead: the recording has the tune'); assert.ok(Math.abs(loudness([b.stereo.L, b.stereo.R], R).integrated - -14) < 1);
  const drums = S.calls.band({ audio_file: POP.file, parts: ['drums'], style: 'boombap', seed: 6 }); assert.ok(drums.song.sections.every((s) => !s.bass && !s.keys && !s.pad)); assert.equal(drums.info.style, 'boombap'); assert.throws(() => S.calls.band({ audio_file: POP.file, parts: ['kazoo'] }), /A band has/);
});

test('the model plays on after a recording: from a bar line, in its key and on its chords, the recording itself untouched', () => {
  const p = S.calls.playOn({ audio_file: POP.file, seconds: 20, seed: 8 }), a = Math.round(p.info.joined_at * R), file = decode(fs.readFileSync(POP.file)).ch[0]; let same = true; for (let i = 0; i < a; i += 13) if (p.stereo.L[i] !== file[i]) { same = false; break; } assert.ok(same, 'the recording is kept to the sample');
  const off = (((p.info.joined_at - POP.lead) % POP.bar) + POP.bar) % POP.bar; assert.ok(Math.min(off, POP.bar - off) < 0.06, `joined on a bar line (${p.info.joined_at} s)`); assert.ok(p.info.added > 12 && p.info.added < 32, `${p.info.added} s added`); assert.equal(p.song.keyName, POP.song.keyName);
  const span = 4 * POP.bar * R, step = db(rms(p.stereo.L, a, a + span)) - db(rms(p.stereo.L, a - span, a)); assert.ok(Math.abs(step) < 5, `no jump in level at the join (${step.toFixed(1)} dB)`);
  let jump = 0; for (let i = a - 40; i < a + 40; i++) jump = Math.max(jump, Math.abs(p.stereo.L[i] - p.stereo.L[i - 1])); let usual = 0; for (let i = a - R; i < a - 100; i++) usual = Math.max(usual, Math.abs(p.stereo.L[i] - p.stereo.L[i - 1])); assert.ok(jump < usual * 2.5 + 0.05, 'no click at the join');
  // what it goes round on is what the recording went round on
  const round = new Set(p.info.recording.chords), next = p.song.sections.flatMap((s) => s.chords.map((c) => c.name)); assert.ok(next.every((n) => round.has(n)), next.join(' '));
});

test('a recording taken apart: four rough parts that add up to it again', () => {
  const short = { L: POP.rec.L.subarray(R * 8, R * 34), R: POP.rec.R.subarray(R * 8, R * 34) }, parts = takeApart([short.L, short.R], R); assert.deepEqual(Object.keys(parts), ['drums', 'bass', 'middle', 'rest']);
  let worst = 0; for (let i = 0; i < short.L.length; i += 5) worst = Math.max(worst, Math.abs(short.L[i] - (parts.drums.L[i] + parts.bass.L[i] + parts.middle.L[i] + parts.rest.L[i]))); assert.ok(worst < 1e-4, `they add up (${worst})`);
  // what hits is in the drums: the true drums of this song are more like the drums part than like any other
  const g = render(POP.song).gain, truth = render(POP.song, { only: ['drums'], gain: g, dry: true }).L.subarray(R * 8 - Math.round(POP.lead * R), R * 34 - Math.round(POP.lead * R)), like = (x) => { let ab = 0, aa = 0, bb = 0; for (let i = 0; i < x.length; i += 3) { ab += x[i] * truth[i]; aa += x[i] * x[i]; bb += truth[i] * truth[i]; } return ab / Math.sqrt(aa * bb + 1e-12); };
  assert.ok(like(parts.drums.L) > 0.5 && like(parts.drums.L) > like(parts.middle.L) + 0.3 && like(parts.drums.L) > like(parts.rest.L) + 0.3, `drums ${like(parts.drums.L).toFixed(2)}`);
  const files = S.calls.apart({ audio_file: POP.file }); assert.equal(files.files.length, 4); assert.ok(files.files.every((f) => f.data.length > 1000));
});

test('your sound: a profile of your recordings leads a song where the request leaves things open, and says what it took', () => {
  const two = recorded('two', { style: 'pop', seconds: 30, bpm: 104, key: POP.song.key, mode: POP.song.mode }), made = S.calls.profile({ files: [POP.file, two.file] }), p = made.profile; assert.equal(p.songs, 2); assert.equal(made.traits.length, 2);
  assert.ok(p.tempo.low <= p.tempo.high && p.tempo.low >= Math.min(POP.song.bpm, 104) - 1 && p.tempo.high <= Math.max(POP.song.bpm, 104) + 1, JSON.stringify(p.tempo)); assert.equal(p.keys[0].name, NAMES[POP.song.key]); assert.equal(p.mode, POP.song.mode);
  const s = S.calls.song({ profile: p, seconds: 12, seed: 11 }); assert.ok(s.info.bpm >= p.tempo.low && s.info.bpm <= p.tempo.high, `tempo ${s.info.bpm}`); assert.ok(s.info.key.startsWith(NAMES[POP.song.key] + ' ')); assert.ok(s.info.led.bpm && s.info.led.key); if (p.rounds.length) assert.deepEqual(s.info.chords.slice(0, s.info.led.chords.length).map((c) => c.replace(/(maj7|7|9)$/, '')), s.info.led.chords);
  // what the request names stays
  const own = S.calls.song({ profile: p, bpm: 150, key: 'E minor', seconds: 10, seed: 11 }); assert.equal(own.info.bpm, 150); assert.equal(own.info.key, 'E minor');
  // a profile grows: the traits that were kept, and one more recording
  const more = S.calls.profile({ traits: made.traits, files: [recorded('three', { style: 'house', seconds: 30 }).file] }); assert.equal(more.profile.songs, 3);
  // by itself: three tempos give a range, the keys in the order they are used
  const q = profileOf([{ bpm: 90, key: 9, mode: 'minor' }, { bpm: 96, key: 9, mode: 'minor' }, { bpm: 120, key: 4, mode: 'minor', round: [{ step: 0, minor: true }, { step: 8, minor: false }] }]); assert.equal(q.keys[0].name, 'A'); assert.equal(q.mode, 'minor'); assert.equal(q.rounds[0].in_c.join(' '), 'Cm G#');
  const led = ledBy(q, { style: 'trap' }, dice('x')); assert.equal(led.ask.mode, 'minor'); assert.ok(led.ask.bpm === undefined || (led.ask.bpm >= 130 && led.ask.bpm <= 160), 'a tempo of yours only where the style has it'); assert.throws(() => S.calls.profile({}), /files is required/);
});

test('the model leans toward the chords you go round on, and forgets them again', () => {
  // Somebody whose songs go round on the first and the sixth chord of a minor key: of the chords the model writes in thirty songs in
  // C minor, how many are that sixth chord (G# major), before it was told, after, and after it was made to forget.
  const T = open({ learned: false }), round = { mode: 'minor', count: 3, chords: [{ step: 0, minor: true }, { step: 8, minor: false }] };
  const sixths = () => { let n = 0; for (let i = 0; i < 30; i++) for (const t of T.calls.song({ style: 'pop', key: 'C minor', seconds: 8, seed: 'lean' + i }).song.tokens) if (/^c8M/.test(t)) n++; return n; }, before = sixths();
  const l = T.calls.learnSound({ rounds: [round], strength: 4 }); assert.equal(l.rounds, 1); assert.deepEqual(l.chords, ['c0m', 'c8M']); const after = sixths(); assert.ok(after >= before * 1.8 && after >= before + 8, `that chord: ${before} times before, ${after} after`);
  T.forget({ kind: 'chords' }); assert.equal(sixths(), before, 'forgotten'); assert.throws(() => T.calls.learnSound({}), /rounds of chords/); assert.throws(() => T.calls.learnSound({ rounds: [{ mode: 'minor', chords: [{ step: 6, minor: true }, { step: 11, minor: true }] }] }), /None of these rounds/);
});

test('personas: a voice kept the same from song to song; what a request says itself comes first', () => {
  const P = { name: 'Night Shift', voice: 'kathleen', flow: 'sing', above: 4, desk: { vocals: { reverb: 0.4, echo: { time: 'quarter', mix: 0.2 } } } }, a = S.calls.song({ persona: P, style: 'rnb', seconds: 14, seed: 21 }), b = S.calls.song({ persona: P, style: 'house', seconds: 14, seed: 22 });
  assert.equal(a.info.persona, 'Night Shift'); assert.equal(a.info.voice, 'kathleen'); assert.equal(b.info.voice, 'kathleen'); assert.ok(a.words.length > 4, 'a persona sings without being asked twice'); assert.equal(a.timeline.desk.stems.vocals.reverb, 0.4);
  const other = S.calls.song({ persona: P, voice: 'joe', style: 'rnb', seconds: 14, seed: 21 }); assert.equal(other.info.voice, 'joe');
  assert.throws(() => tidyPersona({ voice: 'joe' }), /needs a name/); assert.throws(() => tidyPersona({ name: 'x', desk: { bass: { gain: 3 } } }), /belongs to the song/); assert.throws(() => tidyPersona({ name: 'x', flow: 'yodel' }), /flow is/);
});

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
