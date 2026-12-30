// VIDEO. The model writes a storyboard (shots, camera, how each moves with the beat, how it cuts) and a song.
// Each shot is painted once in layers; every frame moves the layers with the camera, so near things move more.
import { spawn } from 'child_process';
import fs from 'fs'; import os from 'os'; import path from 'path';
import { write } from './model.js';
import { design, paint, weather, title, SCENES } from './picture.js';
import { flatten, toBytes, mix, layer } from './paint.js';
import { compose, play } from './music.js';
import { dice } from './rand.js';
const CAMS = ['push', 'pull', 'left', 'right', 'rise', 'still'], BEATS = ['pulse', 'flash', 'shake', 'soft'], CUTS = ['cut', 'fade', 'wipe'];
const allowShot = (t, out) => { const i = out.length % 5; return [(x) => x === 'shot', (x) => ['wide', 'close', 'other'].includes(x), (x) => CAMS.includes(x), (x) => BEATS.includes(x), (x) => CUTS.includes(x)][i](t); };
export const NEAR = { city: 'street', street: 'city', mountains: 'field', field: 'mountains', ocean: 'clouds', clouds: 'ocean', desert: 'road', road: 'desert', forest: 'field', space: 'clouds', waves: 'flow', flow: 'waves', shapes: 'rays', rays: 'shapes', portrait: 'city', object: 'shapes' };
export function storyboard(M, r, mood, n) { const t = write(M, ['<s>', 'film', '*' + mood, 'n' + Math.max(2, Math.min(6, n))], r, { allow: allowShot, heat: 0.8, max: n * 5, stop: (o) => o.length >= n * 5 }), shots = []; for (let i = 0; i + 4 < t.length; i += 5) shots.push({ frame: t[i + 1], cam: t[i + 2], beat: t[i + 3], cut: t[i + 4] }); while (shots.length < n) shots.push({ frame: 'wide', cam: 'push', beat: 'pulse', cut: 'cut' }); return shots.slice(0, n); }
const ease = (x) => x * x * (3 - 2 * x);
export function camera(shot, t) { const u = ease(Math.min(1, Math.max(0, t))), m = { push: { zoom: 1.02 + 0.16 * u }, pull: { zoom: 1.18 - 0.16 * u }, left: { zoom: 1.12, x: 0.035 - 0.07 * u }, right: { zoom: 1.12, x: -0.035 + 0.07 * u }, rise: { zoom: 1.12, y: 0.04 - 0.07 * u }, still: { zoom: 1.06 + 0.02 * u } }[shot.cam] || { zoom: 1.05 }; return { ...m, depth: [0.15, 0.4, 0.7, 1, 1.15] }; }
export async function video(M, seed, ask = {}, opt = {}) {
  // Bigger than 720p is painted at 720p scale and enlarged at the end (full: true paints every pixel, at about twice the time).
  const OW = (ask.width || 1280) & ~1, OH = (ask.height || 720) & ~1, shrink = opt.full ? 1 : Math.min(1, Math.sqrt((1280 * 720) / (OW * OH))), r = dice('video' + seed), W = Math.round((OW * shrink) / 2) * 2, H = Math.round((OH * shrink) / 2) * 2, fps = Math.max(12, Math.min(60, ask.fps || 30)), seconds = Math.max(4, Math.min(opt.maxSeconds || 120, ask.seconds || 15));
  const mood = ask.mood || r.any(['dark', 'calm', 'happy', 'energetic', 'dreamy', 'romantic', 'epic', 'sad']);
  // With a song of your own (opt.audio) the pictures follow its beats; otherwise the model writes one.
  const own = opt.audio, song = own ? null : compose(M, r, { ...ask, mood, seconds }), audio = own ? { wav: own.wav, seconds: Math.min(own.seconds, seconds), kicks: own.kicks, bar: own.bar } : play(song), bar = audio.bar, len = Math.min(audio.seconds, seconds);
  const barsPer = bar > 2.6 ? 1 : bar > 1.7 ? 2 : 4, n = Math.max(2, Math.min(6, Math.round(len / (bar * barsPer * 2)))), shots = storyboard(M, r, mood, n);
  const base = design(M, r, { ...ask, mood }), per = len / n, PW = Math.round(W * 1.25), PH = Math.round(H * 1.25);
  // Paint each shot: wide is the scene, close is the same scene nearer and darker around, other is a neighboring scene in the same colors.
  const painted = shots.map((s, i) => { const d = i === 0 || s.frame === 'wide' ? base : { ...design(M, r, { ...ask, mood, time: base.time, scene: s.frame === 'other' ? NEAR[base.scene] || r.any(SCENES) : base.scene, object: s.frame === 'close' ? base.object : undefined, title: undefined }), pal: base.pal }; const p = paint(d, PW, PH, 1000 + i * 17 + (seed | 0)); return { ...s, p, close: s.frame === 'close' }; });
  let cap = null; if (ask.title) { cap = layer(W, H); title(cap, ask.title, W, H, base.titleAt, mix(painted[0].p.lite, [1, 1, 1], 0.6)); }
  // Lines of a script on the picture: painted once each, shown for their time.
  const lineArt = (opt.captions || []).map((c) => { const l = layer(W, H); title(l, c.text, W, H, H > W ? 0.72 : 0.8, [1, 1, 1]); return { ...c, d: l.d }; }), lay = (img, d, show) => { for (let p = 0, o = 0; p < W * H; p++, o += 3) { const a = d[p * 4 + 3] * show; if (a > 0.001) { const k = 1 - a; img[o] = img[o] * k + d[p * 4] * show; img[o + 1] = img[o + 1] * k + d[p * 4 + 1] * show; img[o + 2] = img[o + 2] * k + d[p * 4 + 2] * show; } } };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-')), wavFile = path.join(tmp, 'a.wav'), out = opt.out || path.join(tmp, 'v.mp4'); fs.writeFileSync(wavFile, audio.wav); if (opt.wavOut && !own) opt.wavOut(audio.wav);
  const ff = spawn(opt.ffmpeg || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${W}x${H}`, '-r', String(fps), '-i', '-', ...(opt.silent ? [] : ['-i', wavFile]), '-t', String(len), ...(W !== OW || H !== OH ? ['-vf', `scale=${OW}:${OH}:flags=lanczos`] : []), '-c:v', 'libx264', '-preset', opt.preset || 'veryfast', '-crf', String(opt.crf || 20), '-pix_fmt', 'yuv420p', ...(opt.silent ? ['-an'] : ['-c:a', 'aac', '-b:a', '192k', '-af', `afade=t=out:st=${Math.max(0, len - 1.5)}:d=1.5`]), '-movflags', '+faststart', out]);
  let err = ''; ff.stderr.on('data', (d) => (err += d)); const done = new Promise((ok, no) => { ff.on('error', (e) => no(new Error('ffmpeg is needed to pack the video file: ' + e.message))); ff.on('close', (c) => (c === 0 ? ok() : no(new Error('ffmpeg: ' + err.trim())))); });
  const kicks = audio.kicks, frames = Math.ceil(len * fps), beatAt = (t) => { let k = 0; for (const x of kicks) { if (x > t) break; k = t - x; } return k; };
  const frameOf = (i, t) => { const s = painted[i], u = (t - i * per) / per, cam = camera(s, u); if (s.close) cam.zoom *= 1.35; const since = beatAt(t), hit = Math.exp(-since * 9);
    if (s.beat === 'shake') { const q = dice('sh' + Math.floor(t * fps)); cam.x = (cam.x || 0) + (q() - 0.5) * 0.012 * hit; cam.y = (cam.y || 0) + (q() - 0.5) * 0.012 * hit; } if (s.beat === 'pulse') cam.zoom *= 1 + 0.012 * hit;
    const img = weather(flatten(s.p.layers, W, H, cam), W, H, s.p.moving, t, s.p.lite, s.p.seed), gain = s.beat === 'flash' ? 1 + 0.35 * Math.exp(-((t % bar) * 6)) : s.beat === 'soft' ? 1 + 0.04 * Math.sin(t * 1.3) : s.beat === 'pulse' ? 1 + 0.08 * hit : 1;
    return { img, gain }; };
  try { for (let f = 0; f < frames; f++) {
    const t = f / fps, i = Math.min(n - 1, Math.floor(t / per)), into = t - i * per, cur = frameOf(i, t); let img = cur.img; const trans = 0.45;
    if (i > 0 && into < trans && painted[i].cut !== 'cut') { const prev = frameOf(i - 1, t), k = ease(into / trans); if (painted[i].cut === 'fade') for (let j = 0; j < img.length; j++) img[j] = prev.img[j] * (1 - k) + img[j] * k; else { const edge = Math.round(W * k); for (let y = 0; y < H; y++) for (let x = edge; x < W; x++) { const o = (y * W + x) * 3; img[o] = prev.img[o]; img[o + 1] = prev.img[o + 1]; img[o + 2] = prev.img[o + 2]; } } }
    if (cap) { const show = Math.max(0, Math.min(1, (t - 0.4) / 0.6, (Math.min(4.5, per) - t) / 0.6), Math.min(1, (t - (len - Math.min(4, per))) / 0.6)); if (show > 0) lay(img, cap.d, show); }
    for (const c of lineArt) { const show = Math.min(1, (t - c.start) / 0.25, (c.end - t) / 0.25); if (show > 0) lay(img, c.d, show); }
    const fade = Math.min(1, t / 0.6, (len - t) / 1.2), buf = toBytes(img, W, H, { gain: cur.gain * Math.max(0, fade), vignette: 0.3 });
    if (!ff.stdin.write(buf)) await new Promise((ok) => ff.stdin.once('drain', ok)); if (opt.progress && f % fps === 0) opt.progress(f / frames);
  } } catch (e) { ff.kill('SIGKILL'); fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
  ff.stdin.end(); await done; const file = fs.readFileSync(out); if (!opt.out) fs.rmSync(tmp, { recursive: true, force: true }); else fs.rmSync(wavFile, { force: true });
  return { mp4: file, seconds: len, width: OW, height: OH, fps, shots: shots.map((s) => `${s.frame} ${s.cam} ${s.beat} ${s.cut}`), song: own ? { own: true, bpm: own.bpm, key: own.key } : { style: song.style, bpm: song.bpm, key: song.keyName, chords: song.chords.map((c) => c.name) }, scene: base.scene, mood, colors: painted[0].p.colors };
}
