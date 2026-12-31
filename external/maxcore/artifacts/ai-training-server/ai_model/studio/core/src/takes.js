// TAKES. Whether two stretches of talk are the same sentence said twice, whether one is the false start of the next, and whether a
// short sound between two breaths is a held "um" rather than a word. Nothing is recognised here either: no word is known. What is
// compared is how the sound moves through time (which frequencies are strong, tenth of a second by tenth of a second). A sentence said
// again moves the same way, a little faster or slower; another sentence does not. A held sound hardly moves at all.
import { fft } from './analyze.js';
const N = 1024, WIN = 600, HOP = 240, BANDS = 24, COEFS = 12, hann = Float32Array.from({ length: WIN }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1)));
const mel = (f) => 2595 * Math.log10(1 + f / 700), hz = (m) => 700 * (10 ** (m / 2595) - 1);
let bank = null; const bankFor = (R) => { if (bank && bank.R === R) return bank; const lo = mel(100), hi = mel(Math.min(8000, R / 2 - 100)), pts = Array.from({ length: BANDS + 2 }, (_, i) => Math.round((hz(lo + ((hi - lo) * i) / (BANDS + 1)) * N) / R)), rows = []; for (let b = 0; b < BANDS; b++) { const row = []; for (let k = pts[b]; k <= pts[b + 2]; k++) { const w = k <= pts[b + 1] ? (k - pts[b]) / Math.max(1, pts[b + 1] - pts[b]) : (pts[b + 2] - k) / Math.max(1, pts[b + 2] - pts[b + 1]); if (w > 0) row.push([k, w]); } rows.push(row); } const dct = Array.from({ length: COEFS }, (_, c) => Float32Array.from({ length: BANDS }, (_, b) => Math.cos((Math.PI * (c + 1) * (b + 0.5)) / BANDS))); bank = { R, rows, dct }; return bank; };

/** How a stretch of sound moves: one row of 12 numbers every hundredth of a second, its quiet ends cut off. */
export function movesOf(x, from, to, R = 24000) {
  const { rows, dct } = bankFor(R), a = Math.max(0, Math.round(from * R)), z = Math.min(x.length, Math.round(to * R)), frames = [], loud = [], re = new Float32Array(N), im = new Float32Array(N);
  for (let s = a; s + WIN <= z; s += HOP) { re.fill(0); im.fill(0); let e = 0; for (let i = 0; i < WIN; i++) { const v = x[s + i] * hann[i]; re[i] = v; e += v * v; } fft(re, im); const band = new Float32Array(BANDS); let most = 0; for (let b = 0; b < BANDS; b++) { let p = 0; for (const [k, w] of rows[b]) p += w * (re[k] * re[k] + im[k] * im[k]); band[b] = p; if (p > most) most = p; } /* a band with next to nothing in it is not listened to: 50 dB under the strongest is the floor */ for (let b = 0; b < BANDS; b++) band[b] = Math.log(band[b] + most * 1e-5 + 1e-9); const c = new Float32Array(COEFS); for (let q = 0; q < COEFS; q++) { let v = 0; for (let b = 0; b < BANDS; b++) v += dct[q][b] * band[b]; c[q] = v / BANDS; } frames.push(c); loud.push(10 * Math.log10(e / WIN + 1e-12)); }
  if (!frames.length) return []; const top = Math.max(...loud); let i0 = 0, i1 = frames.length - 1; while (i0 < i1 && loud[i0] < top - 32) i0++; while (i1 > i0 && loud[i1] < top - 32) i1--; return frames.slice(i0, i1 + 1);
}
// A stretch with its own average taken out, so that the microphone and the room do not count, only how the sound moves.
const centred = (F) => { if (!F.length) return F; const mean = new Float32Array(COEFS); for (const f of F) for (let q = 0; q < COEFS; q++) mean[q] += f[q] / F.length; return F.map((f) => { const c = new Float32Array(COEFS); for (let q = 0; q < COEFS; q++) c[q] = f[q] - mean[q]; return c; }); };
const far = (a, b) => { let s = 0; for (let q = 0; q < COEFS; q++) { const d = a[q] - b[q]; s += d * d; } return Math.sqrt(s); };
// The cheapest way to lay one stretch along the other, each step going on in one of them or in both. With `open`, the first may end
// anywhere in the second (a start that was broken off). The cost is per step, so long and short stretches compare.
function along(A, B, open = false) {
  const n = A.length, m = B.length; if (!n || !m) return Infinity; const band = Math.max(Math.abs(n - m), Math.round(Math.max(n, m) * 0.28)) + 2, INF = 1e30; let prev = new Float64Array(m + 1).fill(INF), cur = new Float64Array(m + 1), pl = new Int32Array(m + 1), cl = new Int32Array(m + 1); prev[0] = 0;
  for (let i = 1; i <= n; i++) { cur.fill(INF); const c = open ? i : Math.round((i * m) / n), lo = Math.max(1, c - band), hi = Math.min(m, c + band); for (let j = lo; j <= hi; j++) { const d = far(A[i - 1], B[j - 1]); let best = prev[j - 1], len = pl[j - 1]; if (prev[j] < best) { best = prev[j]; len = pl[j]; } if (cur[j - 1] < best) { best = cur[j - 1]; len = cl[j - 1]; } if (best >= INF) continue; cur[j] = best + d; cl[j] = len + 1; } [prev, cur] = [cur, prev]; [pl, cl] = [cl, pl]; }
  if (!open) return prev[m] >= INF ? Infinity : prev[m] / pl[m]; let best = Infinity; for (let j = Math.max(1, Math.round(n * 0.6)); j <= Math.min(m, Math.round(n * 1.6)); j++) if (prev[j] < INF) best = Math.min(best, prev[j] / pl[j]); return best;
}
/** How far apart two stretches are when laid along each other (small: the same words). */
export const apart = (A, B) => along(centred(A), centred(B), false);
/** How far the first is from the beginning of the second (small: the second starts with the same words). */
export const beginsLike = (A, B) => along(centred(A), centred(B.slice(0, Math.max(A.length + 4, Math.round(A.length * 1.5)))), true);
/** How much a stretch moves, per 30 ms (small: one held sound). */
export function movement(F) { if (F.length < 5) return Infinity; let s = 0, n = 0; for (let i = 3; i < F.length; i++) { s += far(F[i], F[i - 3]); n++; } return s / n; }

