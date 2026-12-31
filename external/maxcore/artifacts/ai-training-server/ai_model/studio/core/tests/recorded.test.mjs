// Checks for the recorded band: the instruments that are recordings (where they come from, that they are in tune and even, that a held
// note goes round without a click), the kit that takes turns, who plays a song, sounds of your own in the band, and the five styles
// that came with them.
// node --test tests/recorded.test.mjs
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'fs'; import os from 'os'; import path from 'path'; import { fileURLToPath } from 'url'; import { execFileSync } from 'child_process';
process.env.STUDIO_CACHE ||= path.join(os.tmpdir(), 'studio-voices');
import { open } from '../src/studio.js'; import { compose, ALL_STYLES, STYLES, INSTRUMENTS } from '../src/music.js'; import { render, wav, noteOf, hz, gridOf, STEMS, RECORDED, DRUMMER, OWN_NAMES, kitOf, recordedIn, ownIn } from '../src/sound.js'; import { sampled, struck, takesOf, recorded, RECORDINGS, bandCredits, ownSound, pitchOf } from '../src/band.js'; import { loudness } from '../src/analyze.js'; import { understand } from '../src/understand.js'; import { instrumentsOfWords } from '../src/styles.js'; import { dice } from '../src/rand.js'; import { load } from '../src/model.js';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), M = load(path.join(ROOT, 'model/model.json')), S = open({ learned: false, camera: false }), R = 44100, TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'recorded-')); process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
// A sound as a file on disk, with a little silence before it, as an upload is.
const saved = (x, name, lead = 0.2) => { const n = x.length + Math.round(lead * R), L = new Float32Array(n); L.set(x, n - x.length); const file = path.join(TMP, name); fs.writeFileSync(file, wav({ L, R: L })); return file; };
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const rms = (x, a = 0, b = x.length / R) => { let s = 0; const i0 = Math.round(a * R), i1 = Math.min(x.length, Math.round(b * R)); for (let i = i0; i < i1; i++) s += x[i] * x[i]; return Math.sqrt(s / Math.max(1, i1 - i0)); }, dB = (v) => 20 * Math.log10(v + 1e-12);
// The pitch of a note near where it should be: the lag at which it is most like itself, looked at again over 2, 4, 8 ... periods.
const pitch = (x, near, from = 0.3) => { const a0 = Math.round(from * R), W = Math.min(16384, x.length - a0 - 1), corr = (lag) => { let s = 0, e = 0, g = 0; for (let i = 0; i < W - lag; i++) { const a = x[a0 + i], b = x[a0 + i + lag]; s += a * b; e += a * a; g += b * b; } return s / (Math.sqrt(e * g) + 1e-12); }, best = (lo, hi) => { let b = -2, bl = 0; for (let lag = Math.max(3, Math.floor(lo)); lag <= Math.ceil(hi); lag++) { const c = corr(lag); if (c > b) { b = c; bl = lag; } } return [bl, b]; }, fine = (lag) => { const a = corr(lag - 1), b = corr(lag), c = corr(lag + 1), d = a - 2 * b + c; return d < 0 ? lag + (0.5 * (a - c)) / d : lag; }; const [at, sure] = best(R / (near * 1.06), R / (near / 1.06)); let P = fine(at); for (let K = 2; K * P < Math.min(W / 3, 3000); K *= 2) { const [bl, b] = best(K * P - P / 3, K * P + P / 3); if (b < 0.6 * sure) break; P = fine(bl) / K; } return R / P; };
// Where each is played: the keys of a piano it is asked for in songs.
const RANGE = { uprightpiano: [28, 100], doublebass: [28, 60], harp: [36, 88], cleanguitar: [40, 76], violins: [55, 88], cellos: [36, 76], trumpet: [54, 84], concertflute: [60, 96] };

