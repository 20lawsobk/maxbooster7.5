// THE SOUND. A synthesizer of its own: every drum and every note is computed from sine waves and noise. Out comes a WAV file.
// Some instruments are recordings instead (band.js); a song that asks for them plays those where it can.
import { sampled, struck, recorded, takesOf, ownSound, ownNote, ownHit } from './band.js'; import { loudness } from './analyze.js';
export const RATE = 44100;
const TAU = Math.PI * 2;
export const hz = (n) => 440 * 2 ** ((n - 69) / 12);
// Every instrument writes into a stereo bus: L and R are Float32Arrays.
const add = (bus, at, buf, gain = 1, pan = 0) => { const a = Math.round(at * RATE), l = gain * Math.cos((pan + 1) * Math.PI / 4) * 1.414, r = gain * Math.sin((pan + 1) * Math.PI / 4) * 1.414; for (let i = 0; i < buf.length; i++) { const j = a + i; if (j < 0 || j >= bus.L.length) continue; bus.L[j] += buf[i] * l; bus.R[j] += buf[i] * r; } };
const env = (t, a, d, s, rel, len) => (t < a ? t / a : t < a + d ? 1 - (1 - s) * ((t - a) / d) : t < len ? s : Math.max(0, s * (1 - (t - len) / rel)));
let seed = 1, drawn = 0; const noise = () => { drawn++; seed = (seed * 1664525 + 1013904223) | 0; return seed / 2147483648; };
// One-pole filters, enough for drums and soft synths.
const lowpass = (x, f) => { const k = 1 - Math.exp(-TAU * f / RATE); let y = 0; for (let i = 0; i < x.length; i++) x[i] = y += k * (x[i] - y); return x; };
const highpass = (x, f) => { const k = 1 - Math.exp(-TAU * f / RATE); let y = 0; for (let i = 0; i < x.length; i++) { y += k * (x[i] - y); x[i] -= y; } return x; };
const sat = (x, k) => Math.tanh(x * k) / Math.tanh(k);
// Drums
export const DRUM = {
  kick: (v, kind) => { const n = Math.round(RATE * (kind === 'deep' ? 0.9 : 0.45)), b = new Float32Array(n); let p = 0; for (let i = 0; i < n; i++) { const t = i / RATE, f = (kind === 'deep' ? 42 : 50) + (kind === 'punch' ? 190 : 130) * Math.exp(-t * (kind === 'punch' ? 38 : 26)); p += TAU * f / RATE; b[i] = sat(Math.sin(p) * Math.exp(-t * (kind === 'deep' ? 3.2 : 7.5)) * 1.3, 1.6) + (i < 260 ? noise() * 0.25 * (1 - i / 260) : 0); } return b.map((x) => x * v); },
  snare: (v, kind) => { const n = Math.round(RATE * 0.32), b = new Float32Array(n); let p = 0; for (let i = 0; i < n; i++) { const t = i / RATE; p += TAU * (kind === 'tight' ? 240 : 185) / RATE; b[i] = Math.sin(p) * Math.exp(-t * 28) * 0.55 + noise() * Math.exp(-t * (kind === 'tight' ? 26 : 15)) * 0.7; } return highpass(b, 180).map((x) => x * v); },
  clap: (v) => { const n = Math.round(RATE * 0.35), b = new Float32Array(n); for (let i = 0; i < n; i++) { const t = i / RATE, burst = [0, 0.011, 0.022].reduce((s, o) => s + (t >= o ? Math.exp(-(t - o) * 90) : 0), 0) + Math.exp(-t * 11) * 0.6; b[i] = noise() * burst * 0.6; } return lowpass(highpass(b, 900), 6000).map((x) => x * v); },
  hat: (v, open) => { const n = Math.round(RATE * (open ? 0.42 : 0.07)), b = new Float32Array(n); for (let i = 0; i < n; i++) { const t = i / RATE; let m = 0; for (const f of [3140, 4320, 5170, 6230, 7710, 8490]) m += Math.sign(Math.sin(TAU * f * t)); b[i] = (m / 6 * 0.6 + noise() * 0.5) * Math.exp(-t * (open ? 7 : 55)); } return highpass(highpass(b, 6500), 7000).map((x) => x * v * 0.55); },
  perc: (v, f = 520) => { const n = Math.round(RATE * 0.18), b = new Float32Array(n); for (let i = 0; i < n; i++) { const t = i / RATE; b[i] = Math.sin(TAU * f * t + 2 * Math.sin(TAU * f * 1.48 * t) * Math.exp(-t * 40)) * Math.exp(-t * 24); } return b.map((x) => x * v * 0.45); },
  crash: (v) => { const n = Math.round(RATE * 1.8), b = new Float32Array(n); for (let i = 0; i < n; i++) { const t = i / RATE; b[i] = noise() * Math.exp(-t * 2.2) * 0.5; } return highpass(b, 4200).map((x) => x * v); },
  riser: (len) => { const n = Math.round(RATE * len), b = new Float32Array(n); for (let i = 0; i < n; i++) { const t = i / n; b[i] = noise() * t * t * 0.35; } return highpass(b, 1500); },
};
// Drums that came later. They draw from a second source of noise, so the first one gives every older sound the samples it always gave.
let seed2 = 1, drawn2 = 0; const noise2 = () => { drawn2++; seed2 = (seed2 * 22695477 + 1) | 0; return seed2 / 2147483648; }, buf = (sec, f) => { const n = Math.round(RATE * sec), b = new Float32Array(n); for (let i = 0; i < n; i++) b[i] = f(i / RATE, i); return b; };
Object.assign(DRUM, {
  rim: (v) => highpass(buf(0.09, (t, i) => (Math.sin(TAU * 1720 * t) * 0.6 + Math.sin(TAU * 510 * t) * 0.5) * Math.exp(-t * 70) + (i < 90 ? noise2() * 0.5 * (1 - i / 90) : 0)), 300).map((x) => x * v * 0.7),
  tom: (v, f = 110) => { let p = 0; return buf(0.5, (t) => { p += (TAU * f * (1 + 0.7 * Math.exp(-t * 28))) / RATE; return sat(Math.sin(p) * Math.exp(-t * 8.5) * 1.2, 1.3) + noise2() * 0.12 * Math.exp(-t * 60); }).map((x) => x * v * 0.8); },
  ride: (v) => highpass(buf(1.1, (t) => { let m = 0; for (const f of [2960, 4180, 5390, 6760, 8140, 9530]) m += Math.sign(Math.sin(TAU * f * t)); return (m / 6) * 0.35 * Math.exp(-t * 3.6) + Math.sin(TAU * 3450 * t) * 0.25 * Math.exp(-t * 9) + noise2() * 0.12 * Math.exp(-t * 5); }), 3800).map((x) => x * v * 0.5),
  cowbell: (v) => lowpass(highpass(buf(0.35, (t) => (Math.sign(Math.sin(TAU * 540 * t)) + Math.sign(Math.sin(TAU * 811 * t))) * 0.3 * (Math.exp(-t * 11) + 0.6 * Math.exp(-t * 60))), 400), 5200).map((x) => x * v * 0.7),
  conga: (v, f = 215) => { let p = 0; return buf(0.3, (t, i) => { p += (TAU * f * (1 + 0.25 * Math.exp(-t * 45))) / RATE; return Math.sin(p) * Math.exp(-t * 15) + (i < 180 ? noise2() * 0.35 * (1 - i / 180) : 0); }).map((x) => x * v * 0.6); },
  clave: (v) => buf(0.07, (t) => Math.sin(TAU * 2480 * t) * Math.exp(-t * 55)).map((x) => x * v * 0.55),
  shaker: (v) => highpass(buf(0.1, (t) => noise2() * Math.min(1, t / 0.012) * Math.exp(-t * 34)), 5200).map((x) => x * v * 0.4),
});
// Voices. Each returns one note as a buffer.
const VOICE = {
  sub808: (f, len, v, glide) => { const n = Math.round(RATE * (len + 0.25)), b = new Float32Array(n); let p = 0; for (let i = 0; i < n; i++) { const t = i / RATE, g = glide ? glide + (f - glide) * Math.min(1, t / 0.06) : f; p += TAU * g / RATE; b[i] = sat(Math.sin(p) * 1.4, 1.8) * env(t, 0.004, 0.1, 0.8, 0.12, len) * (1 - 0.35 * Math.min(1, t / 1.6)); } return lowpass(b, 900).map((x) => x * v); },
  pluckbass: (f, len, v) => { const n = Math.round(RATE * (len + 0.12)), b = new Float32Array(n); let p = 0; for (let i = 0; i < n; i++) { const t = i / RATE; p += f / RATE; const saw = 2 * (p % 1) - 1; b[i] = (saw * 0.6 + Math.sin(TAU * p) * 0.8) * env(t, 0.003, 0.18, 0.55, 0.08, len); } return lowpass(b, 1100).map((x) => x * v * 0.8); },
  acid: (f, len, v) => { const n = Math.round(RATE * (len + 0.05)), b = new Float32Array(n); let p = 0, y1 = 0, y2 = 0; for (let i = 0; i < n; i++) { const t = i / RATE; p += f / RATE; const saw = 2 * (p % 1) - 1, cut = 300 + 2400 * Math.exp(-t * 14), k = 1 - Math.exp(-TAU * cut / RATE); y1 += k * (saw - y1 + 0.6 * (y1 - y2)); y2 += k * (y1 - y2); b[i] = y2 * env(t, 0.002, 0.1, 0.7, 0.03, len); } return b.map((x) => x * v * 1.3); },
  epiano: (f, len, v) => { const n = Math.round(RATE * (len + 0.6)), b = new Float32Array(n); for (let i = 0; i < n; i++) { const t = i / RATE; b[i] = Math.sin(TAU * f * t + 1.6 * Math.exp(-t * 6) * Math.sin(TAU * f * 14 * t) * 0.2 + Math.exp(-t * 3) * Math.sin(TAU * f * t)) * Math.exp(-t * 1.8) * env(t, 0.003, 0.4, 0.8, 0.5, len); } return b.map((x) => x * v * 0.5); },
  pad: (f, len, v) => { const n = Math.round(RATE * (len + 0.9)), b = new Float32Array(n), ph = [0, 0, 0]; for (let i = 0; i < n; i++) { const t = i / RATE; let s = 0; [0.996, 1, 1.004].forEach((d, k) => { ph[k] += f * d / RATE; s += 2 * (ph[k] % 1) - 1; }); b[i] = s / 3 * env(t, 0.45, 0.4, 0.85, 0.8, len); } return lowpass(lowpass(b, 1400), 1800).map((x) => x * v * 0.5); },
  pluck: (f, len, v) => { const per = Math.max(2, Math.round(RATE / f)), n = Math.round(RATE * Math.min(2.2, len + 1)), b = new Float32Array(n), ring = new Float32Array(per); for (let i = 0; i < per; i++) ring[i] = noise() * 0.8; let j = 0; for (let i = 0; i < n; i++) { const a = ring[j], c = ring[(j + 1) % per]; ring[j] = (a + c) * 0.4965; b[i] = a; j = (j + 1) % per; } return lowpass(b, 4000).map((x) => x * v * 0.8); },
  lead: (f, len, v) => { const n = Math.round(RATE * (len + 0.25)), b = new Float32Array(n); let p = 0; for (let i = 0; i < n; i++) { const t = i / RATE, vib = t > 0.25 ? 1 + 0.004 * Math.sin(TAU * 5.5 * t) : 1; p += f * vib / RATE; const sq = (p % 1) < 0.5 ? 1 : -1, saw = 2 * (p % 1) - 1; b[i] = (sq * 0.35 + saw * 0.35) * env(t, 0.012, 0.15, 0.7, 0.18, len); } return lowpass(b, 2600).map((x) => x * v * 0.55); },
  bell: (f, len, v) => { const n = Math.round(RATE * (len + 1.4)), b = new Float32Array(n); for (let i = 0; i < n; i++) { const t = i / RATE; b[i] = Math.sin(TAU * f * t + 2.2 * Math.exp(-t * 2) * Math.sin(TAU * f * 3.5 * t)) * Math.exp(-t * 2.4); } return b.map((x) => x * v * 0.45); },
  strings: (f, len, v) => { const n = Math.round(RATE * (len + 1)), b = new Float32Array(n), ph = [0, 0, 0, 0]; for (let i = 0; i < n; i++) { const t = i / RATE; let s = 0; [0.993, 0.998, 1.002, 1.007].forEach((d, k) => { ph[k] += f * d * (1 + 0.003 * Math.sin(TAU * (4.7 + k * 0.3) * t)) / RATE; s += 2 * (ph[k] % 1) - 1; }); b[i] = s / 4 * env(t, 0.35, 0.3, 0.9, 0.9, len); } return lowpass(lowpass(b, 2200), 2800).map((x) => x * v * 0.5); },
  flute: (f, len, v) => { const n = Math.round(RATE * (len + 0.2)), b = new Float32Array(n); let p = 0; for (let i = 0; i < n; i++) { const t = i / RATE; p += f * (1 + 0.005 * Math.sin(TAU * 5 * t) * Math.min(1, t * 3)) / RATE; b[i] = (Math.sin(TAU * p) + 0.15 * Math.sin(TAU * 2 * p) + noise() * 0.04) * env(t, 0.05, 0.1, 0.85, 0.15, len); } return b.map((x) => x * v * 0.5); },
};
// Instruments that came later.
let LFO = 4.67; // how often a wobbling sound wobbles: twice to the beat, set by the song being played
Object.assign(VOICE, {
  piano: (f, len, v) => { const B = 0.00035, bright = Math.min(1, 520 / f), n = Math.round(RATE * Math.min(4.5, len + 1.4)), b = new Float32Array(n), ks = []; for (let k = 1; k <= 7 && f * k < 9000; k++) ks.push([TAU * f * k * Math.sqrt(1 + B * k * k), (k === 1 ? 1 : 0.62 / k ** (1.25 - 0.35 * bright)), (1.1 + 0.55 * k) * (f / 220) ** 0.35]); for (let i = 0; i < n; i++) { const t = i / RATE; let s = 0; for (const [w, a, d] of ks) s += a * Math.sin(w * t) * Math.exp(-t * d) + a * 0.5 * Math.sin(w * 1.0011 * t) * Math.exp(-t * d * 0.8); b[i] = (s * Math.min(1, t / 0.004) + (i < 300 ? noise2() * 0.12 * (1 - i / 300) : 0)) * (t > len ? Math.exp(-(t - len) * 9) : 1); } return b.map((x) => x * v * 0.42); },
  organ: (f, len, v) => { const n = Math.round(RATE * (len + 0.08)), b = new Float32Array(n), dr = [[1, 1], [2, 0.7], [3, 0.5], [4, 0.36], [6, 0.2], [8, 0.12]].filter(([k]) => f * k < 8000); for (let i = 0; i < n; i++) { const t = i / RATE, vib = 1 + 0.0028 * Math.sin(TAU * 6.3 * t); let s = 0; for (const [k, a] of dr) s += a * Math.sin(TAU * f * k * vib * t); b[i] = (s / 2.6 + (i < 120 ? noise2() * 0.06 : 0)) * env(t, 0.006, 0.02, 0.95, 0.05, len); } return b.map((x) => x * v * 0.42); },
  guitar: (f, len, v, _g, kind = 'nylon') => { const per = Math.max(2, Math.round(RATE / f)), n = Math.round(RATE * Math.min(3.2, len + (kind === 'nylon' ? 0.9 : 1.6))), b = new Float32Array(n), ring = new Float32Array(per); for (let i = 0; i < per; i++) ring[i] = noise2(); lowpass(ring, kind === 'nylon' ? 2600 : 6200); const pick = Math.max(1, Math.round(per * 0.19)); for (let i = per - 1; i >= pick; i--) ring[i] -= ring[i - pick] * 0.55; /* where the string is plucked */ const keep = kind === 'nylon' ? 0.4962 : 0.4984; let j = 0; for (let i = 0; i < n; i++) { const a = ring[j], c = ring[(j + 1) % per]; ring[j] = (a + c) * keep; b[i] = a * (i / RATE > len ? Math.exp(-(i / RATE - len) * 14) : 1); j = (j + 1) % per; } return b.map((x) => x * v * (kind === 'nylon' ? 1.5 : 1.25)); },
  steel: (f, len, v) => VOICE.guitar(f, len, v, 0, 'steel'),
  dist: (f, len, v) => lowpass(highpass(VOICE.guitar(f, len + 0.4, 1, 0, 'steel').map((x) => sat(x * 9, 2.2)), 90), 3600).map((x) => x * v * 0.34),
  brass: (f, len, v) => { const n = Math.round(RATE * (len + 0.16)), b = new Float32Array(n); let p = 0, y1 = 0, y2 = 0; for (let i = 0; i < n; i++) { const t = i / RATE, vib = t > 0.3 ? 1 + 0.005 * Math.sin(TAU * 5.2 * t) : 1; p += (f * vib) / RATE; const saw = 2 * (p % 1) - 1, cut = 350 + 3100 * Math.min(1, t / 0.07) * (0.55 + 0.45 * Math.exp(-t * 2.5)), k = 1 - Math.exp((-TAU * cut) / RATE); y1 += k * (saw - y1); y2 += k * (y1 - y2); b[i] = y2 * env(t, 0.035, 0.1, 0.85, 0.12, len); } return b.map((x) => x * v * 0.75); },
  choir: (f, len, v) => { const n = Math.round(RATE * (len + 0.7)), b = new Float32Array(n), ph = [0, 0, 0], st = [[730, 0, 0], [1090, 0, 0], [2440, 0, 0]]; for (let i = 0; i < n; i++) { const t = i / RATE; let s = 0; [0.994, 1, 1.006].forEach((d, k) => { ph[k] += (f * d * (1 + 0.004 * Math.sin(TAU * (4.8 + k * 0.4) * t))) / RATE; s += 2 * (ph[k] % 1) - 1; }); s /= 3; let o = 0; for (const z of st) { const w = (TAU * z[0]) / RATE, q = 0.06; z[1] += w * z[2]; z[2] += w * (s - z[1] - q * 14 * z[2]) ; o += z[2] * q * 9; } b[i] = o * env(t, 0.22, 0.3, 0.9, 0.6, len); } return lowpass(b, 5200).map((x) => x * v * 0.5); },
  supersaw: (f, len, v) => { const n = Math.round(RATE * (len + 0.3)), b = new Float32Array(n), dt = [-0.11, -0.065, -0.02, 0, 0.02, 0.065, 0.11].map((c) => 2 ** (c / 12)), ph = dt.map((_, k) => k * 0.137); for (let i = 0; i < n; i++) { const t = i / RATE; let s = 0; for (let k = 0; k < 7; k++) { ph[k] += (f * dt[k]) / RATE; s += 2 * (ph[k] % 1) - 1; } b[i] = (s / 4.2) * env(t, 0.008, 0.2, 0.8, 0.28, len); } return lowpass(b, 6200).map((x) => x * v * 0.4); },
  clav: (f, len, v) => { const n = Math.round(RATE * (Math.min(len, 0.5) + 0.1)), b = new Float32Array(n); let p = 0; for (let i = 0; i < n; i++) { const t = i / RATE; p += f / RATE; b[i] = ((p % 1) < 0.23 ? 1 : -0.3) * Math.exp(-t * 7) * Math.min(1, t / 0.002) * (t > len ? Math.exp(-(t - len) * 40) : 1); } return lowpass(highpass(b, 320), 4800).map((x) => x * v * 0.7); },
  logdrum: (f, len, v) => { const n = Math.round(RATE * (Math.min(len, 0.6) + 0.3)), b = new Float32Array(n); let p = 0; for (let i = 0; i < n; i++) { const t = i / RATE; p += (TAU * f * (1 + 0.55 * Math.exp(-t * 34))) / RATE; b[i] = sat((Math.sin(p) + 0.38 * Math.sin(2 * p) * Math.exp(-t * 12)) * Math.exp(-t * 5.2) * 1.5, 1.5); } return lowpass(b, 1600).map((x) => x * v * 0.9); },
  cowbell: (f, len, v) => lowpass(highpass(buf(Math.min(0.6, len + 0.3), (t) => (Math.sign(Math.sin(TAU * f * t)) + Math.sign(Math.sin(TAU * f * 1.504 * t))) * 0.3 * (Math.exp(-t * 8) + 0.5 * Math.exp(-t * 50))), 380), 5000).map((x) => x * v * 0.75),
  wobble: (f, len, v) => { const n = Math.round(RATE * (len + 0.06)), b = new Float32Array(n); let p = 0, y1 = 0, y2 = 0; for (let i = 0; i < n; i++) { const t = i / RATE; p += f / RATE; const src = (2 * (p % 1) - 1) * 0.7 + ((p * 0.5) % 1 < 0.5 ? 0.5 : -0.5), cut = 160 + 2300 * (0.5 - 0.5 * Math.cos(TAU * LFO * t)) ** 1.6, k = 1 - Math.exp((-TAU * cut) / RATE); y1 += k * (src - y1 + 0.5 * (y1 - y2)); y2 += k * (y1 - y2); b[i] = sat(y2 * 2.2, 1.6) * env(t, 0.004, 0.05, 0.9, 0.04, len); } return b.map((x) => x * v * 0.8); },
  upright: (f, len, v) => buf(Math.min(2.2, len + 0.5), (t, i) => (Math.sin(TAU * f * t) + 0.5 * Math.sin(TAU * 2 * f * t) * Math.exp(-t * 7) + 0.22 * Math.sin(TAU * 3 * f * t) * Math.exp(-t * 13)) * Math.min(1, t / 0.006) * Math.exp(-t * 2.3) * (t > len ? Math.exp(-(t - len) * 10) : 1) + (i < 200 ? noise2() * 0.1 * (1 - i / 200) : 0)).map((x) => x * v * 0.9),
  marimba: (f, len, v) => buf(Math.min(1.2, len + 0.5), (t) => Math.sin(TAU * f * t) * Math.exp(-t * 6.5) + 0.3 * Math.sin(TAU * 4 * f * t) * Math.exp(-t * 19) + 0.1 * Math.sin(TAU * 9.9 * f * t) * Math.exp(-t * 42)).map((x) => x * v * 0.6),
});
// Instruments that are recordings (band.js). Each names the synthesized voice that plays in its place where the recordings cannot be
// unpacked, the level at which it is as loud as that voice (measured over a phrase: train/band-levels.mjs), and, for those that are
// struck or plucked hard, how high the first instant of a note may stand (a recorded pluck peaks far above its body; it is rounded off
// there, as a limiter on that instrument would).
export const RECORDED = { uprightpiano: ['piano', 3.76, 1.6], doublebass: ['upright', 5.8, 1.5], harp: ['guitar', 2.46, 1.6], cleanguitar: ['steel', 2.54, 0], overdriven: ['dist', 0.38, 0], violins: ['strings', 0.93, 0], cellos: ['strings', 0.97, 0], sections: ['strings', 1, 0], trumpet: ['brass', 2.85, 0], concertflute: ['flute', 2.95, 0] };
// What is played from the recordings for each: the string sections share one name (cellos below the violins' lowest string, violins
// from there), and the overdriven guitar is the clean one driven hard.
const takenFor = (name) => (name === 'sections' ? ['violins', 'cellos'] : name === 'overdriven' ? ['cleanguitar'] : [name]);
for (const [name, [synth, level, knee]] of Object.entries(RECORDED)) VOICE[name] = name === 'overdriven'
  ? (f, len, v, glide) => { const x = sampled('cleanguitar', f, len + 0.4, 1); return x ? lowpass(highpass(x.map((q) => sat(q * 18, 2.2)), 90), 3600).map((q) => q * v * level) : VOICE[synth](f, len, v, glide); }
  : name === 'sections' ? (f, len, v, glide) => VOICE[f < 196 ? 'cellos' : 'violins'](f, len, v, glide)
  : (f, len, v, glide) => { const x = sampled(name, f, len, level); if (!x) return VOICE[synth](f, len, v, glide); if (knee) for (let i = 0; i < x.length; i++) x[i] = v * knee * Math.tanh(x[i] / knee); else for (let i = 0; i < x.length; i++) x[i] *= v; return x; };
