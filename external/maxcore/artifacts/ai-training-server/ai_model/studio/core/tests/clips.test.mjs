// Checks for the one-shot modules: a clip from a sentence, from your picture, from a first and a last picture, a clip made longer, the
// guess of depth, and the sound of what is seen. node --test tests/clips.test.mjs
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'fs'; import os from 'os'; import path from 'path'; import { spawnSync, execFileSync } from 'child_process';
import { open } from '../src/studio.js'; import { moveOf, CLIP } from '../src/clip.js'; import { depthOf, agrees } from '../src/depth.js'; import { foley, soundOf, SOUNDS } from '../src/foley.js'; import { loudness } from '../src/analyze.js';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-clips-')), at = (n) => path.join(tmp, n);
process.env.STUDIO_CACHE ||= path.join(os.tmpdir(), 'studio-voices'); process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })(), S = open({ learned: false, camera: false });
const small = (file, t, w = 30, h = 54) => { const r = spawnSync('ffmpeg', ['-v', 'error', ...(t === undefined ? [] : ['-ss', String(t)]), '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h}:flags=area`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 26 }); assert.equal(r.status, 0, String(r.stderr)); return r.stdout; };
const apart = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
const probe = (file) => { const j = JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height,r_frame_rate:format=duration', '-of', 'json', file]).stdout.toString()), v = j.streams.find((s) => s.codec_type === 'video'); return { seconds: +j.format.duration, width: v.width, height: v.height, fps: eval(v.r_frame_rate), audio: j.streams.some((s) => s.codec_type === 'audio') }; };
const lufs = (file) => { const l = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128', '-f', 'null', '-']).stderr.toString(); return +((l.match(/I:\s+(-?[\d.]+) LUFS/g) || []).pop() || '').match(/-?[\d.]+/)?.[0]; };
const picture = async (name, ask) => { const f = at(name + '.png'); fs.writeFileSync(f, (await S.make({ type: 'image', look: 'art', width: 270, height: 480, ...ask })).file.data); return f; };

test('the camera in the words people use for it', () => {
  for (const [said, move] of [['the camera slowly pushes in', 'push'], ['zoom out to show the room', 'pull'], ['pan left across the desk', 'left'], ['tracking right', 'right'], ['the camera rises over the roofs', 'rise'], ['handheld, like a documentary', 'handheld'], ['orbit around the record', 'orbit'], ['a crane shot', 'crane'], ['dolly zoom on the microphone', 'dolly'], ['slow reveal', 'reveal'], ['static tripod shot', 'still'], ['a cup on a table', null]]) assert.equal(moveOf(said), move, said);
  assert.deepEqual(CLIP.seconds, [4, 6, 8]); assert.equal(CLIP.longest, 148);
});

test('how near: a guess of depth that puts the thing in front and the sky behind', () => {
  const W = 120, H = 200, rgb = new Uint8Array(W * H * 3), known = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const o = (y * W + x) * 3, sky = y < 80, box = x > 40 && x < 80 && y > 110 && y < 170, tex = ((x * 7 + y * 13) % 11) * 6; if (sky) { rgb[o] = 170; rgb[o + 1] = 200; rgb[o + 2] = 245; known[y * W + x] = 0.05; } else if (box) { rgb[o] = 200 - tex; rgb[o + 1] = 40 + tex; rgb[o + 2] = 30; known[y * W + x] = 0.9; } else { rgb[o] = 90 + (tex >> 1); rgb[o + 1] = 80; rgb[o + 2] = 70; known[y * W + x] = 0.2 + 0.5 * ((y - 80) / 120); } }
  const near = depthOf(rgb, W, H), mean = (x0, y0, x1, y1) => { let s = 0, n = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { s += near[y * W + x]; n++; } return s / n; };
  assert.equal(near.length, W * H); for (const v of near) assert.ok(v >= 0 && v <= 1);
  assert.ok(mean(45, 115, 75, 165) > mean(0, 0, W, 60) + 0.3, 'the thing is nearer than the sky'); assert.ok(mean(0, 180, W, H) > mean(0, 85, W, 100), 'what stands lower is nearer');
  assert.ok(agrees(near, known, W, H) > 0.6, 'the order of near and far agrees with what is known: ' + agrees(near, known, W, H).toFixed(2));
  for (let y = 1; y < H; y++) for (let x = 1; x < W; x += 3) assert.ok(Math.abs(near[y * W + x] - near[y * W + x - 1]) < 0.08, 'smooth, so the picture does not tear');
});

test('the sound of what is seen: every thing and place its own, the same every time', () => {
  const plan = (kind, weather) => ({ fps: 24, frames: 24 * 6, grid: Array.from({ length: 12 }, (_, i) => i * 0.5), shots: [{ a: 0, b: 24 * 6, what: 'x', hear: kind, weather, seed: 9 }] }), level = (f) => loudness([f.L, f.R], 44100).integrated, lv = {};
  for (const k of SOUNDS) { const f = foley(plan(k), 3, 1); lv[k] = level(f); assert.ok(lv[k] > -48 && lv[k] < -20, `${k} is there and is not loud: ${lv[k].toFixed(1)} LUFS`); let peak = 0; for (const v of f.L) peak = Math.max(peak, Math.abs(v)); assert.ok(peak < 0.7, k + ' does not clip'); }
  assert.ok(lv.sea > lv.room + 8 && lv.city > lv.room + 8, 'the sea and the city are louder than a room');
  const a = foley(plan('sea'), 3, 1), b = foley(plan('sea'), 3, 1), c = foley(plan('sea'), 4, 1); assert.deepEqual(a.L.slice(0, 5000), b.L.slice(0, 5000)); assert.notDeepEqual(a.L.slice(0, 5000), c.L.slice(0, 5000));
  assert.ok(level(foley(plan('room', 'rain'), 3, 1)) > lv.room + 8, 'rain is heard');
  assert.equal(soundOf('vinyl'), 'crackle'); assert.equal(soundOf('ocean'), 'sea'); assert.equal(soundOf('forest'), 'birds'); assert.equal(soundOf('clip'), null);
  // Two shots: each has its own sound, and the film is as long as its frames.
  const two = foley({ fps: 24, frames: 96, grid: [], shots: [{ a: 0, b: 48, what: 'ocean', seed: 1 }, { a: 48, b: 96, what: 'cassette', seed: 2 }] }, 5, 1), rms = (x, a, z) => { let s = 0; for (let i = a; i < z; i++) s += x[i] ** 2; return Math.sqrt(s / (z - a)); }; assert.equal(two.L.length, 4 * 44100); assert.ok(rms(two.L, 20000, 80000) > rms(two.L, 100000, 170000) * 2, 'the sea, then the quiet of a tape');
});

test('a clip from a sentence: one shot, nothing written on it, the sound of the place, the same every time', { skip: !hasFfmpeg }, async () => {
  const ask = { prompt: 'waves rolling onto a beach at sunset, the camera rises', seconds: 6, side: 240, seed: 'k1' }, a = await S.calls.clip({ ...ask, out: at('a.mp4') }), p = probe(at('a.mp4'));
  assert.equal(a.plan.clip.kind, 'text'); assert.equal(a.plan.clip.shows, 'ocean'); assert.equal(a.plan.clip.move, 'rise'); assert.equal(a.plan.cuts.length, 0); assert.equal(a.plan.captions.length, 0); assert.equal(a.plan.card, false);
  assert.ok(Math.abs(p.seconds - 6) < 0.1); assert.equal(p.width, 240); assert.equal(p.fps, 24); assert.ok(p.audio); const l = lufs(at('a.mp4')); assert.ok(l > -40 && l < -18, 'the sea is heard, and is not loud: ' + l);
  assert.ok(apart(small(at('a.mp4'), 0.5), small(at('a.mp4'), 5)) > 0.8, 'the camera moves');
  await S.calls.clip({ ...ask, out: at('a2.mp4') }); for (const t of [0.5, 3, 5]) assert.equal(apart(small(at('a.mp4'), t, 120, 216), small(at('a2.mp4'), t, 120, 216)), 0, 'the same request is the same clip');
  const wide = await S.calls.clip({ prompt: 'a city at night in the rain', shape: '16:9', seconds: 4, side: 180, sound: false, seed: 'k2', out: at('w.mp4') }), pw = probe(at('w.mp4')); assert.equal(pw.width, 320); assert.equal(pw.height, 180); assert.equal(pw.audio, false); assert.equal(wide.plan.clip.weather, 'rain'); assert.equal(wide.plan.timeline.video[0].weather, 'rain');
  await assert.rejects(() => S.calls.clip({ seconds: 4 }), /sentence, a picture/); await assert.rejects(() => S.calls.clip({ last_file: at('x.png') }), /first/);
});

test('a clip from your picture: it starts as your picture, the camera walks into it; and from a first to a last picture', { skip: !hasFfmpeg }, async () => {
  const one = await picture('one', { scene: 'mountains', time: 'dawn', seed: 'm1' }), two = await picture('two', { scene: 'mountains', time: 'night', seed: 'm2' }), mine = small(one), last = small(two);
  const a = await S.calls.clip({ image_file: one, seconds: 4, side: 240, seed: 'k3', out: at('i.mp4') }); assert.equal(a.plan.clip.kind, 'image'); assert.equal(a.plan.timeline.video[0].deep, true);
  const first = apart(mine, small(at('i.mp4'), 0)); assert.ok(first < 8, 'the first frame is your picture as it is: ' + first.toFixed(1)); assert.ok(apart(small(at('i.mp4'), 0.2), small(at('i.mp4'), 3.4)) > 1, 'and the camera goes into it');
  await S.calls.clip({ image_file: one, seconds: 4, side: 240, seed: 'k3', grade: true, out: at('g.mp4') }); assert.ok(apart(mine, small(at('g.mp4'), 0)) > first + 2, 'with grade: true the film grades it');
  const t = await S.calls.clip({ first_file: one, last_file: two, seconds: 6, side: 240, seed: 'k4', out: at('t.mp4') }), far = [0.05, 1.5, 3, 4.5, 5.5].map((x) => apart(mine, small(at('t.mp4'), x))), near = apart(last, small(at('t.mp4'), 5.5));
  assert.equal(t.plan.clip.kind, 'travel'); assert.equal(t.plan.timeline.video.length, 2); assert.ok(far[0] < 8 && near < 30, `it starts on the first (${far[0].toFixed(1)}) and ends on the last (${near.toFixed(1)})`); for (let i = 1; i < far.length; i++) assert.ok(far[i] >= far[i - 1] - 1, 'and goes from one to the other without turning back');
  assert.ok(far[4] > far[0] + 10);
});

test('a clip made longer: what was there stays, the camera goes on from where it stopped', { skip: !hasFfmpeg }, async () => {
  const a = await S.calls.clip({ prompt: 'a forest in the morning, the camera pushes in', seconds: 4, side: 240, seed: 'k5', out: at('e1.mp4') }), b = await S.calls.clip({ extend: a.plan.timeline, seconds: 4, out: at('e2.mp4') }), c = await S.calls.clip({ extend: b.plan.timeline, prompt: 'it starts to rain, the camera pulls back', out: at('e3.mp4') });
  assert.equal(b.plan.seconds, 8); assert.equal(c.plan.seconds, 15); assert.equal(c.plan.clip.longer, 2); assert.deepEqual(c.plan.timeline.video.map((v) => v.move), ['push', 'right', 'pull']); assert.equal(c.plan.timeline.video[2].weather, 'rain'); assert.ok(c.plan.timeline.video.slice(1).every((v) => v.carry));
  for (const t of [0.5, 2, 3.2]) { assert.ok(apart(small(at('e1.mp4'), t, 120, 216), small(at('e2.mp4'), t, 120, 216)) < 2.5, 'what was there is there'); assert.ok(apart(small(at('e2.mp4'), t, 120, 216), small(at('e3.mp4'), t, 120, 216)) < 2.5); }
  const step = (f, t) => apart(small(f, t - 1 / 24, 120, 216), small(f, t + 0.5 / 24, 120, 216)), usual = step(at('e2.mp4'), 3); assert.ok(step(at('e2.mp4'), 4) < usual * 3 + 1.5, `no jump where the new part begins: ${step(at('e2.mp4'), 4).toFixed(2)} against ${usual.toFixed(2)}`);
  assert.ok(Math.abs(probe(at('e3.mp4')).seconds - 15) < 0.1); let t = c.plan.timeline; t = { ...t, seconds: 140 }; await assert.rejects(() => S.calls.clip({ extend: t, seconds: 20 }), /148/); await assert.rejects(() => S.calls.clip({ extend: { version: 1, video: [], ask: {} } }), /timeline/);
});

test('a line said in the shot: the voice over the room, no words on the picture unless asked', { skip: !hasFfmpeg }, async () => {
  const a = await S.calls.clip({ prompt: 'a street at night', say: 'Tonight we go live at nine.', seconds: 5, side: 240, seed: 'k6', out: at('s.mp4') });
  assert.deepEqual(a.plan.said.map((w) => w.t).join(' '), 'Tonight we go live at nine.'); assert.equal(a.plan.captions.length, 0); assert.ok(a.plan.voiceOver > 10, 'the voice stands over the room: ' + a.plan.voiceOver); assert.ok(a.plan.said.every((w) => w.end <= 5));
  const b = await S.calls.clip({ prompt: 'a street at night', say: 'Tonight we go live at nine.', captions: true, seconds: 5, side: 240, seed: 'k6', out: at('s2.mp4') }); assert.ok(b.plan.captions.length > 0);
});