test('the recordings: nine instruments from sets their makers gave to everybody, each named with where it came from, each file small', () => {
  const idx = JSON.parse(fs.readFileSync(path.join(ROOT, 'band/index.json'), 'utf8')), credits = fs.readFileSync(path.join(ROOT, 'band/CREDITS.md'), 'utf8');
  assert.deepEqual(RECORDINGS().sort(), ['cellos', 'cleanguitar', 'concertflute', 'doublebass', 'harp', 'kit', 'trumpet', 'uprightpiano', 'violins']);
  for (const [name, it] of Object.entries(idx.instruments)) { assert.equal(it.licence, 'CC0 1.0', name); assert.match(it.from, /^https:\/\/github\.com\//); assert.match(it.commit, /^[0-9a-f]{40}$/, `${name}: the commit it was taken from`); assert.ok(it.credit.length > 10 && credits.includes(it.credit), `${name} is credited`); assert.ok(it.sources.length === (it.notes ? it.notes.length : Object.values(it.hits).flat().length), `${name}: every note names its file`);
    const size = fs.statSync(path.join(ROOT, 'band', it.file)).size; assert.ok(size > 50e3 && size < 2e6, `${name}: ${size} bytes`); if (it.notes) for (let i = 1; i < it.notes.length; i++) assert.ok(it.notes[i].f > it.notes[i - 1].f * 1.1, `${name}: notes in order`); }
  assert.deepEqual(Object.keys(bandCredits()).sort(), RECORDINGS().sort()); assert.equal(idx.rate, 44100);
  // every recorded voice of the band stands on a synthesized one, and is a voice a request can name
  for (const [name, [synth]] of Object.entries(RECORDED)) { assert.ok(INSTRUMENTS.includes(name) && INSTRUMENTS.includes(synth), name); assert.ok(!RECORDED[synth], `${name} stands on a synthesized voice`); }
});

test('a recorded note is in tune, from the bottom of what it plays to the top, and one note is about as loud as the next', { skip: !hasFfmpeg }, () => {
  for (const [name, [lo, hi]] of Object.entries(RANGE)) { assert.ok(recorded(name), `${name} is there`); const off = [], lev = [], held = ['violins', 'cellos', 'trumpet', 'concertflute'].includes(name); let peak = 0;
    for (let m = lo; m <= hi; m += 3) { const x = sampled(name, hz(m), 1.2, 1), c = 1200 * Math.log2(pitch(x, hz(m)) / hz(m)); off.push(Math.abs(c)); lev.push(held ? dB(rms(x, 0.4, 1.1)) : dB(rms(x, 0, 0.2))); /* a held note by its held part, a struck one by how it begins: what each was set by */ for (const v of x) peak = Math.max(peak, Math.abs(v)); assert.equal(x.length - sampled(name, hz(m), 0.1, 1).length, Math.round(1.1 * R), 'as long as it is held, and its dying away'); }
    off.sort((a, b) => a - b); assert.ok(off[off.length >> 1] < 3 && off[off.length - 1] < 15, `${name}: ${off[off.length >> 1].toFixed(1)} cents in the middle, ${off[off.length - 1].toFixed(1)} at worst`); assert.ok(peak <= 1 && peak > 0.15, `${name}: peak ${peak.toFixed(2)}`); assert.ok(Math.max(...lev) - Math.min(...lev) < 2.5, `${name}: ${(Math.max(...lev) - Math.min(...lev)).toFixed(1)} dB between its loudest and softest note`); }
  // the same note twice is the same note; a note that is not there is not made up
  const a = sampled('harp', 440, 0.5, 1), b = sampled('harp', 440, 0.5, 1); assert.ok(a.every((v, i) => v === b[i])); assert.equal(sampled('theremin', 440, 0.5, 1), null); assert.equal(sampled('kit', 440, 0.5, 1), null);
});

test('a held note goes round for as long as it is held: no step in its level, no click, and it stops when it is let go', { skip: !hasFfmpeg }, () => {
  for (const [name, key] of [['violins', 69], ['cellos', 50], ['trumpet', 67], ['concertflute', 79]]) { const x = sampled(name, hz(key), 6, 1), lev = []; for (let t = 1; t < 5.9; t += 0.1) lev.push(dB(rms(x, t, t + 0.1))); const mid = [...lev].sort((a, b) => a - b)[lev.length >> 1];
    assert.ok(lev.every((v) => Math.abs(v - mid) < 4.5), `${name}: level ${Math.min(...lev).toFixed(1)} to ${Math.max(...lev).toFixed(1)} dB round ${mid.toFixed(1)}`);
    let usual = 0, later = 0; for (let i = Math.round(0.4 * R); i < R; i++) usual = Math.max(usual, Math.abs(x[i] - x[i - 1])); for (let i = R; i < 6 * R; i++) later = Math.max(later, Math.abs(x[i] - x[i - 1])); assert.ok(later < usual * 1.8 + 0.01, `${name}: no click where it goes round (${later.toFixed(3)} against ${usual.toFixed(3)})`);
    assert.ok(Math.abs(1200 * Math.log2(pitch(x, hz(key), 4) / hz(key))) < 12, `${name}: still in tune after four seconds`); assert.ok(rms(x, 6.3, x.length / R) < rms(x, 5, 6) * 0.05 + 1e-4, `${name}: let go`); }
  // a struck or plucked note is not held: it dies away as it was recorded
  const p = sampled('uprightpiano', hz(60), 8, 1); assert.ok(rms(p, 6, 8) < rms(p, 0, 1) * 0.05);
});

test('the kit: nine drums, more than one take of those that are hit again and again, and they take turns', { skip: !hasFfmpeg }, () => {
  for (const [name, n] of [['kick', 2], ['snare', 2], ['hat', 3], ['ride', 2], ['open', 1], ['rim', 1], ['tomlo', 1], ['tomhi', 1], ['crash', 1]]) { assert.equal(takesOf(name), n, name); const a = struck(name, 1, 0); assert.ok(a.length > 0.1 * R && a.length < 3 * R); let p = 0; for (const v of a) p = Math.max(p, Math.abs(v)); assert.ok(p > 0.5 && p <= 1, `${name}: peak ${p.toFixed(2)}`); assert.ok(struck(name, 1, n).every((v, i) => v === a[i]), 'after the last take comes the first'); if (n > 1) { const b = struck(name, 1, 1); assert.ok(a.length !== b.length || a.some((v, i) => v !== b[i]), `${name}: two takes are two recordings`); } }
  assert.equal(struck('gong', 1), null);
  // in a song two hats in a row are not the same recording, and a hat alone gets the takes it has in the whole song
  const song = compose(M, dice('kit'), { style: 'rock', seconds: 10 }); assert.equal(kitOf(song).kit, 'acoustic'); const g = render(song).gain, hats = render(song, { stems: ['hats'], gain: g, dry: true }), rest = render(song, { stems: STEMS.filter((s) => s !== 'hats'), gain: g, dry: true }), whole = render(song, { gain: g, dry: true }); let worst = 0; for (let i = 0; i < whole.L.length; i++) worst = Math.max(worst, Math.abs(whole.L[i] - hats.L[i] - rest.L[i])); assert.ok(worst < 1e-5, `the hats and the rest are the song (${worst})`);
});

test('a song written now is played by the recorded band where it has the instrument; band: synth and a song from before are the synthesizer', { skip: !hasFfmpeg }, () => {
  const a = S.calls.song({ style: 'jazz', seconds: 14, seed: 'who' }); assert.equal(a.info.band, 'recorded'); assert.deepEqual([...a.info.recorded].sort(), ['doublebass', 'kit', 'trumpet', 'uprightpiano']); assert.equal(a.song.band, 'recorded');
  const b = S.calls.song({ style: 'jazz', seconds: 14, seed: 'who', band: 'synth' }); assert.equal(b.info.band, 'synth'); assert.deepEqual(b.info.recorded, []);
  // the same notes: only who plays them differs
  assert.deepEqual(a.song.chords, b.song.chords); assert.deepEqual(a.song.melody, b.song.melody); assert.equal(a.song.bpm, b.song.bpm); let far = 0; for (let i = 0; i < a.stereo.L.length; i += 7) far += Math.abs(a.stereo.L[i] - b.stereo.L[i]); assert.ok(far / (a.stereo.L.length / 7) > 0.01, 'and they do not sound alike');
  // a song kept from before the recordings says nothing about a band: it is played as it was, to the sample
  const { band, ...old } = a.song, was = render(old), syn = render(b.song); assert.equal(band, 'recorded'); assert.ok(was.L.every((v, i) => v === syn.L[i]), 'a song from before is the synthesizer'); assert.deepEqual(recordedIn(old), []);
  // a style no drummer plays keeps its drum machine; a style with no instrument of the band has no recording in it
  const t = S.calls.song({ style: 'trap', seconds: 10, seed: 'who' }); assert.deepEqual(t.info.recorded, []); assert.equal(kitOf(t.song).kit, undefined); assert.ok(DRUMMER.includes('jazz') && !DRUMMER.includes('trap') && !DRUMMER.includes('house'));
  assert.throws(() => S.calls.song({ style: 'jazz', seconds: 10, band: 'orchestra' }), /band is one of/);
  // as loud as the synthesizer was: the same song by both, before the master, is within 3 dB
  for (const style of ['jazz', 'country', 'orchestral', 'waltz']) { const x = S.calls.song({ style, seconds: 16, seed: 'loud' }), g = render({ ...x.song, band: 'synth' }).gain, r = render(x.song, { gain: g, dry: true }), s = render({ ...x.song, band: 'synth' }, { gain: g, dry: true }), d = loudness([r.L, r.R], R).integrated - loudness([s.L, s.R], R).integrated; assert.ok(Math.abs(d) < 3, `${style}: ${d.toFixed(1)} dB from the synthesizer`); }
});

test('the stems of a song by the recorded band add up to it, and a recorded instrument can be asked for by name', { skip: !hasFfmpeg }, () => {
  for (const style of ['jazz', 'orchestral', 'christmas']) { const d = S.calls.song({ style, seconds: 12, seed: 5 }), g = render(d.song).gain, whole = render(d.song, { dry: true, gain: g }), sum = new Float32Array(whole.L.length); for (const st of STEMS) { const r = render(d.song, { stems: [st], gain: g, dry: true }); for (let i = 0; i < sum.length; i++) sum[i] += r.L[i]; } let worst = 0; for (let i = 0; i < sum.length; i++) worst = Math.max(worst, Math.abs(sum[i] - whole.L[i])); assert.ok(worst < 1e-5, `${style}: stems add up to the song (${worst})`); assert.ok(d.info.recorded.length >= 2, style); }
  const h = S.calls.song({ style: 'pop', seconds: 10, seed: 2, instruments: { keys: 'harp', lead: 'violins' } }); assert.ok(h.info.recorded.includes('harp') && h.info.recorded.includes('violins')); assert.deepEqual(instrumentsOfWords('a ballad with harp and cello', INSTRUMENTS), { keys: 'harp', pad: 'cellos' }); assert.equal(instrumentsOfWords('a tune on a clean electric guitar', INSTRUMENTS).keys, 'cleanguitar');
  // the overdriven guitar is the recorded one driven hard: flatter on top than the clean one
  const crest = (x) => { let p = 0; for (const v of x) p = Math.max(p, Math.abs(v)); return p / rms(x, 0.05, 0.5); }; assert.ok(crest(noteOf('overdriven', 110, 0.6)) < crest(noteOf('cleanguitar', 110, 0.6)) * 0.8);
  // the strings are cellos below the violins' lowest string and violins from there
  const low = noteOf('cellos', hz(48), 0.5), high = noteOf('violins', hz(67), 0.5); assert.ok(noteOf('sections', hz(48), 0.5).every((v, i) => v === low[i])); assert.ok(noteOf('sections', hz(67), 0.5).every((v, i) => v === high[i]));
});

test('without the recordings the synthesizer plays, and says so', { skip: !hasFfmpeg }, () => {
  const a = S.calls.song({ style: 'blues', seconds: 10, seed: 'off' }); assert.ok(a.info.recorded.length >= 3);
  process.env.STUDIO_BAND = 'off'; try { const b = S.calls.song({ style: 'blues', seconds: 10, seed: 'off' }), c = S.calls.song({ style: 'blues', seconds: 10, seed: 'off', band: 'synth' }); assert.deepEqual(b.info.recorded, []); assert.equal(b.info.band, 'recorded'); assert.ok(b.stereo.L.every((v, i) => v === c.stereo.L[i]), 'the same as the synthesizer asked for by name'); assert.equal(sampled('harp', 440, 0.5), null); assert.ok(noteOf('harp', 440, 0.5).length > 0, 'a harp asked for is still played, by the voice that stands in for it'); } finally { delete process.env.STUDIO_BAND; }
  assert.ok(S.calls.song({ style: 'blues', seconds: 10, seed: 'off' }).stereo.L.every((v, i) => v === a.stereo.L[i]), 'and the recordings are back');
});

test('five more styles: children, christmas, j-pop, k-pop and world music; a longer name that holds a taught one is the longer one', () => {
  assert.equal(ALL_STYLES.length, 45); for (const style of ['children', 'christmas', 'jpop', 'kpop', 'worldmusic']) { assert.ok(ALL_STYLES.includes(style) && !STYLES.includes(style), style); const song = compose(M, dice('new' + style), { style, seconds: 12 }), r = render(song); assert.ok(r.seconds > 8 && rms(r.L) > 0.02, `${style} plays`); assert.ok(STYLES.includes(song.base)); assert.ok(song.drums.full[0].length > 3, `${style} has its own beat`); }
  for (const style of ['children', 'christmas', 'jpop']) { for (let k = 0; k < 4; k++) assert.equal(compose(M, dice(style + k), { style, seconds: 8, mood: 'dark' }).mode, 'major', `${style} is in major`); assert.equal(compose(M, dice(style), { style, seconds: 8, mode: 'minor' }).mode, 'minor', 'unless it is asked for in minor'); }
  const says = (p) => understand(p).style; assert.equal(says('a k-pop song'), 'kpop'); assert.equal(says('a j-pop opening'), 'jpop'); assert.equal(says('an anime theme'), 'jpop'); assert.equal(says('a christmas song'), 'christmas'); assert.equal(says('festive holiday music'), 'christmas'); assert.equal(says("a children's song about counting"), 'children'); assert.equal(says('world music with a harp'), 'worldmusic');
  assert.equal(says('an indie pop song'), 'indie'); assert.equal(says('a pop punk song'), 'punk'); assert.equal(says('a piano house track'), 'amapiano'); assert.equal(says('a pop song'), 'pop'); assert.equal(says('a trap song with piano'), 'trap'); assert.equal(says('a song about the whole world'), undefined); assert.equal(says('a summer holiday pop song'), 'pop');
  // who plays them: a drummer and recorded instruments where the style has them, a drum machine for k-pop
  assert.deepEqual([...recordedIn(compose(M, dice('c'), { style: 'children', seconds: 8 }))].sort(), hasFfmpeg ? ['concertflute', 'doublebass', 'kit', 'uprightpiano'] : []); assert.deepEqual(recordedIn(compose(M, dice('k'), { style: 'kpop', seconds: 8 })), []); if (hasFfmpeg) assert.ok(recordedIn(compose(M, dice('w'), { style: 'worldmusic', seconds: 8 })).includes('harp'));
});

test('a sound of your own: one hit plays a drum, one note plays a part, each about as loud as what it takes the place of', { skip: !hasFfmpeg }, () => {
  const kick = new Float32Array(Math.round(0.4 * R)); let ph = 0; for (let i = 0; i < kick.length; i++) { const t = i / R; ph += (2 * Math.PI * (45 + 120 * Math.exp(-t * 30))) / R; kick[i] = Math.sin(ph) * Math.exp(-t * 9) * 0.7; }
  const kf = saved(kick, 'kick.wav'), bf = saved(noteOf('pluckbass', hz(45), 1.2, 0.5), 'bass.wav'), pf = saved(sampled('violins', hz(69), 3, 0.5), 'pad.wav');
  // a note is heard for what it is; one that holds its level goes round, one that dies away does not
  const b = ownSound(bf, { pitched: true }), p = ownSound(pf, { pitched: true }); assert.ok(Math.abs(1200 * Math.log2(b.f / hz(45))) < 10 && !b.held, `the bass note is heard as ${b.f.toFixed(1)} Hz`); assert.ok(Math.abs(1200 * Math.log2(p.f / 440)) < 10 && p.held && p.note.loop, `the held note as ${p.f.toFixed(1)} Hz`); assert.equal(ownSound(bf, { pitched: true }), b, 'read once');
  const ask = { style: 'trap', seconds: 16, seed: 'own' }, a = S.calls.song({ ...ask, own: { kick: kf, bass: bf, pad: { file: pf } } }), plain = S.calls.song(ask); assert.deepEqual([...a.info.own].sort(), ['bass', 'kick', 'pad']); assert.equal(a.song.own.kick.file, kf); assert.equal(plain.info.own, undefined); assert.deepEqual(a.song.melody, plain.song.melody);
  const g = render(plain.song).gain, alone = (song, st) => render(song, { stems: [st], gain: g, dry: true }), lufs = (r) => loudness([r.L, r.R], R).integrated;
  // the kick of the song is the kick that was given: at the first one, the stem is that recording
  const ks = alone(a.song, 'kick'), k0 = Math.round(ks.kicks[0] * R), mine = ownSound(kf).x, n = Math.min(mine.length, Math.round(0.2 * R)); let q = 0, e = 0, f = 0; for (let i = 0; i < n; i++) { q += ks.L[k0 + i] * mine[i]; e += ks.L[k0 + i] ** 2; f += mine[i] ** 2; } assert.ok(q / Math.sqrt(e * f) > 0.98, `the kick stem is your kick (${(q / Math.sqrt(e * f)).toFixed(3)})`);
  // the bass plays the notes of the song with your note: in tune
  const G = gridOf(a.song), bs = alone(a.song, 'bass'); let at = 0, checked = 0; for (const sec of a.song.sections) { if (sec.bass && !checked) { const chord = sec.chords ? sec.chords[0] : a.song.chords[(sec.shift || 0) % a.song.chords.length], ev = ((sec.ownBass || a.song.bass)[0] || []).find((x) => x[2] >= 2); if (ev) { const want = hz(a.song.key + chord.root + 36 + ev[1]), t = G.T(at, ev[0]), x = bs.L.subarray(Math.round(t * R), Math.round((t + 0.5) * R)), got = pitch(x, want, 0.05); assert.ok(Math.abs(1200 * Math.log2(got / want)) < 25, `a bass note of ${want.toFixed(1)} Hz is played at ${got.toFixed(1)}`); checked++; } } at += sec.bars; } assert.equal(checked, 1);
  for (const st of ['kick', 'bass', 'pad']) { const d = lufs(alone(a.song, st)) - lufs(alone(plain.song, st)); assert.ok(Math.abs(d) < 3, `${st}: ${d.toFixed(1)} dB from the band's own`); }
  const whole = render(a.song, { dry: true, gain: g }), sum = new Float32Array(whole.L.length); for (const st of STEMS) { const r = alone(a.song, st); for (let i = 0; i < sum.length; i++) sum[i] += r.L[i]; } let worst = 0; for (let i = 0; i < sum.length; i++) worst = Math.max(worst, Math.abs(sum[i] - whole.L[i])); assert.ok(worst < 1e-5, `stems add up (${worst})`);
  assert.ok(S.calls.song({ ...ask, own: { kick: kf, bass: bf, pad: { file: pf } } }).stereo.L.every((v, i) => v === a.stereo.L[i]), 'the same request is the same song'); assert.deepEqual(S.options().audio.own, OWN_NAMES);
  // a sound of yours in a style the recorded band plays: your bass in the place of the double bass, the rest still recordings
  const j = S.calls.song({ style: 'jazz', seconds: 10, seed: 'own', own: { bass: bf } }); assert.deepEqual(j.info.own, ['bass']); assert.ok(!j.info.recorded.includes('doublebass') && j.info.recorded.includes('uprightpiano'));
});

test('a sound of your own: the note can be said, what cannot be played is said, and a file that is gone is left to the band', { skip: !hasFfmpeg }, () => {
  const bf = saved(noteOf('pluckbass', hz(45), 1.2, 0.5), 'bass2.wav'); let seed = 5; const hiss = Float32Array.from({ length: R }, () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed / 4294967296 - 0.5) * 0.5; }), nf = saved(hiss, 'hiss.wav'), zf = saved(new Float32Array(R), 'silent.wav'), ask = { style: 'pop', seconds: 8, seed: 'said' };
  const said = S.calls.song({ ...ask, own: { bass: { file: bf, note: 'A2' } } }); assert.ok(Math.abs(said.song.own.bass.hz - 110) < 0.01); assert.equal(S.calls.song({ ...ask, own: { bass: { file: bf, hz: 110 } } }).song.own.bass.hz, 110);
  // a hiss has no note: refused as a bass, played as a hat, and played as a bass when the note is said
  assert.equal(pitchOf(hiss, R), null); assert.throws(() => S.calls.song({ ...ask, own: { bass: nf } }), /No one note can be heard in your bass sound/); assert.deepEqual(S.calls.song({ ...ask, own: { hat: nf } }).info.own, ['hat']); assert.deepEqual(S.calls.song({ ...ask, own: { bass: { file: nf, note: 'C2' } } }).info.own, ['bass']);
  assert.throws(() => S.calls.song({ ...ask, own: { tuba: bf } }), /A sound of your own plays one of: kick, snare/); assert.throws(() => S.calls.song({ ...ask, own: { kick: path.join(TMP, 'nothing.wav') } }), /Your kick sound was not found: nothing\.wav/); assert.throws(() => S.calls.song({ ...ask, own: { kick: zf } }), /silent/); assert.throws(() => S.calls.song({ ...ask, own: { bass: { file: bf, note: 'H9' } } }), /A note is said as/); assert.throws(() => S.calls.song({ ...ask, own: { kick: path.join(ROOT, 'package.json') } }), /could not be read as sound/);
  // a song kept with a sound of yours, played again after the file is gone: the band's own drum, and no error
  const gone = saved(noteOf('pluckbass', hz(40), 0.3, 0.6), 'gone.wav'), kept = S.calls.song({ ...ask, own: { kick: gone } }), plain = S.calls.song(ask); assert.deepEqual(ownIn(kept.song), ['kick']); fs.rmSync(gone); assert.deepEqual(ownIn(kept.song), []); const without = render(plain.song).L; assert.ok(render(kept.song).L.every((v, i) => v === without[i]), 'as the song without it');
});
