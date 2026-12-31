// THE MARK. A film or a clip made here says, without showing it, that a machine made it. Three things carry that: a faint pattern in the
// picture (squares a little lighter or darker, too little to see, the same in every frame), a faint pattern in the sound (bands of it a
// little louder or softer, changing a few times a second), and plain words in the file's own details. The patterns come from a key; with
// the key a film can be asked afterwards whether it carries them, also after it was encoded again or made smaller. Nothing here is a
// lock: whoever has the key and this file can also take the mark off, and a copy that was cropped or filmed off a screen may lose it.
import fs from 'fs'; import crypto from 'crypto'; import { spawnSync } from 'child_process'; import { fft, decode } from './analyze.js'; import { wav as toWav } from './sound.js';
export const MARK = { version: 1, words: 'Made by a machine: MaxCore Studio (first-party model). Carries an invisible mark in picture and sound.', sure: 5 };
export const markKey = () => process.env.STUDIO_MARK_KEY || 'maxcore-studio-mark-1', markOn = () => !/^(off|0|false|no)$/i.test(process.env.STUDIO_MARK || '');
const rng = (label) => { let s = crypto.createHash('sha256').update(label).digest().readUInt32LE(0) || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; };

// ---- picture ----
// The pattern lies on a grid of 64 squares along the long side, whatever the size of the picture: a smaller copy has the same squares.
export const gridOf = (W, H) => (W >= H ? [64, Math.max(16, Math.round((64 * H) / W))] : [Math.max(16, Math.round((64 * W) / H)), 64]);
const patterns = new Map(), patternOf = (key, gw, gh, n = 0) => { const id = `${key}|picture|${gw}x${gh}|${n}`; let p = patterns.get(id); if (!p) { const r = rng(id); p = new Int8Array(gw * gh); for (let i = 0; i < p.length; i++) p[i] = r() < 0.5 ? -1 : 1; if (patterns.size > 600) patterns.clear(); patterns.set(id, p); } return p; };
const laid = new Map(), layOf = (W, H, key) => { const id = `${W}x${H}|${key}`; let l = laid.get(id); if (!l) { const [gw, gh] = gridOf(W, H), xs = new Uint16Array(W), ys = new Uint16Array(H); for (let x = 0; x < W; x++) xs[x] = Math.min(gw - 1, Math.floor((x * gw) / W)); for (let y = 0; y < H; y++) ys[y] = Math.min(gh - 1, Math.floor((y * gh) / H)); l = { gw, gh, xs, ys, P: patternOf(key, gw, gh), sum: new Float64Array(gw * gh), act: new Float64Array(gw * gh), cnt: new Float64Array(gw * gh), amp: new Float32Array(gw * gh) }; if (laid.size > 12) laid.clear(); laid.set(id, l); } return l; };
// One frame (RGB bytes, W x H) with the pattern in it, as a new buffer. Stronger where the picture is busy or bright (there it hides),
// weaker where it is dark and smooth. `f` is the frame's number: the rounding differs from frame to frame, the pattern does not.
// How strong the pattern is, in steps of 255 where the picture is bright and smooth times 0.6: at 1.6 a smooth sky moves by one step and a busy
// part by up to four, and a dark city at night is still told after a small, rough copy. STUDIO_MARK_STRENGTH sets another (0.5 to 3).
export const markStrength = () => Math.min(3, Math.max(0.5, Number(process.env.STUDIO_MARK_STRENGTH) || 1.6));
export function markFrame(rgb, W, H, f = 0, key = markKey(), strength = markStrength()) {
  const { gw, xs, ys, P, sum, act, cnt, amp } = layOf(W, H, key), out = Buffer.allocUnsafe(W * H * 3), o = new Uint8ClampedArray(out.buffer, out.byteOffset, out.length); sum.fill(0); act.fill(0); cnt.fill(0);
  for (let y = 0; y < H; y += 2) { const row = ys[y] * gw; let last = -1; for (let x = 0, i = y * W * 3; x < W; x += 2, i += 6) { const v = (rgb[i] * 77 + rgb[i + 1] * 150 + rgb[i + 2] * 29) >> 8, c = row + xs[x]; sum[c] += v; cnt[c]++; if (last >= 0) act[c] += Math.abs(v - last); last = v; } }
  for (let c = 0; c < amp.length; c++) { const n = cnt[c] || 1, Y = sum[c] / n, a = act[c] / n; amp[c] = strength * Math.min(1, 0.3 + Y / 100) * (0.6 + Math.min(1.9, a / 4)) * P[c]; }
  let s = (Math.imul(f + 1, 2654435761) ^ 0x9e3779b9) >>> 0;
  for (let y = 0, i = 0; y < H; y++) { const row = ys[y] * gw; for (let x = 0; x < W; x++, i += 3) { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; const d = Math.floor(amp[row + xs[x]] + s / 4294967296); o[i] = rgb[i] + d; o[i + 1] = rgb[i + 1] + d; o[i + 2] = rgb[i + 2] + d; } }
  return out;
}
// What a set of frames says. `mean` is the average of the frames, already brought down to the grid (one grey value a square). The answer
// compares the pattern of the key with 128 patterns of other keys: `score` is how many of their spreads it stands above them.
const CLIP = 3;
export function seenIn(mean, gw, gh, key = markKey()) {
  const n = gw * gh, c = new Float64Array(n); for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) { let s = 0, k = 0; for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) { if (!i && !j) continue; const xx = x + i, yy = y + j; if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) continue; s += mean[yy * gw + xx]; k++; } c[y * gw + x] = Math.max(-CLIP, Math.min(CLIP, mean[y * gw + x] - s / k)); } // an edge of the picture is a far larger step than the mark ever is: what is larger than the mark can be is cut down to it
  const corr = (P) => { let s = 0; for (let i = 0; i < n; i++) s += c[i] * P[i]; return s / n; }, own = corr(patternOf(key, gw, gh)), others = []; for (let d = 1; d <= 128; d++) others.push(corr(patternOf(key, gw, gh, d)));
  const mu = others.reduce((a, b) => a + b, 0) / others.length, sd = Math.sqrt(others.reduce((a, b) => a + (b - mu) ** 2, 0) / (others.length - 1)) || 1e-9; return { score: +((own - mu) / sd).toFixed(2), strength: +own.toFixed(3) };
}
const probe = (ffmpeg, file) => { const r = spawnSync((ffmpeg || 'ffmpeg').replace(/ffmpeg(\.exe)?$/, 'ffprobe$1'), ['-v', 'error', '-show_entries', 'stream=codec_type,width,height:format=duration:format_tags', '-of', 'json', file], { maxBuffer: 1 << 24 }); if (r.status !== 0) throw Object.assign(new Error('That file could not be read.'), { status: 400 }); const j = JSON.parse(r.stdout.toString() || '{}'), v = (j.streams || []).find((s) => s.codec_type === 'video'); return { width: v?.width, height: v?.height, audio: (j.streams || []).some((s) => s.codec_type === 'audio'), seconds: +j.format?.duration || 0, tags: j.format?.tags || {} }; };
export function seenInFile(file, { ffmpeg, key = markKey(), most = 900 } = {}) {
  const p = probe(ffmpeg, file); if (!p.width) return null; const tries = [gridOf(p.width, p.height), [64, 36], [36, 64], [64, 64], [64, 48], [48, 64]].filter((g, i, all) => all.findIndex((x) => x[0] === g[0] && x[1] === g[1]) === i); let best = null;
  for (const [gw, gh] of tries) { const still = !(p.seconds > 0.06) /* a picture: its one frame, as it is */, rate = Math.min(24, Math.max(0.5, most / (p.seconds || 1))), r = spawnSync(ffmpeg || 'ffmpeg', ['-v', 'error', '-i', file, '-an', '-vf', `${still ? '' : `fps=${rate.toFixed(3)},`}scale=${gw}:${gh}:flags=area,format=gray`, '-frames:v', String(still ? 1 : most), '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1 << 28 }); if (r.status !== 0 || r.stdout.length < gw * gh) continue;
    const frames = Math.floor(r.stdout.length / (gw * gh)), mean = new Float64Array(gw * gh); for (let k = 0; k < frames; k++) for (let i = 0; i < mean.length; i++) mean[i] += r.stdout[k * gw * gh + i]; for (let i = 0; i < mean.length; i++) mean[i] /= frames; const got = { ...seenIn(mean, gw, gh, key), frames, grid: [gw, gh] }; if (!best || got.score > best.score) best = got; if (best.score >= MARK.sure + 2) break; }
  return best && { ...best, found: best.score >= MARK.sure };
}

// ---- sound ----
// 32 bands between 500 and 8000 Hz; each is a little louder or softer (0.75 dB) for a third of a second at a time, by a pattern that
// comes round every 24 seconds. Both sides get the same, so nothing moves between them.
const N = 4096, HOP = 2048, HOLD = 4, TURN = 64, BANDS = 32, LOW = 500, HIGH = 8000, STEP = 0.75;
const soundPattern = new Map(), soundOf = (key) => { let p = soundPattern.get(key); if (!p) { const r = rng(`${key}|sound`); p = new Int8Array(TURN * BANDS); for (let i = 0; i < p.length; i++) p[i] = r() < 0.5 ? -1 : 1; soundPattern.set(key, p); } return p; };
const edges = (rate) => Array.from({ length: BANDS + 1 }, (_, b) => Math.max(1, Math.min(N / 2 - 1, Math.round(((LOW * (HIGH / LOW) ** (b / BANDS)) * N) / rate)))), win = Float64Array.from({ length: N }, (_, i) => Math.sin((Math.PI * (i + 0.5)) / N));
// The sound with the pattern in it, in place: { L, R } (or one side) at `rate`.
export function markSound(sound, rate = 44100, key = markKey(), step = STEP, from = 0) { const k0 = Math.round(from / HOP); // `from`: how many samples of the same film came before this piece
  const sides = [sound.L, sound.R].filter((x, i, a) => x && a.indexOf(x) === i), n = sides[0]?.length || 0; if (n < N) return sound; const P = soundOf(key), E = edges(rate), up = 10 ** (step / 20), down = 1 / up, re = new Float64Array(N), im = new Float64Array(N), outs = sides.map(() => new Float64Array(n + N));
  sides.forEach((x, c) => { const out = outs[c]; for (let k = 0, s = -HOP; s < n; k++, s += HOP) { let any = 0; for (let i = 0; i < N; i++) { const j = s + i, v = j >= 0 && j < n ? x[j] : 0; re[i] = v * win[i]; im[i] = 0; any += Math.abs(v); } if (any > 1e-9) { fft(re, im); const t = Math.floor(Math.max(0, k - 1 + k0) / HOLD) % TURN; for (let b = 0; b < BANDS; b++) { const g = P[t * BANDS + b] > 0 ? up : down; for (let q = E[b]; q < E[b + 1]; q++) { re[q] *= g; im[q] *= g; re[N - q] *= g; im[N - q] *= g; } } for (let i = 0; i < N; i++) im[i] = -im[i]; fft(re, im); for (let i = 0; i < N; i++) { const j = s + i; if (j >= 0 && j < n) out[j] += (re[i] / N) * win[i]; } } } });
  sides.forEach((x, c) => { for (let i = 0; i < n; i++) x[i] = outs[c][i]; }); return sound;
}
export const markWav = (buf, key = markKey()) => { const a = decode(buf), s = { L: a.ch[0], R: a.ch[1] || a.ch[0] }; markSound(s, a.rate || 44100, key); return toWav(s); };
// What a sound says: its bands are measured the same way, every place the pattern could stand is tried (the sound may have been cut at the
// front), and the best place is compared with all the others.
export function heardIn(mono, rate = 44100, key = markKey()) {
  const n = mono.length; if (n < N * 12) return null; const P = soundOf(key), E = edges(rate), K = Math.floor((n - N) / HOP) + 1, lv = new Float32Array(K * BANDS), re = new Float64Array(N), im = new Float64Array(N); let quiet = 0;
  for (let k = 0; k < K; k++) { let any = 0; for (let i = 0; i < N; i++) { const v = mono[k * HOP + i]; re[i] = v * win[i]; im[i] = 0; any += v * v; } if (any < 1e-9) { quiet++; for (let b = 0; b < BANDS; b++) lv[k * BANDS + b] = NaN; continue; } fft(re, im); for (let b = 0; b < BANDS; b++) { let e = 1e-12; for (let q = E[b]; q < E[b + 1]; q++) e += re[q] * re[q] + im[q] * im[q]; lv[k * BANDS + b] = 10 * Math.log10(e); } }
  if (K - quiet < 12) return null; const w = new Float32Array(K * BANDS); let cells = 0; for (let k = 0; k < K; k++) for (let b = 0; b < BANDS; b++) { const a = k >= HOLD ? lv[(k - HOLD) * BANDS + b] : NaN, z = k + HOLD < K ? lv[(k + HOLD) * BANDS + b] : NaN, v = lv[k * BANDS + b], nb = Number.isNaN(a) ? z : Number.isNaN(z) ? a : (a + z) / 2; if (Number.isNaN(v) || Number.isNaN(nb)) continue; w[k * BANDS + b] = Math.max(-12, Math.min(12, v - nb)); cells++; }
  // A drum hit or a new note lifts neighbouring bands together; the pattern does not. What a band shares with the bands beside it is taken off.
  { const v = Float32Array.from(w); for (let k = 0; k < K; k++) for (let b = 0; b < BANDS; b++) { const lo = b > 0 ? v[k * BANDS + b - 1] : v[k * BANDS + b + 1], hi = b < BANDS - 1 ? v[k * BANDS + b + 1] : v[k * BANDS + b - 1]; w[k * BANDS + b] = v[k * BANDS + b] - (lo + hi) / 2; } }
  const places = HOLD * TURN, at = new Float64Array(places); for (let ph = 0; ph < places; ph++) { let s = 0; for (let k = 0; k < K; k++) { const t = Math.floor((k + ph) / HOLD) % TURN; for (let b = 0; b < BANDS; b++) s += w[k * BANDS + b] * P[t * BANDS + b]; } at[ph] = s / Math.max(1, cells); }
  let top = 0; for (let ph = 1; ph < places; ph++) if (at[ph] > at[top]) top = ph; const rest = []; for (let ph = 0; ph < places; ph++) { const d = Math.min((ph - top + places) % places, (top - ph + places) % places); if (d >= HOLD) rest.push(at[ph]); }
  const mu = rest.reduce((a, b) => a + b, 0) / rest.length, sd = Math.sqrt(rest.reduce((a, b) => a + (b - mu) ** 2, 0) / (rest.length - 1)) || 1e-9; return { score: +((at[top] - mu) / sd).toFixed(2), strength: +at[top].toFixed(3), cut: +((top * HOP) / rate).toFixed(2) };
}
export function heardInFile(file, { ffmpeg, key = markKey(), most = 600 } = {}) {
  const r = spawnSync(ffmpeg || 'ffmpeg', ['-v', 'error', '-i', file, '-vn', '-t', String(most), '-ac', '1', '-ar', '44100', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 }); if (r.status !== 0 || r.stdout.length < N * 48) return null; const x = new Float32Array(r.stdout.buffer, r.stdout.byteOffset, Math.floor(r.stdout.length / 4)), got = heardIn(x, 44100, key); return got && { ...got, found: got.score >= MARK.sure + 1 };
}

// ---- the file's own details, and the whole answer ----
export const markTags = () => ['-metadata', `comment=${MARK.words}`, '-metadata', `description=${MARK.words}`];
// { made_by_machine, picture: { found, score, strength, frames }, sound: { found, score, cut } | null, says: the words in the file, or null }
// The words in the details of a PNG picture (its Comment), where a film has its tags.
const pngSays = (file) => { try { const fd = fs.openSync(file, 'r'), b = Buffer.alloc(4096), n = fs.readSync(fd, b, 0, 4096, 0); fs.closeSync(fd); if (n < 16 || b.readUInt32BE(0) !== 0x89504e47) return null; const at = b.indexOf('tEXtComment\0', 0, 'latin1'); if (at < 4) return null; const len = b.readUInt32BE(at - 4); return b.toString('latin1', at + 12, Math.min(n, at + 4 + len)); } catch { return null; } };
export function readMark(file, opt = {}) {
  const p = probe(opt.ffmpeg, file), picture = p.width ? seenInFile(file, opt) : null, sound = p.audio ? heardInFile(file, opt) : null, says = [p.tags.comment, p.tags.description, p.tags.Comment, pngSays(file)].find((t) => t && /made by a machine/i.test(t)) || null;
  return { made_by_machine: !!(picture?.found || sound?.found), picture, sound, says, key: (opt.key || markKey()) === 'maxcore-studio-mark-1' ? 'the built-in key' : 'this server\'s own key' };
}