export const VOICES_OF_THE_BAND = Object.keys(VOICE), noteOf = (voice, f, len, v = 1) => VOICE[voice](f, len, v, 0), drumOf = (name, ...a) => DRUM[name](...a);
// The sound of each style: which voices, how much swing, how wet.
export const KIT = {
  trap: { kick: 'deep', snare: 'clap', bass: 'sub808', keys: 'bell', lead: 'pluck', pad: 'pad', swing: 0, room: 0.18, glide: true },
  drill: { kick: 'deep', snare: 'snare', bass: 'sub808', keys: 'strings', lead: 'bell', pad: 'strings', swing: 0, room: 0.2, glide: true },
  boombap: { kick: 'punch', snare: 'snare', bass: 'pluckbass', keys: 'epiano', lead: 'flute', pad: 'strings', swing: 0.14, room: 0.22, dust: true },
  lofi: { kick: 'punch', snare: 'snare', bass: 'pluckbass', keys: 'epiano', lead: 'bell', pad: 'pad', swing: 0.2, room: 0.3, dust: true, muffle: 5200 },
  rnb: { kick: 'punch', snare: 'clap', bass: 'sub808', keys: 'epiano', lead: 'flute', pad: 'pad', swing: 0.08, room: 0.28 },
  house: { kick: 'punch', snare: 'clap', bass: 'pluckbass', keys: 'epiano', lead: 'pluck', pad: 'pad', swing: 0.06, room: 0.25, pump: true },
  techno: { kick: 'punch', snare: 'clap', bass: 'acid', keys: 'pad', lead: 'bell', pad: 'pad', swing: 0, room: 0.3, pump: true },
  afrobeat: { kick: 'punch', snare: 'tight', bass: 'pluckbass', keys: 'pluck', lead: 'flute', pad: 'epiano', swing: 0.1, room: 0.2 },
  pop: { kick: 'punch', snare: 'clap', bass: 'pluckbass', keys: 'pluck', lead: 'lead', pad: 'pad', swing: 0, room: 0.22 },
  ambient: { kick: 'deep', snare: 'snare', bass: 'pad', keys: 'bell', lead: 'flute', pad: 'strings', swing: 0, room: 0.55 },
  cinematic: { kick: 'deep', snare: 'snare', bass: 'strings', keys: 'strings', lead: 'bell', pad: 'strings', swing: 0, room: 0.5 },
  reggaeton: { kick: 'punch', snare: 'tight', bass: 'sub808', keys: 'pluck', lead: 'lead', pad: 'pad', swing: 0.04, room: 0.2 },
  synthwave: { kick: 'punch', snare: 'snare', bass: 'pluckbass', keys: 'lead', lead: 'lead', pad: 'pad', swing: 0, room: 0.35 },
};
// Room: a small Schroeder reverb, the same on every machine.
export function room(bus, wet) {
  if (!wet) return; const combs = [1557, 1617, 1491, 1422, 1277, 1356], all = [225, 556, 441], n = bus.L.length;
  for (const [side, off] of [['L', 0], ['R', 23]]) { const x = bus[side], y = new Float32Array(n); for (const c of combs) { const d = c + off, buf = new Float32Array(d); let j = 0, low = 0; for (let i = 0; i < n; i++) { const o = buf[j]; low = o * 0.8 + low * 0.2; buf[j] = x[i] * 0.015 + low * 0.84; y[i] += o; j = (j + 1) % d; } }
    for (const a of all) { const d = a + off, buf = new Float32Array(d); let j = 0; for (let i = 0; i < n; i++) { const o = buf[j], v = y[i] + o * 0.5; buf[j] = v; y[i] = o - v * 0.5; j = (j + 1) % d; } }
    for (let i = 0; i < n; i++) x[i] += y[i] * wet; }
}
// The stems of a song: every kind of sound by itself. The four parts older requests name are groups of them.
export const STEMS = ['kick', 'snare', 'clap', 'hats', 'percussion', 'cymbals', 'bass', 'pad', 'keys', 'lead', 'second'];
export const GROUP = { drums: ['kick', 'snare', 'clap', 'hats', 'percussion', 'cymbals'], bass: ['bass'], keys: ['pad', 'keys'], lead: ['lead', 'second'] };
const DRUM_STEM = { K: 'kick', S: 'snare', C: 'clap', H: 'hats', O: 'hats', R: 'hats', P: 'percussion', M: 'percussion', T: 'percussion', U: 'percussion', B: 'percussion', G: 'percussion', V: 'percussion', A: 'percussion', X: 'cymbals', D: 'cymbals' };
// A bar of any length, in sixteenths, and how its beats are grouped: { name, steps, groups }.
export const METRES = { '4/4': { steps: 16, groups: [4, 4, 4, 4] }, '3/4': { steps: 12, groups: [4, 4, 4] }, '6/8': { steps: 12, groups: [6, 6] }, '12/8': { steps: 24, groups: [6, 6, 6, 6] }, '2/4': { steps: 8, groups: [4, 4] }, '5/4': { steps: 20, groups: [4, 4, 4, 4, 4] }, '7/8': { steps: 14, groups: [4, 4, 6] } };
export const metreOf = (song) => (song.metre && METRES[song.metre] ? { name: song.metre, ...METRES[song.metre] } : { name: '4/4', ...METRES['4/4'] });
// The voices that draw noise when they play (a plucked string starts as noise): found once by playing each, and how much each note of
// theirs draws is kept as it is found.
const COUNT = new Map(), DRAWS = new Set(); { const keep = [seed, seed2, drawn, drawn2]; for (const name of Object.keys(VOICE)) { if (RECORDED[name]) continue; /* a recording draws no noise; where it cannot play, the song is given the voice that stands in for it by name (render) */ const from = drawn + drawn2; VOICE[name](220, 0.05, 0.1, 0); if (drawn + drawn2 !== from) DRAWS.add(name); } [seed, seed2, drawn, drawn2] = keep; }
// A song that asks for the recorded band (band: 'recorded', as every song written from now on does) has the recordings play where the
// style names an instrument there is a recording of, and a recorded drum kit in the styles a drummer plays. A song without that word is
// played as it always was; one that says 'synth' is played by the synthesizer alone.
const REAL = { piano: 'uprightpiano', upright: 'doublebass', strings: 'sections', brass: 'trumpet', flute: 'concertflute', steel: 'cleanguitar', dist: 'overdriven' }, PLAYED = ['bass', 'keys', 'lead', 'pad', 'second'];
export const DRUMMER = ['jazz', 'blues', 'rock', 'metal', 'punk', 'indie', 'country', 'folk', 'soul', 'funk', 'gospel', 'reggae', 'bossa', 'salsa', 'disco', 'waltz', 'orchestral', 'children', 'christmas', 'jpop'];
export const kitOf = (song) => { const K = { ...(KIT[song.style] || KIT.pop), ...(song.sounds || {}) }; if (song.band === 'recorded') { for (const p of PLAYED) if (REAL[K[p]]) K[p] = REAL[K[p]]; if (K.kit === undefined && DRUMMER.includes(song.style)) K.kit = 'acoustic'; } else if (song.band === 'synth') { for (const p of PLAYED) if (RECORDED[K[p]]) K[p] = RECORDED[K[p]][0]; K.kit = undefined; } return K; };
// The drums of the recorded kit and how loud each is set. Kick, snare, toms, rim and crash as loud as the drum the synthesizer makes in
// their place (train/band-levels.mjs); the hats and the ride as a drummer's sit against the snare (12, 10 and 10 dB under it), since the
// synthesizer's are thin ticks no kit sounds like. A hit is rounded off at its peak, as on a drum bus.
const HITS = { K: ['kick', 2.09], S: ['snare', 1.55], H: ['hat', 0.4], O: ['open', 0.3], X: ['crash', 0.25], M: ['rim', 0.88], T: ['tomlo', 1.6], U: ['tomhi', 2.4], D: ['ride', 0.41] };
// The same, with what cannot be played here given back to the synthesizer: { K, band: the recordings that play }.
// SOUNDS OF YOUR OWN (song.own): one hit of a drum of yours plays that drum, one note of an instrument of yours plays that part,
// each as loud as what it takes the place of. { kick: { file }, bass: { file, hz } ... }; a file that is gone is left to the band.
const OWN_DRUM = { kick: 'K', snare: 'S', clap: 'C', hat: 'H', open: 'O', crash: 'X', perc: 'P', rim: 'M', tomlo: 'T', tomhi: 'U', ride: 'D' };
export const OWN_NAMES = [...Object.keys(OWN_DRUM), ...PLAYED];
const NOTE_AT = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }, hzNamed = (n) => { const m = String(n || '').trim().match(/^([A-Ga-g])(#|b)?(-?\d)$/); return m ? hz(NOTE_AT[m[1].toUpperCase()] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0) + (Number(m[3]) + 1) * 12) : 0; };
// What a request says about them, checked and read once: { name: { file, hz? } }, or null. A name that is no drum and no part, a file
// that is not there, a note that cannot be heard are said.
export function ownAsked(given) { if (!given || typeof given !== 'object') return null; const out = {}, bad = (m) => { throw Object.assign(new Error(m), { status: 400 }); };
  for (const [name, o] of Object.entries(given)) { if (o === null || o === undefined || o === '') continue; if (!OWN_NAMES.includes(name)) bad(`A sound of your own plays one of: ${OWN_NAMES.join(', ')}.`); const file = typeof o === 'string' ? o : o.file, said = typeof o === 'object' ? (Number(o.hz) > 0 ? Number(o.hz) : o.note ? hzNamed(o.note) : 0) : 0; if (typeof o === 'object' && o.note && !said) bad(`A note is said as "A2" or "F#3"; not "${String(o.note).slice(0, 12)}".`); if (said && (said < 20 || said > 5000)) bad('That note is outside what can be played.');
    ownSound(file, { pitched: PLAYED.includes(name), hz: said, what: name + ' sound' }); out[name] = said ? { file, hz: +said.toFixed(3) } : { file }; }
  return Object.keys(out).length ? out : null; }
const phraseLoud = (bufs, gap) => { const n = Math.round(RATE * (gap * bufs.length + 2)), x = new Float32Array(n); bufs.forEach((b, k) => { const a = Math.round(k * gap * RATE); for (let i = 0; i < b.length && a + i < n; i++) x[a + i] += b[i]; }); return loudness([x], RATE).integrated; };
const OWN_PHRASE = { bass: [[36, 40, 43, 45, 48], 0.5], keys: [[60, 64, 67, 72], 0.6], lead: [[72, 76, 79, 84], 0.5], second: [[72, 76, 79, 84], 0.5], pad: [[48, 55, 60, 64], 1.5] }, OWN_LEVEL = new WeakMap();
// How loud a sound of yours is played: as loud as what it takes the place of, a phrase of each set side by side. The hats sit 12 dB
// under the snare and an open hat 8.5 (the synthesizer's hats are thin ticks to measure by). The noise the drums are made of is put
// back as it was, so that measuring changes no song.
function ownLevel(sound, name, K) { const ref = OWN_DRUM[name] ? `${name}:${K.kick}:${K.snare}:${K.perc || ''}` : `${name}:${K[name] || ''}:${K.keys}`; let m = OWN_LEVEL.get(sound); if (!m) OWN_LEVEL.set(sound, (m = new Map())); if (m.has(ref)) return m.get(ref); const keep = [seed, seed2, drawn, drawn2]; let level = 1;
  try { if (OWN_DRUM[name]) { const k = OWN_DRUM[name], snare = () => (K.snare === 'clap' ? DRUM.clap(0.9) : DRUM.snare(0.85, K.snare)), of = { K: () => DRUM.kick(1, K.kick), S: snare, C: () => DRUM.clap(0.6), H: snare, O: snare, X: () => DRUM.crash(0.5), P: () => DRUM.perc(1, K.perc || 520), M: () => DRUM.rim(1), T: () => DRUM.tom(1, 96), U: () => DRUM.tom(1, 150), D: () => DRUM.ride(1) }[k], twelve = (f) => Array.from({ length: 12 }, f); level = 10 ** ((phraseLoud(twelve(of), 0.5) - (k === 'H' ? 12 : k === 'O' ? 8.5 : 0) - phraseLoud(twelve(() => ownHit(sound, 1)), 0.5)) / 20); }
    else { const [keys, len] = OWN_PHRASE[name], voice = K[name] || (K.keys === 'pluck' ? 'bell' : 'pluck'); level = 10 ** ((phraseLoud(keys.map((q) => VOICE[voice](hz(q), len, 1, 0)), len + 0.2) - phraseLoud(keys.map((q) => ownNote(sound, hz(q), len, 1)), len + 0.2)) / 20); } } finally { [seed, seed2, drawn, drawn2] = keep; }
  level = Math.min(20, Math.max(0.02, Number.isFinite(level) ? level : 1)); m.set(ref, level); return level; }
function playable(song) { const K = kitOf(song), band = []; for (const p of PLAYED) if (RECORDED[K[p]]) { if (!takenFor(K[p]).every(recorded)) K[p] = RECORDED[K[p]][0]; else if (!(p === 'pad' && K.nopad) && !band.includes(K[p])) band.push(K[p]); } if (K.kit === 'acoustic') { if (recorded('kit')) band.push('kit'); else K.kit = undefined; }
  const own = {}; for (const [name, o] of Object.entries(song.own || {})) { if (!OWN_NAMES.includes(name) || !o || !o.file) continue; try { const sound = ownSound(o.file, { pitched: PLAYED.includes(name), hz: o.hz, what: name + ' sound' }); own[name] = { sound, level: ownLevel(sound, name, K) }; } catch { /* the file is gone or cannot be read any more: the band's own plays */ } }
  for (const p of PLAYED) if (own[p]) { K[p] = 'own:' + p; if (p === 'pad') K.nopad = false; const i = band.indexOf(kitOf(song)[p]); if (i >= 0 && !PLAYED.some((q) => q !== p && !own[q] && K[q] === band[i])) band.splice(i, 1); }
  return { K, band, own }; }
export const recordedIn = (song) => playable(song).band, ownIn = (song) => Object.keys(playable(song).own);
// When every step of a song sounds. A swing moves each second sixteenth later; a shuffle moves the second half of every beat later, as
// far as the third of three (0.67), and everything between with it. `at` takes steps counted from a bar's start, also in fractions.
export function gridOf(song) { const K = kitOf(song), M = metreOf(song), sixteenth = 60 / song.bpm / 4, bar = sixteenth * M.steps, compound = M.groups[0] === 6, sh = compound ? 0 : K.shuffle || 0, warp = (step) => { if (!sh) return step; const beat = Math.floor(step / 4), pos = step - beat * 4; return beat * 4 + (pos < 2 ? (pos * (2 + sh)) / 2 : 2 + sh + ((pos - 2) * (2 - sh)) / 2); }; return { K, M, steps: M.steps, sixteenth, bar, compound, warp, T: (barNo, step) => barNo * bar + warp(step) * sixteenth + (step % 2 && !compound ? K.swing * sixteenth : 0) }; }
// Puts a song together from what the model wrote. plan: bpm, key, kit, sections with which parts play.
// opt.only = parts or stems (['drums'], ['kick', 'bass'] ...) renders those alone, a part being all its stems ('keys' is the keys and the
// pad); opt.stems = stems by their own names, nothing else (['keys'] is the keys without the pad); opt.gain uses the full mix's level so
// stems add up to it;
// opt.dry leaves the fades and the limiter of the master off, for a desk that mixes the stems itself.
export function render(song, opt = {}) {
  const want = opt.stems ? new Set(opt.stems) : opt.only ? new Set(opt.only.flatMap((p) => GROUP[p] || [p])) : null, off = new Set((song.mute || []).flatMap((p) => GROUP[p] || [p]));
  const on = (stem) => (!want || want.has(stem)) && !off.has(stem); // a stem can be left out of the whole song, or of one section (below)
  const { bpm, key, style, sections } = song, { K, band, own } = playable(song), M = metreOf(song), MINE = Object.fromEntries(PLAYED.filter((p) => own[p]).map((p) => ['own:' + p, (f, len, v) => ownNote(own[p].sound, f, len, v * own[p].level)])), steps = M.steps, sixteenth = 60 / bpm / 4, bar = sixteenth * steps, total = sections.reduce((s, x) => s + x.bars, 0), n = Math.ceil((total * bar + 3) * RATE);
  const bus = { L: new Float32Array(n), R: new Float32Array(n) }, keys = { L: new Float32Array(n), R: new Float32Array(n) }, drum = {}, kicks = []; seed = song.seed | 0 || 7; seed2 = (song.seed | 0 || 7) ^ 0x5bd1e995; LFO = (bpm / 60) * 2;
  const { T } = gridOf(song);
  for (const [k, f] of [['K', () => DRUM.kick(1, K.kick)], ['S', () => (K.snare === 'clap' ? DRUM.clap(0.9) : DRUM.snare(0.85, K.snare))], ['C', () => DRUM.clap(0.6)], ['H', () => DRUM.hat(1, false)], ['O', () => DRUM.hat(0.8, true)], ['P', () => DRUM.perc(1, K.perc || (style === 'afrobeat' ? 720 : 520))], ['X', () => DRUM.crash(0.5)]]) drum[k] = f();
  const later = { M: () => DRUM.rim(1), T: () => DRUM.tom(1, 96), U: () => DRUM.tom(1, 150), D: () => DRUM.ride(1), B: () => DRUM.cowbell(1), G: () => DRUM.conga(1), V: () => DRUM.clave(1), A: () => DRUM.shaker(1) };
  // A recorded kit has more than one take of a drum: they take turns, hit after hit, so that two hits in a row are not one recording.
  // The turn is counted for every hit written, played or not, so that a stem alone gets the takes it has in the whole song.
  const takes = {}, turn = {}; if (K.kit === 'acoustic') for (const [k, [name, level]] of Object.entries(HITS)) { if (k === 'S' && K.snare === 'clap') continue; const n = takesOf(name); if (n) takes[k] = Array.from({ length: n }, (_, i) => struck(name, level, i).map((q) => 1.3 * Math.tanh(q / 1.3))); }
  for (const [name, k] of Object.entries(OWN_DRUM)) if (own[name]) takes[k] = [ownHit(own[name].sound, own[name].level)]; /* a drum of your own: one take, every time */
  const hit = (k) => { if (takes[k]) { turn[k] = (turn[k] ?? -1) + 1; return takes[k][turn[k] % takes[k].length]; } return drum[k] || (later[k] ? (drum[k] = later[k]()) : null); };
  const PAN = { H: 0.18, O: 0.25, P: -0.3, M: -0.2, T: -0.25, U: 0.25, D: 0.3, B: -0.35, G: 0.3, V: -0.4, A: 0.35 }, fillFrom = steps - 4;
  // Where the chords are struck in a bar of this length: what the style asks for in four-four, the starts of the beats otherwise.
  const starts = M.groups.reduce((a, g) => [...a, a.length ? a[a.length - 1] + M.groups[a.length - 1] : 0], []), strike = (voice) => (K.hits && steps === 16 ? K.hits : steps === 16 ? (voice === 'pluck' || voice === 'bell' || voice === 'harp' ? [0, 3, 6, 10, 12] : voice === 'lead' ? [0, 4, 8, 12] : [0, 8]) : voice === 'pluck' || voice === 'bell' || K.arp ? Array.from({ length: steps / 2 }, (_, i) => i * 2) : starts);
  // A note is played into its bus when its stem is wanted. When a stem is played alone, the notes of the others are not, but the noise
  // they would have drawn is passed over, so that a plucked string or a riser sounds exactly as it does in the whole song and the
  // stems add up to it. (How much noise a note draws is found by playing it once.)
  const alone = (stem) => want && !off.has(stem), pass = (n, m = 0) => { for (let i = 0; i < n; i++) seed = (seed * 1664525 + 1013904223) | 0; for (let i = 0; i < m; i++) seed2 = (seed2 * 22695477 + 1) | 0; drawn += n; drawn2 += m; };
  const put = (stem, to, when, name, f, len, v, gain, pan, glide) => { if (on(stem)) return add(to, when, (MINE[name] || VOICE[name])(f, len, v, glide), gain, pan); if (!alone(stem) || !DRAWS.has(name)) return; const id = `${name}:${f.toFixed(4)}:${len.toFixed(5)}`, n = COUNT.get(id); if (n === undefined) { const from = drawn, from2 = drawn2; VOICE[name](f, len, v, glide); COUNT.set(id, [drawn - from, drawn2 - from2]); } else pass(n[0], n[1]); };
  let at = 0;
  for (const sec of sections) {
    for (let b = 0; b < sec.bars; b++) {
      const bn = at + b, two = b % 2, chord = sec.chords ? sec.chords[b % sec.chords.length] : song.chords[(b + (sec.shift || 0)) % song.chords.length], root = key + chord.root, last = b === sec.bars - 1;
      if (sec.drums) { const line = sec.drums[two] || []; for (const d of line) { const k = d[0] === 'R' ? 'H' : d[0], s = +d.slice(1), roll = d[0] === 'R', v = k === 'H' ? 0.55 + 0.25 * ((s + 1) % 2) : k === 'A' ? 0.6 + 0.3 * ((s + 1) % 2) : 1, dr = on(DRUM_STEM[d[0]] || 'percussion'), b0 = hit(k); if (!b0 || s >= steps) continue; if (last && sec.fill && s >= fillFrom && k !== 'K') continue; dr && add(bus, T(bn, s), b0, v * (sec.soft ? 0.6 : 1), PAN[k] || 0); if (roll) for (const r of [1, 2]) { const again = hit('H'); dr && add(bus, T(bn, s) + r * sixteenth / 3, again, 0.4, 0.18); } if (k === 'K') kicks.push(T(bn, s)); }
        if (last && sec.fill) for (let s = fillFrom; s < steps; s++) { const roll = hit('S'); on('snare') && add(bus, T(bn, s), roll, 0.35 + (s - fillFrom) * 0.15, 0); } }
      if (b === 0 && sec.crash) { const crash = hit('X'); on('cymbals') && add(bus, T(bn, 0), crash, 0.7, 0.1); }
      if (sec.pad && !K.nopad) for (const nt of chord.notes) put('pad', keys, T(bn, 0), K.pad, hz(root + 48 + nt), bar * 0.98, 0.18, 1, (nt % 2) * 0.3 - 0.15);
      if (sec.keys) { const hits = strike(K.keys), notes = K.power ? [0, 7, 12] : chord.notes, low = K.power ? 48 : 60, held = sixteenth * (K.hold || (hits.length > 2 ? 2.5 : 7)); hits.forEach((s, h) => { if (K.arp) { const nt = notes[h % notes.length] + (Math.floor(h / notes.length) % 2 ? 12 : 0); put('keys', keys, T(bn, s), K.keys, hz(root + low + nt), held, 0.16, 1, h % 2 ? 0.25 : -0.25); } else notes.forEach((nt, q) => put('keys', keys, T(bn, s) + (K.strum ? q * K.strum : 0), K.keys, hz(root + low + nt), held, K.power ? 0.13 : 0.1, 1, nt % 2 ? 0.25 : -0.25)); }); }
      if (sec.bass) { let prev = null; for (const [s, i, l] of (sec.ownBass || song.bass)[two] || []) { if (s >= steps) continue; const f = hz(root + 36 + i), len = Math.min(l, steps - s) * sixteenth; put('bass', bus, T(bn, s), K.bass, f, len, 0.75, 1, 0, K.glide && prev && prev !== f ? prev : 0); prev = f; } }
      if (sec.lead) for (const [s, p, l] of (sec.ownMelody || song.melody)[(b + (sec.shift || 0)) % (sec.ownMelody || song.melody).length] || []) { if (s >= steps) continue; const sc = song.scale, note = key + 72 + sc[p % 7] + 12 * Math.floor(p / 7) - (p > 9 ? 12 : 0); put('lead', keys, T(bn, s), K.lead, hz(note), l * sixteenth * 0.92, 0.32, sec.quiet ?? 1, 0.08); if (sec.double) put('second', keys, T(bn, s) + 0.012, K.second || (K.keys === 'pluck' ? 'bell' : 'pluck'), hz(note + 12), l * sixteenth * 0.9, 0.12, 1, -0.2); }
      if (last && sec.rise) { if (on('cymbals')) add(bus, T(bn, 0), DRUM.riser(bar), 0.6, 0); else if (alone('cymbals')) pass(Math.round(RATE * bar)); }
    }
    at += sec.bars;
  }
  room(keys, K.room); if (K.muffle) for (const b of [keys.L, keys.R]) lowpass(b, K.muffle);
  // The kick gets room: everything else ducks a little when it hits.
  const duck = new Float32Array(n).fill(1); if (K.pump || ['trap', 'drill', 'rnb'].includes(song.base || style)) for (const t of kicks) { const a = Math.round(t * RATE), deep = K.pump ? 0.55 : 0.25; for (let i = 0; i < RATE * 0.25 && a + i < n; i++) duck[a + i] = Math.min(duck[a + i], 1 - deep * Math.exp(-i / RATE / 0.07)); }
  for (let i = 0; i < n; i++) { bus.L[i] += keys.L[i] * duck[i]; bus.R[i] += keys.R[i] * duck[i]; }
  room(bus, K.room * 0.25); if (K.dust && (!want || want.has('percussion'))) /* the crackle of a record belongs to the percussion when the stems are apart */ for (let i = 0; i < n; i++) { const c = noise() > 0.9993 ? noise() * 0.08 : 0, h = noise() * 0.004; bus.L[i] += c + h; bus.R[i] += c + h; }
  // Master: fade in and out, level to -1 dB with a gentle limiter.
  let peak = 0; if (!opt.dry) for (let i = 0; i < n; i++) { const f = Math.min(1, i / (RATE * 0.02), (n - i) / (RATE * 2.5)); bus.L[i] *= f; bus.R[i] *= f; } for (const x of [bus.L, bus.R]) for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(x[i]));
  let s2 = 0; for (let i = 0; i < n; i += 7) s2 += bus.L[i] ** 2; const loud = Math.sqrt(s2 / (n / 7)), g = opt.gain ?? Math.min(0.89 / (peak || 1) * 2.2, 0.2 / (loud || 1)); for (const x of [bus.L, bus.R]) for (let i = 0; i < n; i++) { const v = x[i] * g; x[i] = opt.dry || Math.abs(v) < 0.6 ? v : Math.sign(v) * (0.6 + 0.29 * Math.tanh((Math.abs(v) - 0.6) / 0.29)); }
  return { L: bus.L, R: bus.R, kicks, seconds: n / RATE, bar, gain: g, band, own: Object.keys(own) };
}
export function wav({ L, R }) {
  const n = L.length, b = Buffer.alloc(44 + n * 4); b.write('RIFF', 0); b.writeUInt32LE(36 + n * 4, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22); b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) { b.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(L[i] * 32767))), 44 + i * 4); b.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(R[i] * 32767))), 46 + i * 4); } return b;
}
