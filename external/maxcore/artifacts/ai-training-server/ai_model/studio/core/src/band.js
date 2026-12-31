// THE RECORDED BAND. The band is a synthesizer; some of its instruments are recordings instead: an upright piano, a double bass, a harp,
// a clean electric guitar, violins, cellos, a trumpet, a flute and a drum kit (band/, made by train/band.mjs from sample sets their
// makers released under CC0 1.0; band/CREDITS.md names them). A note is played from the nearest recorded one, a little faster or slower
// to reach its pitch; a held note goes round inside the recording for as long as it is held. An instrument is unpacked the first time
// it plays (ffmpeg) and kept beside the unpacked voices; where that cannot be done, or with STUDIO_BAND=off, the band plays its
// synthesizer as before.
import fs from 'fs'; import os from 'os'; import path from 'path'; import { spawnSync } from 'child_process'; import { fileURLToPath } from 'url';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), DIR = path.join(ROOT, 'band'), OUT = 44100, got = new Map(); let index, ffmpeg = 'ffmpeg';
export const bandFfmpeg = (file) => { if (file && file !== ffmpeg) { ffmpeg = file; for (const [k, v] of got) if (!v) got.delete(k); } };
const indexOf = () => { if (index === undefined) try { index = JSON.parse(fs.readFileSync(path.join(DIR, 'index.json'), 'utf8')); } catch { index = null; } return index; };
// One instrument: its notes or hits, and the recording as 16-bit samples. null when it is not there or cannot be unpacked.
function inst(name) {
  if (process.env.STUDIO_BAND === 'off') return null; if (got.has(name)) return got.get(name); let it = null;
  try { const idx = indexOf(), m = idx && idx.instruments[name]; if (m) { const places = [process.env.STUDIO_CACHE || path.join(ROOT, 'data', 'voices'), path.join(os.tmpdir(), 'studio-voices')], one = `band-${name}-${m.id}.pcm`; let file = places.map((p) => path.join(p, one)).find((f) => fs.existsSync(f)), pcm = null;
    if (!file) { const r = spawnSync(ffmpeg, ['-v', 'error', '-i', path.join(DIR, m.file), '-ac', '1', '-ar', String(idx.rate), '-f', 's16le', '-'], { maxBuffer: 1 << 28 }); if (r.status === 0 && r.stdout && r.stdout.length > 8192) { pcm = r.stdout; for (const p of places) { try { fs.mkdirSync(p, { recursive: true }); const f = path.join(p, one); fs.writeFileSync(f + process.pid, pcm); fs.renameSync(f + process.pid, f); break; } catch { /* the next place */ } } } }
    else pcm = fs.readFileSync(file);
    if (pcm) { const b = pcm.byteOffset % 2 ? Buffer.from(pcm) : pcm; it = { ...m, rate: idx.rate, x: new Int16Array(b.buffer, b.byteOffset, b.length >> 1) }; } } } catch { it = null; }
  got.set(name, it); return it;
}
// The instruments that are recordings and can be played here; who recorded each.
export const RECORDINGS = () => Object.keys(indexOf()?.instruments || {}), recorded = (name) => !!inst(name);
export const bandCredits = () => Object.fromEntries(Object.entries(indexOf()?.instruments || {}).map(([k, v]) => [k, { credit: v.credit, from: v.from, licence: v.licence }]));
// Between four samples, a curve through the middle two.
const at = (x, p) => { const k = Math.floor(p), u = p - k, a = x[k - 1], b = x[k], c = x[k + 1], d = x[k + 2]; return (((0.5 * (d - a) + 1.5 * (b - c)) * u + (a - 2.5 * b + 2 * c - 0.5 * d)) * u + 0.5 * (c - a)) * u + b; };
// A note played from a recorded one: `note` is { f, at, n, loop, alike } in the samples `x` (at `rate`, one unit of them is `unit`).
function play(x, unit, rate, note, held, f, len, v) {
  const step = (f / note.f) * (rate / OUT), rel = held ? 0.22 : 0.3, n = Math.round(OUT * (len + rel)), out = new Float32Array(n), end = note.at + note.n - 3, lp = note.loop, span = lp ? lp[1] - lp[0] : 0, cross = lp ? Math.min(Math.round(0.12 * rate), span >> 2) : 0, c = note.alike ?? 1; let p = note.at + 1;
  for (let i = 0; i < n; i++, p += step) { if (lp) { if (p >= lp[1]) p -= span; } else if (p >= end) break; let s = at(x, p);
    // near the end of the round, the start of it comes in under it; two takes that are not alike add up to less, which is made up for
    if (lp && p > lp[1] - cross) { const w = (p - (lp[1] - cross)) / cross; s = (s * (1 - w) + at(x, p - span) * w) / Math.sqrt((1 - w) ** 2 + w * w + 2 * c * w * (1 - w)); }
    const t = i / OUT, g = t < len ? 1 : Math.max(0, 1 - (t - len) / rel); out[i] = s * g * g * v * unit; }
  return out;
}
// One note: `f` Hz, held `len` seconds, as loud as `v` (1 is as recorded). null when the instrument is not there.
export function sampled(name, f, len, v = 1) { const it = inst(name); if (!it || !it.notes) return null; let best = it.notes[0], near = Infinity; for (const n of it.notes) { const d = Math.abs(Math.log(f / n.f)); if (d < near) { near = d; best = n; } } return play(it.x, 1 / 32768, it.rate, best, it.held, f, len, v); }
// One hit of the kit (kick, snare, rim, hat, open, tomlo, tomhi, ride, crash); `turn` picks between the takes of it, so that two hits
// one after the other are not the same recording. null when the kit is not there.
export function struck(name, v = 1, turn = 0) { const it = inst('kit'), takes = it && it.hits && it.hits[name]; if (!takes) return null; const h = takes[((turn % takes.length) + takes.length) % takes.length], step = it.rate / OUT, n = Math.floor((h.n - 4) / step), out = new Float32Array(n), x = it.x; for (let i = 0, p = h.at + 1; i < n; i++, p += step) out[i] = (at(x, p) * v) / 32768; return out; }
export const takesOf = (name) => inst('kit')?.hits?.[name]?.length || 0;