/**
 * Which of these stretches go: an earlier take of a sentence that is said again within the next few stretches, and a start that was
 * broken off and begun again. `runs`: [{ moves, seconds }] in the order they were said. -> { drop: Set of indices, retakes, false_starts, pairs }
 * A pair counts only when it is close in its own right and much closer than these two are to the other stretches around them.
 * A stretch that hardly moves (a hum, a tone, a machine) is not talk and is never compared: what does not move cannot be told apart by how it moves.
 */
export const TALK = 0.5; /* how much talk moves at the least, per 30 ms; a held sound stays far under it */
export function saidAgain(runs, { within = 3, same = 0.8, clear = 0.74 } = {}) {
  const n = runs.length, drop = new Set(), pairs = []; let retakes = 0, starts = 0; if (n < 2) return { drop, retakes, false_starts: starts, pairs };
  const d = Array.from({ length: n }, () => new Float64Array(n).fill(NaN)), dist = (i, j) => { const [a, b] = i < j ? [i, j] : [j, i]; if (Number.isNaN(d[a][b])) d[a][b] = apart(runs[a].moves, runs[b].moves); return d[a][b]; };
  const moving = new Map(), talks = (i) => { if (!moving.has(i)) moving.set(i, movement(runs[i].moves) >= TALK); return moving.get(i); };
  const others = (i, j) => { const v = []; for (let k = Math.max(0, i - 4); k < Math.min(n, j + 5); k++) if (k !== i && k !== j) { const r = runs[k].seconds / runs[i].seconds; if (r > 0.5 && r < 2) v.push(dist(i, k)); } v.sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : null; };
  for (let i = 0; i < n - 1; i++) for (let j = i + 1; j <= Math.min(n - 1, i + within); j++) {
    if (drop.has(i)) break; const a = runs[i], b = runs[j], ratio = a.seconds / b.seconds; if (a.seconds < 0.5 || b.seconds < 0.5 || !talks(i) || !talks(j)) continue;
    if (ratio > 0.68 && ratio < 1.47) { const x = dist(i, j), o = others(i, j); if (x < same && (o === null || x < o * clear)) { drop.add(i); retakes++; pairs.push({ earlier: i, kept: j, apart: +x.toFixed(3), others: o === null ? null : +o.toFixed(3) }); } }
    else if (ratio <= 0.68 && ratio > 0.08 && j === i + 1) { const x = beginsLike(a.moves, b.moves), o = others(i, j); if (x < same && (o === null || x < o * clear)) { drop.add(i); starts++; pairs.push({ start: i, kept: j, apart: +x.toFixed(3), others: o === null ? null : +o.toFixed(3) }); } }
  }
  return { drop, retakes, false_starts: starts, pairs };
}
