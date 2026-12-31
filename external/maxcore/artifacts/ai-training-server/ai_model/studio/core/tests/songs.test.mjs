// Checks for songs: the singer, the song as pieces that can be changed, the form of a long song, and the ear for tempo. node --test tests/songs.test.mjs
import test from 'node:test'; import assert from 'node:assert/strict'; import os from 'os'; import path from 'path'; import { fileURLToPath } from 'url';
import { open } from '../src/studio.js'; import { readLyrics, vocalPlan, songWithVoice } from '../src/sing.js'; import { songTimeline, editSong } from '../src/songedit.js'; import { compose, play, STYLES } from '../src/music.js'; import { hz } from '../src/sound.js'; import { dice } from '../src/rand.js'; import { load } from '../src/model.js'; import { analyzeAudio, loudness } from '../src/analyze.js';
process.env.STUDIO_CACHE ||= path.join(os.tmpdir(), 'studio-voices');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), M = load(path.join(ROOT, 'model/model.json')), S = open({ learned: false }), R = 44100;
const LYRICS = '[Hook]\nMidnight on the sleeve and the city is mine\nTurn it up loud let the low end shine\n\n[Verse 1]\nI was up late with the drums in my head\nEvery line that I wrote was a thing that I said\nNow the room is awake and the lights turn red\nPut the record on and forget what they said';
// The pitch of a sound at one moment, or 0 when it has none.
const pitchAt = (x, t) => { const a = Math.round(t * R), w = Math.round(R * 0.045); let e = 0; for (let i = 0; i < w; i++) e += x[a + i] ** 2; if (e / w < 1e-6) return 0; let best = 0, top = 0; for (let l = Math.floor(R / 500); l <= R / 70; l++) { let s = 0, e2 = 0; for (let i = 0; i < w; i += 2) { s += x[a + i] * x[a + i + l]; e2 += x[a + i + l] ** 2; } const c = s / Math.sqrt((e / 2) * e2 + 1e-12); if (c > top * 1.03) { top = c; best = l; } } return top > 0.5 ? R / best : 0; };

test('words are read as a hook and verses; plain lines are a verse with its first lines as the hook', () => {
  const w = readLyrics(LYRICS); assert.equal(w.hook.length, 2); assert.equal(w.verses.length, 1); assert.equal(w.verses[0].length, 4);
  const p = readLyrics('One line here\nTwo lines here\nThree lines here'); assert.equal(p.verses[0].length, 3); assert.deepEqual(p.hook, ['One line here', 'Two lines here']);
  const c = readLyrics('[Chorus]\nA\n[Verse 2]\nB\nC\n[Bridge]\nD'); assert.deepEqual(c.hook, ['A']); assert.deepEqual(c.verses, [['B', 'C']]); assert.deepEqual(c.bridge, ['D']); assert.deepEqual(readLyrics('').verses, []);
});

test('the singer: on the notes of the song and on its beat, every word with its time, the mix at one loudness', () => {
  for (const [style, bpm, voice] of [['pop', 110, 'kathleen'], ['trap', 140, 'joe']]) {
    const song = compose(M, dice('sing-' + style), { style, bpm, seconds: 45 }), r = songWithVoice(song, LYRICS, { seed: 1, voice }), x = r.vocals.L.map((v, i) => v + r.vocals.R[i]), off = [], beat = 60 / bpm / 4;
    assert.equal(r.voice, voice); assert.ok(r.lines.length >= 6 && r.words.length >= 40, `${r.lines.length} lines`); assert.equal(r.lrc.split('\n').length, r.lines.length); assert.match(r.lrc, /^\[\d\d:\d\d\.\d\d\] /);
    // in time: every word starts on the grid of the song and has sound there
    for (const w of r.words) { const g = w.start / beat; assert.ok(Math.abs(g - Math.round(g * 4) / 4) < 0.02, `${w.t} starts off the grid at ${w.start}`); const a = Math.round(w.start * R), z = Math.round(Math.min(w.end, w.start + 0.25) * R); let e = 0; for (let i = a; i < z; i++) e += x[i] ** 2; assert.ok(e / (z - a) > 1e-6, `${w.t} is silent at ${w.start}`); }
    assert.ok(r.words.every((w, i) => !i || w.start >= r.words[i - 1].start - 1e-6));
    // in tune: what is sung is the note that was asked for
    for (const w of r.words) { if (w.note === undefined || w.end - w.start < 0.14) continue; const f = pitchAt(x, w.start + Math.min((w.end - w.start) * 0.45, 0.12)); if (!f) continue; let c = 1200 * Math.log2(f / hz(w.note)); c = ((((c + 600) % 1200) + 1200) % 1200) - 600; off.push(Math.abs(c)); }
    off.sort((a, b) => a - b); assert.ok(off.length >= 12, `${off.length} sung notes measured`); assert.ok(off[off.length >> 1] < 25, `median ${off[off.length >> 1]} cents off`); assert.ok(off.filter((c) => c < 50).length / off.length > 0.9);
    if (style === 'trap') assert.ok(r.lines.some((l) => !l.sung) && r.lines.some((l) => l.sung), 'a trap song has rapped verses and a sung hook'); else assert.ok(r.lines.every((l) => l.sung));
    const l = loudness([r.stereo.L, r.stereo.R], R).integrated; let peak = 0; for (const v of r.stereo.L) peak = Math.max(peak, Math.abs(v)); assert.ok(Math.abs(l + 14) < 1 && peak < 0.9 && r.stereo.L.every(Number.isFinite), `${l} LUFS, peak ${peak}`);
    const again = songWithVoice(song, LYRICS, { seed: 1, voice }); let d = 0; for (let i = 0; i < r.stereo.L.length; i += 53) d = Math.max(d, Math.abs(r.stereo.L[i] - again.stereo.L[i])); assert.equal(d, 0, 'the same request sings the same take');
  }
  const plan = vocalPlan(compose(M, dice('p'), { style: 'trap', seconds: 45 }), LYRICS, { flow: 'sing' }); assert.ok(plan.lines.length && plan.lines.every((l) => l.mode === 'sing' && l.notes.length));
});