// ---- what a recording is measured by: used when the band is built (train/band.mjs) and for a sound of your own ----
// The pitch near `near` Hz: the lag at which a stretch of the note, `start` seconds in, is most like itself. Then looked at again over
// two periods, four, eight: each time finer, and never further off than a third of a period, so that it cannot slip to the next one.
export function pitchNear(x, rate, near, start = 0.3) {
  const from = Math.min(Math.round(start * rate), Math.max(0, x.length - 9000)), W = Math.min(16384, x.length - from - 1); if (W < 2048) return null;
  const corr = (lag) => { let s = 0, e = 0, g = 0; const n = W - lag; for (let i = 0; i < n; i++) { const a = x[from + i], b = x[from + i + lag]; s += a * b; e += a * a; g += b * b; } return s / (Math.sqrt(e * g) + 1e-12); };
  const fine = (lag) => { const a = corr(lag - 1), b = corr(lag), c = corr(lag + 1), d = a - 2 * b + c; return d < 0 ? lag + (0.5 * (a - c)) / d : lag; };
  const best = (lo, hi) => { let b = -2, bl = 0; for (let lag = Math.max(3, Math.floor(lo)); lag <= Math.ceil(hi); lag++) { const c = corr(lag); if (c > b) { b = c; bl = lag; } } return [bl, b]; };
  const [lag, sure] = best(rate / (near * 1.12), Math.min(W >> 1, rate / (near / 1.12))); if (!lag || sure < 0.3) return null; let P = fine(lag);
  for (let K = 2; K * P < Math.min(W / 3, 3000); K *= 2) { const [bl, b] = best(K * P - P / 3, K * P + P / 3); if (b < 0.6 * sure) break; P = fine(bl) / K; }
  return { f: rate / P, sure };
}
// The pitch of a note nobody has named: the shortest lag at which it differs from itself far less than it does on the whole (the
// first deep dip of the difference, set against its running mean: an octave above or below does not pass for the note), then made fine
// as above. null when no note can be heard in it.
export function pitchOf(x, rate, start = 0.12) {
  const from = Math.min(Math.round(start * rate), Math.max(0, x.length - 6000)), most = Math.floor(rate / 26), W = Math.min(8192, x.length - from - most - 1); if (W < 1024) return null;
  const d = new Float64Array(most + 1); for (let lag = 1; lag <= most; lag++) { let s = 0; for (let i = 0; i < W; i += 2) { const q = x[from + i] - x[from + i + lag]; s += q * q; } d[lag] = s; }
  let run = 0, pick = 0, low = Infinity, lowAt = 0; const n = new Float64Array(most + 1); for (let lag = 1; lag <= most; lag++) { run += d[lag]; n[lag] = (d[lag] * lag) / (run || 1); } const least = Math.ceil(rate / 4500);
  for (let lag = least; lag < most; lag++) { if (n[lag] < low) { low = n[lag]; lowAt = lag; } if (!pick && n[lag] < 0.12 && n[lag] <= n[lag - 1] && n[lag] <= n[lag + 1]) pick = lag; } if (!pick) pick = low < 0.3 ? lowAt : 0; if (!pick) return null;
  // A string whose every second swing differs is as much like itself after two or three swings as after one: where half or a third of
  // the lag is as good, give or take a little, the shorter one is the note.
  for (let again = true; again;) { again = false; for (const k of [3, 2]) { const c = Math.round(pick / k), by = Math.ceil(c * 0.06); if (c - by < least) continue; let b = c; for (let l = c - by; l <= c + by; l++) if (n[l] < n[b]) b = l; if (n[b] <= n[pick] + 0.04) { pick = b; again = true; break; } } }
  const got = pitchNear(x, rate, rate / pick, Math.min(0.3, Math.max(start, (x.length / rate) * 0.15))) || pitchNear(x, rate, rate / pick, start); return got && got.sure >= 0.5 ? got : null;
}
// A held note's loudness evened out from a third of the way in (a bow swells and sinks), so that going round is not heard as a swell
// that comes again.
export function evenOut(x, rate) { const n = x.length, w = Math.round(0.25 * rate), sq = new Float64Array(n + 1); for (let i = 0; i < n; i++) sq[i + 1] = sq[i] + x[i] * x[i]; const env = (i) => { const a = Math.max(0, i - (w >> 1)), b = Math.min(n, i + (w >> 1)); return Math.sqrt((sq[b] - sq[a]) / (b - a)); }, i0 = Math.round(0.25 * n), i1 = Math.round(0.35 * n), ref = env(Math.round(0.4 * n)); for (let i = i0; i < n; i++) { const g = Math.min(2, Math.max(0.5, ref / (env(i) || 1))); x[i] *= 1 + (g - 1) * Math.min(1, (i - i0) / (i1 - i0)); } return x; }
// Two places in a held note that sound alike, between which it goes round: { loop: [from, to], alike }, or null.
export function roundOf(x, rate, f) {
  const n = x.length, a = Math.round(0.4 * n), end = Math.round(0.95 * n), W = Math.max(2048, Math.round((4 * rate) / f)); if (end - W - Math.round(0.3 * rate) <= a + W) return null; let best = -2, to = 0, ea = 0; for (let i = 0; i < W; i += 2) ea += x[a + i] ** 2;
  for (let b = end - W - Math.round(0.3 * rate); b <= end - W; b++) { let s = 0, g = 0; for (let i = 0; i < W; i += 2) { s += x[a + i] * x[b + i]; g += x[b + i] ** 2; } const c = s / (Math.sqrt(ea * g) + 1e-12); if (c > best) { best = c; to = b; } }
  return to - a > rate * 0.5 ? { loop: [a, to], alike: best } : null;
}

