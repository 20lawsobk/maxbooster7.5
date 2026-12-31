// HEARING A RECORDING. What can be told about a song from its sound alone, without knowing it: the chord of every bar, and the
// recording taken apart roughly (what hits, what is low, what stands in the middle, the
// rest). It is arithmetic on the spectrum, not a model trained on anybody's music, so it is honest about how sure it is, and rough
// where taking sound apart is rough.
import { fft } from './analyze.js';
const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
// One channel as frames of its spectrum: magnitudes (and, when asked, the complex values to put it together again).
function frames(x, N, hop, keep = false) { const win = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N)), T = Math.max(1, Math.floor((x.length - N) / hop) + 1), B = N / 2 + 1, mag = new Float32Array(T * B), re = keep ? new Float32Array(T * B) : null, im = keep ? new Float32Array(T * B) : null, a = new Float64Array(N), b = new Float64Array(N); for (let t = 0; t < T; t++) { for (let i = 0; i < N; i++) { a[i] = (x[t * hop + i] || 0) * win[i]; b[i] = 0; } fft(a, b); for (let k = 0; k < B; k++) { mag[t * B + k] = Math.hypot(a[k], b[k]); if (keep) { re[t * B + k] = a[k]; im[t * B + k] = b[k]; } } } return { mag, re, im, T, B, N, hop, win }; }
const mono = (ch) => { const n = ch[0].length, m = new Float32Array(n); for (const c of ch) for (let i = 0; i < n; i++) m[i] += c[i] / ch.length; return m; };
// Half the rate is enough to hear chords and tunes by, and four times quicker.
const half = (x) => { const o = new Float32Array(x.length >> 1); for (let i = 0; i < o.length; i++) o[i] = 0.25 * (x[2 * i - 1] || 0) + 0.5 * x[2 * i] + 0.25 * (x[2 * i + 1] || 0); return o; };