test('a song is pieces: one changed, the rest as it was; tempo, key, parts, sections and style', () => {
  const a = S.calls.song({ style: 'house', bpm: 124, seconds: 40, seed: 'pieces' }), T = a.timeline; assert.equal(T.kind, 'song'); assert.equal(T.bpm, 124); assert.ok(T.sections.length >= 3 && T.sections.at(-1).end === T.seconds); assert.deepEqual(Object.keys(a.stems()), ['drums', 'bass', 'keys', 'lead']);
  const same = S.calls.songEdit({ timeline: T, ops: [] }); let d = 0; for (let i = 0; i < a.stereo.L.length; i += 41) d = Math.max(d, Math.abs(a.stereo.L[i] - same.stereo.L[i])); assert.equal(d, 0);
  const hook = T.sections.find((s) => s.name === 'hook').id, e = S.calls.songEdit({ timeline: T, ops: [{ op: 'tempo', bpm: 128 }, { op: 'key', semitones: 2 }, { op: 'mute', part: 'lead', section: hook }, { op: 'again', part: 'drums' }, { op: 'extend', bars: 8 }, { op: 'repeat', section: hook }] });
  assert.equal(e.changed.length, 6); assert.equal(e.info.bpm, 128); assert.notEqual(e.info.key, a.info.key); assert.ok(e.info.seconds > a.info.seconds); assert.ok(!e.timeline.sections.find((s) => s.name === 'hook').parts.includes('lead')); assert.equal(e.timeline.sections.length, T.sections.length + 2); assert.deepEqual(a.song.sections, T.song.sections, 'the song that was edited is untouched');
  const lofi = S.calls.songEdit({ timeline: T, ops: [{ op: 'style', style: 'lofi' }] }); assert.equal(lofi.info.style, 'lofi'); assert.deepEqual(lofi.info.chords, a.info.chords); assert.deepEqual(lofi.song.melody, a.song.melody); assert.ok(lofi.info.bpm < 100);
  const quiet = editSong(M, T, [{ op: 'mute', part: 'drums' }, { op: 'remove', section: T.sections[0].id }]); assert.deepEqual(quiet.song.mute, ['drums']); assert.equal(quiet.song.sections.length, T.sections.length - 1); assert.deepEqual(songTimeline(quiet.song).muted, ['drums']);
  const words = S.calls.songEdit({ timeline: T, ops: [{ op: 'lyrics', text: LYRICS }, { op: 'voice', name: 'kathleen' }] }); assert.ok(words.lines.length >= 4 && words.info.voice === 'kathleen' && Object.keys(words.stems()).includes('vocals'));
  assert.throws(() => editSong(M, T, [{ op: 'mute', part: 'lead', section: 'p99' }]), /There is no section/); assert.throws(() => editSong(M, T, [{ op: 'tempo', bpm: 400 }]), /50 to 190/); assert.throws(() => editSong(M, T, [{ op: 'dance' }]), /not a change a song knows/); assert.throws(() => editSong(M, {}, []), /timeline of a song/);
});

test('a long song has a form: verses and hooks in turn, breaks between, a hook last', () => {
  const s = compose(M, dice('form'), { style: 'pop', seconds: 360 }), names = s.sections.map((x) => x.name), count = (n) => names.filter((x) => x === n).length; assert.ok(Math.abs(s.sections.reduce((a, x) => a + x.bars, 0) * (240 / s.bpm) - 360) < 12);
  assert.equal(names[0], 'intro'); assert.equal(names.at(-1), 'outro'); assert.equal(names.at(-2), 'hook'); assert.ok(count('verse') >= 4 && count('hook') >= 5 && count('break') >= 2, names.join(' ')); assert.ok(!names.some((n, i) => n === 'hook' && names[i + 1] === 'hook' && names[i + 2] === 'hook'), 'three hooks in a row');
  const short = compose(M, dice('form'), { style: 'pop', seconds: 60 }); assert.ok(short.sections.length <= 8);
});

test('the ear for tempo: a song is heard at the tempo it was made at, also where five beats sound like four', () => {
  const wrong = []; for (let i = 0; i < 39; i++) { const song = compose(M, dice('t' + i), { style: STYLES[i % STYLES.length], seconds: 30 }), k = analyzeAudio(play(song).wav).bpm / song.bpm; if (![1, 2, 0.5].some((q) => Math.abs(k - q) < 0.03)) wrong.push(`${song.style} made ${song.bpm}, heard x${k.toFixed(2)}`); } assert.deepEqual(wrong, []);
});