// ---- YOUR OWN SOUNDS. One hit of a drum of yours, or one note of an instrument of yours, played by the band in the place of its own.
// The file is any sound ffmpeg reads; its beginning is found, it is cut to a few seconds and set to one height. Of a note the pitch
// is measured (or taken as said), and a note that holds its level goes round as the recorded strings do.
const mine = new Map(), fail = (m) => { throw Object.assign(new Error(m), { status: 400 }); };
export function ownSound(file, { pitched = false, hz = 0, what = 'sound' } = {}) {
  if (!file || typeof file !== 'string' || !fs.existsSync(file) || !fs.statSync(file).isFile()) fail(`Your ${what} was not found: ${path.basename(String(file || ''))}`); const st = fs.statSync(file), key = `${file}:${st.mtimeMs}:${st.size}:${pitched ? 'note' : 'hit'}:${hz || ''}`; if (mine.has(key)) return mine.get(key); if (st.size > 60e6) fail(`Your ${what} is too large: one hit or one note is enough.`);
  const r = spawnSync(ffmpeg, ['-v', 'error', '-t', '14', '-i', file, '-vn', '-ac', '1', '-ar', String(OUT), '-f', 'f32le', '-'], { maxBuffer: 1 << 26 }); if (r.status !== 0 || !r.stdout || r.stdout.length < 400) fail(`Your ${what} could not be read as sound: ${path.basename(file)}`);
  const all = new Float32Array(r.stdout.buffer.slice(r.stdout.byteOffset, r.stdout.byteOffset + (r.stdout.length & ~3))); let peak = 0; for (const v of all) peak = Math.max(peak, Math.abs(v)); if (!(peak > 1e-4)) fail(`Your ${what} is silent.`);
  let a = 0; while (a < all.length && Math.abs(all[a]) < peak * 0.02) a++; a = Math.max(0, a - 48); let z = all.length; while (z > a && Math.abs(all[z - 1]) < peak * 0.003) z--; const n = Math.min(z - a, Math.round((pitched ? 6 : 3) * OUT)); if (n < OUT * 0.02) fail(`Your ${what} is too short to play.`);
  const x = all.slice(a, a + n), out = Math.min(n, Math.round(0.03 * OUT)); for (let i = 0; i < out; i++) x[n - 1 - i] *= i / out; for (let i = 0; i < Math.min(48, n); i++) x[i] *= i / 48; for (let i = 0; i < n; i++) x[i] *= 0.9 / peak;
  const made = { x, n, seconds: n / OUT };
  if (pitched) { const got = hz > 0 ? pitchNear(x, OUT, hz, Math.min(0.3, made.seconds * 0.2)) || { f: hz, sure: 0 } : pitchOf(x, OUT); if (!got) fail(`No one note can be heard in your ${what}: record a single note, or say which it is (note: "A2").`); made.f = got.f; made.sure = got.sure;
    const rms = (p, q) => { let s = 0; const i0 = Math.round(p * n), i1 = Math.round(q * n); for (let i = i0; i < i1; i++) s += x[i] * x[i]; return Math.sqrt(s / Math.max(1, i1 - i0)); };
    if (made.seconds >= 1.2 && rms(0.6, 0.85) >= 0.5 * rms(0.2, 0.4)) { evenOut(x, OUT); const lp = roundOf(x, OUT, made.f); if (lp && lp.alike > 0.3) { made.held = true; made.note = { f: made.f, at: 0, n: lp.loop[1] + 64, loop: lp.loop, alike: Math.max(0, Math.min(1, lp.alike)) }; } }
    made.note ||= { f: made.f, at: 0, n }; }
  mine.set(key, made); if (mine.size > 64) mine.delete(mine.keys().next().value); /* the last sixty-four are kept ready */ return made;
}
// A note of a sound of yours; a hit of one.
export const ownNote = (sound, f, len, v = 1) => play(sound.x, 1, OUT, sound.note, !!sound.held, f, len, v), ownHit = (sound, v = 1) => Float32Array.from(sound.x, (q) => q * v);
