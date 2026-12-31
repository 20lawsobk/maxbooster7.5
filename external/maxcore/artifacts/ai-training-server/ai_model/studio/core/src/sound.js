// THE SOUND. A synthesizer of its own: every drum and every note is computed from sine waves and noise. Out comes a WAV file.
export const RATE = 44100;
const TAU = Math.PI * 2;
export const hz = (n) => 440 * 2 ** ((n - 69) / 12);
// Every instrument writes into a stereo bus: L and R are Float32Arrays.
const add = (bus, at, buf, gain = 1, pan = 0) => { const a = Math.round(at * RATE), l = gain * Math.cos((pan + 1) * Math.PI / 4) * 1.414, r = gain * Math.sin((pan + 1) * Math.PI / 4) * 1.414; for (let i = 0; i < buf.length; i++) { const j = a + i; if (j < 0 || j >= bus.L.length) continue; bus.L[j] += buf[i] * l; bus.R[j] += buf[i] * r; } };
const env = (t, a, d, s, rel, len) => (t < a ? t / a : t < a + d ? 1 - (1 - s) * ((t - a) / d) : t < len ? s : Math.max(0, s * (1 - (t - len) / rel)));
let seed = 1; const noise = () => { seed = (seed * 1664525 + 1013904223) | 0; return seed / 2147483648; };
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
// Puts a song together from what the model wrote. plan: bpm, key, kit, sections with which parts play.
// opt.only = ['drums', 'bass', 'keys', 'lead'] renders those parts alone (a stem); opt.gain uses the full mix's level so stems add up to it.
export function render(song, opt = {}) {
  const on = (part) => (!opt.only || opt.only.includes(part)) && !(song.mute || []).includes(part); // a part can be left out of the whole song, or of one section (below)
  const { bpm, key, style, sections } = song, K = KIT[style], sixteenth = 60 / bpm / 4, bar = sixteenth * 16, total = sections.reduce((s, x) => s + x.bars, 0), n = Math.ceil((total * bar + 3) * RATE);
  const bus = { L: new Float32Array(n), R: new Float32Array(n) }, keys = { L: new Float32Array(n), R: new Float32Array(n) }, drum = {}, kicks = []; seed = song.seed | 0 || 7;
  const T = (barNo, step) => barNo * bar + step * sixteenth + (step % 2 ? K.swing * sixteenth : 0);
  for (const [k, f] of [['K', () => DRUM.kick(1, K.kick)], ['S', () => (K.snare === 'clap' ? DRUM.clap(0.9) : DRUM.snare(0.85, K.snare))], ['C', () => DRUM.clap(0.6)], ['H', () => DRUM.hat(1, false)], ['O', () => DRUM.hat(0.8, true)], ['P', () => DRUM.perc(1, style === 'afrobeat' ? 720 : 520)], ['X', () => DRUM.crash(0.5)]]) drum[k] = f();
  let at = 0;
  for (const sec of sections) {
    for (let b = 0; b < sec.bars; b++) {
      const bn = at + b, two = b % 2, chord = song.chords[(b + (sec.shift || 0)) % song.chords.length], root = key + chord.root, last = b === sec.bars - 1;
      if (sec.drums) { const dr = on('drums'); const line = sec.drums[two] || []; for (const d of line) { const k = d[0] === 'R' ? 'H' : d[0], s = +d.slice(1), roll = d[0] === 'R', v = k === 'H' ? 0.55 + 0.25 * ((s + 1) % 2) : 1; if (last && sec.fill && s >= 12 && k !== 'K') continue; dr && add(bus, T(bn, s), drum[k], v * (sec.soft ? 0.6 : 1), k === 'H' ? 0.18 : k === 'P' ? -0.3 : k === 'O' ? 0.25 : 0); if (roll && dr) for (const r of [1, 2]) add(bus, T(bn, s) + r * sixteenth / 3, drum.H, 0.4, 0.18); if (k === 'K') kicks.push(T(bn, s)); }
        if (last && sec.fill && dr) for (let s = 12; s < 16; s++) add(bus, T(bn, s), drum.S, 0.35 + (s - 12) * 0.15, 0); }
      if (b === 0 && sec.crash && on('drums')) add(bus, T(bn, 0), drum.X, 0.7, 0.1);
      if (sec.pad && on('keys')) for (const nt of chord.notes) add(keys, T(bn, 0), VOICE[K.pad](hz(root + 48 + nt), bar * 0.98, 0.18), 1, (nt % 2) * 0.3 - 0.15);
      if (sec.keys && on('keys')) { const hits = K.keys === 'pluck' || K.keys === 'bell' ? [0, 3, 6, 10, 12] : K.keys === 'lead' ? [0, 4, 8, 12] : [0, 8]; for (const s of hits) for (const nt of chord.notes) add(keys, T(bn, s), VOICE[K.keys](hz(root + 60 + nt), sixteenth * (hits.length > 2 ? 2.5 : 7), 0.1), 1, nt % 2 ? 0.25 : -0.25); }
      if (sec.bass && on('bass')) { let prev = null; for (const [s, i, l] of (sec.ownBass || song.bass)[two] || []) { const f = hz(root + 36 + i), len = Math.min(l, 16 - s) * sixteenth; add(bus, T(bn, s), VOICE[K.bass](f, len, 0.75, K.glide && prev && prev !== f ? prev : 0), 1, 0); prev = f; } }
      if (sec.lead && on('lead')) for (const [s, p, l] of (sec.ownMelody || song.melody)[(b + (sec.shift || 0)) % (sec.ownMelody || song.melody).length] || []) { const sc = song.scale, note = key + 72 + sc[p % 7] + 12 * Math.floor(p / 7) - (p > 9 ? 12 : 0); add(keys, T(bn, s), VOICE[K.lead](hz(note), l * sixteenth * 0.92, 0.32), sec.quiet ?? 1, 0.08); if (sec.double) add(keys, T(bn, s) + 0.012, VOICE[K.keys === 'pluck' ? 'bell' : 'pluck'](hz(note + 12), l * sixteenth * 0.9, 0.12), 1, -0.2); }
      if (last && sec.rise && on('drums')) add(bus, T(bn, 0), DRUM.riser(bar), 0.6, 0);
    }
    at += sec.bars;
  }
  room(keys, K.room); if (K.muffle) for (const b of [keys.L, keys.R]) lowpass(b, K.muffle);
  // The kick gets room: everything else ducks a little when it hits.
  const duck = new Float32Array(n).fill(1); if (K.pump || ['trap', 'drill', 'rnb'].includes(style)) for (const t of kicks) { const a = Math.round(t * RATE), deep = K.pump ? 0.55 : 0.25; for (let i = 0; i < RATE * 0.25 && a + i < n; i++) duck[a + i] = Math.min(duck[a + i], 1 - deep * Math.exp(-i / RATE / 0.07)); }
  for (let i = 0; i < n; i++) { bus.L[i] += keys.L[i] * duck[i]; bus.R[i] += keys.R[i] * duck[i]; }
  room(bus, K.room * 0.25); if (K.dust && !opt.only) for (let i = 0; i < n; i++) { const c = noise() > 0.9993 ? noise() * 0.08 : 0, h = noise() * 0.004; bus.L[i] += c + h; bus.R[i] += c + h; }
  // Master: fade in and out, level to -1 dB with a gentle limiter.
  let peak = 0; for (let i = 0; i < n; i++) { const f = Math.min(1, i / (RATE * 0.02), (n - i) / (RATE * 2.5)); bus.L[i] *= f; bus.R[i] *= f; } for (const x of [bus.L, bus.R]) for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(x[i]));
  let s2 = 0; for (let i = 0; i < n; i += 7) s2 += bus.L[i] ** 2; const loud = Math.sqrt(s2 / (n / 7)), g = opt.gain ?? Math.min(0.89 / (peak || 1) * 2.2, 0.2 / (loud || 1)); for (const x of [bus.L, bus.R]) for (let i = 0; i < n; i++) { const v = x[i] * g; x[i] = Math.abs(v) < 0.6 ? v : Math.sign(v) * (0.6 + 0.29 * Math.tanh((Math.abs(v) - 0.6) / 0.29)); }
  return { L: bus.L, R: bus.R, kicks, seconds: n / RATE, bar, gain: g };
}
export function wav({ L, R }) {
  const n = L.length, b = Buffer.alloc(44 + n * 4); b.write('RIFF', 0); b.writeUInt32LE(36 + n * 4, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22); b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) { b.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(L[i] * 32767))), 44 + i * 4); b.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(R[i] * 32767))), 46 + i * 4); } return b;
}