// ---- chords ----
// The chord of every bar: which twelve notes sound in it (the low end weighing in for the root), matched against every major and minor
// chord. -> [{ bar, start, end, root (0 = C), minor, name, sure (0..1: how far ahead of the next best) }]
// The spectrum of a recording over time, and which note every line of it belongs to. Kept for as long as the recording is, so that
// finding where the bars begin and naming their chords listen to it once.
const SPEC = new WeakMap();
function spectrum(ch, rate) {
  const had = SPEC.get(ch[0]); if (had && had.rate === rate) return had;
  const x = rate > 30000 ? half(mono(ch)) : mono(ch), R = rate > 30000 ? rate / 2 : rate, N = 8192, hop = 2048, S = frames(x, N, hop), pc = new Int8Array(S.B).fill(-1), wt = new Float32Array(S.B), low = new Uint8Array(S.B);
  for (let k = 1; k < S.B; k++) { const f = (k * R) / N; if (f < 58 || f > 2100) continue; const nt = 12 * Math.log2(f / 440) + 69, off = Math.abs(nt - Math.round(nt)); if (off > 0.4) continue; pc[k] = (Math.round(nt) + 1200) % 12; wt[k] = (1 - off / 0.4) * (f < 500 ? 1 : 0.6); low[k] = f < 135 ? 1 : 0; }
  const sp = { S, R, N, hop, pc, wt, low, rate }; SPEC.set(ch[0], sp); return sp;
}
// What sounds between two moments: the twelve notes of the middle and the twelve of the low end. Only the tops of the spectrum count:
// the notes, not what lies between them.
function sounding({ S, R, N, hop, pc, wt, low }, start, end) {
  const t0 = Math.max(0, Math.floor((start * R - N / 2) / hop)), t1 = Math.min(S.T, Math.max(t0 + 1, Math.ceil((end * R - N / 2) / hop))), chroma = new Float64Array(12), bass = new Float64Array(12);
  for (let t = t0; t < t1; t++) { let top = 1e-9; for (let k = 1; k < S.B; k++) if (pc[k] >= 0 && S.mag[t * S.B + k] > top) top = S.mag[t * S.B + k]; for (let k = 2; k < S.B - 1; k++) if (pc[k] >= 0) { const m = S.mag[t * S.B + k]; if (m < S.mag[t * S.B + k - 1] || m < S.mag[t * S.B + k + 1]) continue; const v = Math.log1p((40 * m) / top) * wt[k]; if (low[k]) bass[pc[k]] += v; else chroma[pc[k]] += v; } }
  return { chroma, bass };
}
// How well every major and minor chord fits what sounds: its three notes in the middle, its root (and fifth) in the low end. A seventh
// on top counts for the chord too: without it A minor with its seventh (A C E G) is heard as C major, which is three of its four notes.
const SEVENTH = 0.45;
function fitOf(chroma, bass, inKey) { const sum = chroma.reduce((a, v) => a + v, 0) || 1, bs = bass.reduce((a, v) => a + v, 0) || 1, fit = new Float64Array(24); for (let r = 0; r < 12; r++) for (const minor of [0, 1]) { const third = (r + (minor ? 3 : 4)) % 12, fifth = (r + 7) % 12, other = (r + (minor ? 4 : 3)) % 12; fit[r * 2 + minor] = (chroma[r] + chroma[third] + 0.8 * chroma[fifth] + SEVENTH * (minor ? chroma[(r + 10) % 12] : Math.max(chroma[(r + 10) % 12], chroma[(r + 11) % 12])) - 0.6 * chroma[other]) / sum + 0.3 * (bass[r] / bs) + 0.1 * (bass[fifth] / bs) + (inKey && inKey.has(r) && inKey.has(third) && inKey.has(fifth) ? 0.06 : 0); } return fit; }
// Where the low end comes in: how much the level under 120 Hz rises, a hundred times a second. A kick shows here and a hat does not.
const LOW = new WeakMap();
function lowOnsets(ch, rate) { const had = LOW.get(ch[0]); if (had) return had; const hop = Math.round(rate / 100), n = Math.floor(ch[0].length / hop), low = new Float32Array(n), on = new Float32Array(n), k = 1 - Math.exp((-2 * Math.PI * 120) / rate), R = ch[1] || ch[0]; let y = 0; for (let f = 0; f < n; f++) { let l = 0; for (let i = f * hop; i < (f + 1) * hop; i++) { y += k * ((ch[0][i] + R[i]) / 2 - y); l += y * y; } low[f] = Math.sqrt(l / hop); } for (let f = 2; f < n; f++) on[f] = Math.max(0, Math.log(low[f] + 1e-4) - Math.log(low[f - 2] + 1e-4)); LOW.set(ch[0], on); return on; }
// Where the bars begin. A beat is easy to find and the first of four is not, and in music with much off the beat even the beat can be
// found half a beat late. Two things mark a bar line: the chords change there far more often than inside a bar, and the low end comes in
// on it. So of the eight half beats a bar could begin on, the one is taken at which what sounds changes most and the low end comes in.
// Chords that change as much in the middle of the bar as at its line, at a slow tempo, say the tempo was heard at half: then the bar is
// half as long. `first` and `bpm` are the guess so far; -> { first, bpm, moved (half beats), doubled, sure (0..1) }.
export function barPhase(ch, rate, first, bpm) {
  const sp = spectrum(ch, rate), on = lowOnsets(ch, rate), total = ch[0].length / rate, far = (a, b) => { let ab = 0, aa = 0, bb = 0; for (let k = 0; k < 12; k++) { ab += a[k] * b[k]; aa += a[k] * a[k]; bb += b[k] * b[k]; } return aa > 0 && bb > 0 ? 1 - ab / Math.sqrt(aa * bb) : 0; };
  const eight = (from, tempo) => { const beat = 60 / tempo, bar = beat * 4, c = []; for (let q = 0; q < 8; q++) { let f = from + (q * beat) / 2; while (f - bar >= -0.02) f -= bar; f = Math.max(0, f); let nov = 0, kick = 0, n = 0, nn = 0; for (let t = f; t + bar * 0.75 < total; t += bar) { let m = 0; for (let d = -3; d <= 3; d++) m = Math.max(m, on[Math.round(t * 100) + d] || 0); kick += m; n++; if (t > f) { const a = sounding(sp, t - bar / 2, t), b = sounding(sp, t, t + bar / 2); nov += far(a.chroma, b.chroma); nn++; } } c.push({ q, first: f, nov: nn ? nov / nn : 0, kick: n ? kick / n : 0 }); } const top = Math.max(...c.map((x) => x.kick)) || 1; for (const x of c) x.v = (x.nov + 0.03) * (x.kick / top + 0.5); return c; };
  const pick = (c) => { const by = [...c].sort((a, b) => b.v - a.v); return { best: by[0], sure: by[0].v > 0 ? (by[0].v - by[1].v) / by[0].v : 0 }; };
  let c = eight(first, bpm), { best, sure } = pick(c), tempo = bpm, doubled = false, moved = best.q;
  if (bpm < 95 && best.nov >= 0.05 && c[(best.q + 4) % 8].nov >= 0.5 * best.nov) { tempo = bpm * 2; doubled = true; c = eight(best.first, tempo); ({ best, sure } = pick(c)); }
  return { first: best.first, bpm: tempo, moved, doubled, sure: +sure.toFixed(2), scores: c.map((x) => +x.v.toFixed(3)) };
}
export function chordsOf(ch, rate, bars, { key } = {}) {
  const sp = spectrum(ch, rate);
  // The notes of the key the song is in weigh a little more: a chord from outside it has to be heard clearly.
  const km = typeof key === 'string' ? key.match(/^([A-G]#?)\s*(major|minor)?/) : null, tonic = km ? NAMES.indexOf(km[1]) : -1, inKey = tonic < 0 ? null : new Set((km[2] === 'minor' ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11]).map((d) => (tonic + d) % 12));
  // What sounds in every bar, and how well every chord fits it.
  const heard = bars.map(([start, end]) => { const { chroma, bass } = sounding(sp, start, end);
    return { chroma, fit: fitOf(chroma, bass, inKey) }; });
  // Most songs go round: the same chords every four or eight bars (twelve in a blues). Where they do, the bars that stand at the same
  // place in the round speak for each other, so a bar in which only a pad sounds borrows from the one in which the bass says the root.
  const alike = (p) => { let s = 0, n = 0; for (let i = 0; i + p < heard.length; i++) { const a = heard[i].chroma, b = heard[i + p].chroma; let ab = 0, aa = 0, bb = 0; for (let k = 0; k < 12; k++) { ab += a[k] * b[k]; aa += a[k] * a[k]; bb += b[k] * b[k]; } if (aa > 0 && bb > 0) { s += ab / Math.sqrt(aa * bb); n++; } } return n >= 2 ? s / n : 0; }, round = [4, 8, 2, 12, 16].map((p) => [p, alike(p) - (p === 2 ? 0.01 : 0)]).filter(([p, v]) => v > 0.9 && heard.length >= p * 2).sort((a, b) => b[1] - a[1])[0]?.[0] || 0;
  const out = []; let prev = null;
  for (const [i, [start, end]] of bars.entries()) { const fit = Float64Array.from(heard[i].fit); if (round) { let n = 0; const add = new Float64Array(24); for (let j = i % round; j < heard.length; j += round) if (j !== i) { n++; for (let c = 0; c < 24; c++) add[c] += heard[j].fit[c]; } if (n) for (let c = 0; c < 24; c++) fit[c] += (0.7 * add[c]) / n; }
    let best = -1, second = -1e9; for (let c = 0; c < 24; c++) { const v = fit[c] + (prev && prev.root * 2 + (prev.minor ? 1 : 0) === c ? 0.02 : 0) /* a chord tends to stay */; if (best < 0 || v > fit[best] + (prev && prev.root * 2 + (prev.minor ? 1 : 0) === best ? 0.02 : 0)) { if (best >= 0) second = Math.max(second, fit[best]); best = c; } else second = Math.max(second, v); }
    const one = { bar: i, start: +start.toFixed(3), end: +end.toFixed(3), root: best >> 1, minor: !!(best & 1), name: NAMES[best >> 1] + (best & 1 ? 'm' : ''), sure: +Math.max(0, Math.min(1, (fit[best] - second) / (round ? 0.4 : 0.25))).toFixed(2) }; out.push(one); prev = one; }
  if (round) out.round = round;
  return out;
}

// ---- taken apart, roughly ----
// A recording in four rough parts that add up to it again: what hits (drums and other short sounds), what is low and holds (the bass),
// what holds in the middle of the stereo picture (where a lead voice usually stands), and the rest (what is spread to the sides).
// Sounds that last are told from sounds that hit by how they lie in the spectrum: along time, or across it. Every part has some of the
// others in it; nothing here knows what a voice is.
// A long recording is taken apart twenty seconds at a time, each piece running half a second into its neighbours and fading across,
// so the memory it takes does not grow with the length and the four parts still add up to the recording.
export function takeApart(ch, rate, { piece = 20 } = {}) {
  const n = ch[0].length, P = Math.round(piece * rate), X = Math.round(0.5 * rate); if (n <= P + 2 * X) return apartPiece(ch, rate);
  const names = ['drums', 'bass', 'middle', 'rest'], out = Object.fromEntries(names.map((k) => [k, { L: new Float32Array(n), R: new Float32Array(n) }]));
  for (let a = 0; a < n; a += P) { const from = Math.max(0, a - X), to = Math.min(n, a + P + X), part = apartPiece(ch.map((c) => c.subarray(from, to)), rate), lastOne = a + P >= n;
    for (let i = from; i < to; i++) { const up = a === 0 ? 1 : Math.min(1, (i - (a - X)) / (2 * X)), down = lastOne ? 1 : Math.min(1, Math.max(0, 1 - (i - (a + P - X)) / (2 * X))), w = up * down; if (w <= 0) continue; for (const k of names) { out[k].L[i] += part[k].L[i - from] * w; out[k].R[i] += part[k].R[i - from] * w; } } }
  return out;
}
function apartPiece(ch, rate) {
  // Silence is laid before and after, so that the first and the last moment are inside as many windows as every other one.
  const N = 2048, hop = 512, n0 = ch[0].length, pad = (c) => { const o = new Float32Array(n0 + 2 * N); o.set(c, N); return o; }, L = pad(ch[0]), Rr = ch[1] ? pad(ch[1]) : L, n = L.length, WT = 17, WF = 8, SL = frames(L, N, hop, true), SR = ch[1] ? frames(Rr, N, hop, true) : SL, T = SL.T, B = SL.B, mag = new Float32Array(T * B); for (let i = 0; i < T * B; i++) mag[i] = (SL.mag[i] + SR.mag[i]) / 2;
  // the median along time (what holds) and across the spectrum (what hits), for every point
  const hold = new Float32Array(T * B), hitv = new Float32Array(T * B), buf = new Float32Array(2 * WT + 1), med = (len) => { const s = buf.subarray(0, len).sort(); return s[len >> 1]; };
  for (let k = 0; k < B; k++) for (let t = 0; t < T; t++) { let c = 0; for (let d = -WT; d <= WT; d++) { const q = t + d; if (q >= 0 && q < T) buf[c++] = mag[q * B + k]; } hold[t * B + k] = med(c); } /* what holds: the usual level of a line of the spectrum over four tenths of a second */
  for (let t = 0; t < T; t++) for (let k = 0; k < B; k++) { let c = 0; for (let d = -WF; d <= WF; d++) { const q = k + d; if (q >= 0 && q < B) buf[c++] = mag[t * B + q]; } hitv[t * B + k] = med(c); } /* what hits: the usual level across neighbouring lines at one moment */
  const names = ['drums', 'bass', 'middle', 'rest'], out = Object.fromEntries(names.map((k) => [k, { L: new Float32Array(n), R: new Float32Array(n) }])), norm = new Float32Array(n), a = new Float64Array(N), b = new Float64Array(N), lowTop = Math.round((180 * N) / rate), edge = Math.round((40 * N) / rate);
  const back = (re, im, t, gains, side) => { for (const [name, g] of gains) { for (let k = 0; k < B; k++) { const v = g[k]; a[k] = re[t * B + k] * v; b[k] = -im[t * B + k] * v; if (k > 0 && k < N / 2) { a[N - k] = a[k]; b[N - k] = -b[k]; } } fft(a, b); /* the inverse, by the forward transform of the conjugate */ const dst = out[name][side]; for (let i = 0; i < N; i++) { const j = t * hop + i; if (j < n) dst[j] += (a[i] / N) * SL.win[i]; } } };
  const gh = new Float32Array(B), gp = new Float32Array(B), gb = new Float32Array(B), gm = new Float32Array(B), gr = new Float32Array(B);
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < B; k++) { /* low down a drum is no wider than a note, so there a hit is what stands above the usual level of its line: the thump of a kick over a bass note that holds */ const lowHit = k <= lowTop + edge ? Math.max(0, mag[t * B + k] - hold[t * B + k]) : 0, h = hold[t * B + k] ** 2, p = k <= lowTop + edge ? Math.max(hitv[t * B + k] ** 2 * (k > lowTop ? (k - lowTop) / edge : 0), lowHit ** 2) : hitv[t * B + k] ** 2, tot = h + p + 1e-12, harm = h / tot; gp[k] = 1 - harm; /* the low end that holds is the bass; above it, what both sides share is the middle */ const lowShare = k <= lowTop ? 1 : k < lowTop + edge ? 1 - (k - lowTop) / edge : 0; gb[k] = harm * lowShare; const rest = harm * (1 - lowShare), l = SL.mag[t * B + k], r = SR.mag[t * B + k], same = ch[1] ? Math.max(0, (SL.re[t * B + k] * SR.re[t * B + k] + SL.im[t * B + k] * SR.im[t * B + k]) / (l * r + 1e-12)) * (2 * Math.min(l, r)) / (l + r + 1e-12) : 1; gm[k] = rest * same; gr[k] = rest * (1 - same); gh[k] = harm; }
    const gains = [['drums', gp], ['bass', gb], ['middle', gm], ['rest', gr]]; back(SL.re, SL.im, t, gains, 'L'); if (ch[1]) back(SR.re, SR.im, t, gains, 'R');
    for (let i = 0; i < N; i++) { const j = t * hop + i; if (j < n) norm[j] += SL.win[i] ** 2; }
  }
  for (const name of names) { const o = out[name], l = new Float32Array(n0), r = new Float32Array(n0); for (let i = 0; i < n0; i++) { const w = norm[i + N] > 1e-6 ? norm[i + N] : 1; l[i] = o.L[i + N] / w; r[i] = ch[1] ? o.R[i + N] / w : l[i]; } out[name] = { L: l, R: r }; }
  return out;
}

// ---- what a recording is, for a song to be written to it ----
// Its bars from its downbeats (four beats each) and the chord of each. Two things are left out on purpose, because they were tried on
// songs of the model itself, where the answer is known, and did not hold: its tune (the right note about half the time, which is no
// tune) and the pattern of its drums (every true kick found, and three times as many that were none).
export function hear(ch, rate, t) {
  const beat = 60 / (t.bpm || 120), first = t.downbeats?.[0] ?? t.beats?.[0] ?? 0, total = ch[0].length / rate, bars = []; for (let s = first; s + beat * 2 < total; s += beat * 4) bars.push([s, Math.min(total, s + beat * 4)]);
  const chords = chordsOf(ch, rate, bars, { key: t.musical_key });
  return { bpm: t.bpm, key: t.musical_key, first: +first.toFixed(3), bars: bars.length, bar: +(beat * 4).toFixed(4), chords, round: chords.round || 0, sections: t.sections };
}
export { NAMES as NOTE_NAMES };

