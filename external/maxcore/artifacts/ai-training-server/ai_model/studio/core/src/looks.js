// THE LOOKS. One film, twenty finishes: how the finished picture is developed (colour, contrast, grain, glow, the edges of the lens) and, for a
// few, a last touch on the finished frame. A look never changes what is in the picture, only how it is printed; the words stay as they are.
const duo = (a) => { const m = Math.max(...a, 1); return a.map((v) => 0.18 + (1.3 * v) / m); };
export const LOOKS = {
  natural: { about: 'as the mood of the film grades it' },
  film: { about: 'warm print: grain, soft glow, dark corners', grain: 0.09, vig: 0.6, bloom: 1.3, lift: 0.012, lo: [0.98, 1, 1.05], hi: [1.05, 1, 0.93] },
  noir: { about: 'black and white, hard contrast, heavy corners', sat: 0, con: 1.55, grain: 0.11, vig: 0.8, mono: true },
  mono: { about: 'black and white, soft', sat: 0, con: 1.05, mono: true },
  sepia: { about: 'brown print of an old photograph', sat: 0, mono: true, lo: [1.02, 0.9, 0.74], hi: [1.1, 1, 0.8], grain: 0.08, vig: 0.6 },
  duotone: { about: 'two colours: dark, and the colour of the film', sat: 0, mono: true, duo: true, con: 1.2 },
  teal: { about: 'cinema teal and orange', lo: [0.84, 1, 1.12], hi: [1.12, 1, 0.86], sat: 1.1, con: 1.08 },
  warm: { about: 'late afternoon', lo: [1.04, 1, 0.94], hi: [1.1, 1, 0.88] },
  cold: { about: 'blue hour', lo: [0.9, 0.98, 1.12], hi: [0.94, 1, 1.08], sat: 0.88 },
  golden: { about: 'golden hour with a light leak', gain: 1.05, lo: [1.05, 0.97, 0.88], hi: [1.14, 1, 0.78], bloom: 1.6, leak: 0.3, leakc: [1, 0.66, 0.3] },
  neon: { about: 'night colours pushed, glowing lights', sat: 1.45, con: 1.2, bloom: 1.9, split: 0.003 },
  pastel: { about: 'pale, soft, lifted shadows', sat: 0.68, con: 0.72, lift: 0.05, gain: 1.06 },
  bleach: { about: 'bleach bypass: silver, hard, little colour', sat: 0.42, con: 1.5 },
  vivid: { about: 'strong colour, crisp', sat: 1.32, con: 1.12 },
  dream: { about: 'soft glow, low contrast', bloom: 2.5, con: 0.82, lift: 0.03, sat: 0.94, vig: 0.3 },
  vhs: { about: 'tape: scan lines, colour bleed, noise', sat: 1.15, con: 0.9, split: 0.006, grain: 0.13, lift: 0.03, lines: true },
  super8: { about: 'home movie: grain, flicker, warm, dark corners', grain: 0.17, vig: 0.95, sat: 0.9, hi: [1.08, 1, 0.84], flicker: 0.05, leak: 0.18, leakc: [1, 0.5, 0.2] },
  cinema: { about: 'wide-screen bars, film print', bars: 2.39, con: 1.1, grain: 0.07, vig: 0.5, lo: [0.95, 1, 1.06], hi: [1.05, 1, 0.94] },
  poster: { about: 'few flat tones, like a screen print', sat: 1.25, con: 1.2, steps: 5, grain: 0 },
  art: { about: 'painted scenes, cut from paper, instead of photographs' },
};
export const lookNames = () => Object.keys(LOOKS), isLook = (x) => typeof x === 'string' && Object.hasOwn(LOOKS, x);
// A look named in plain words.
const WORDS = [[/\bblack[- ]and[- ]white\b|\bb&w\b|\bmonochrome\b/, 'mono'], [/\bnoir\b/, 'noir'], [/\bsepia\b/, 'sepia'], [/\bduotone\b|\btwo[- ]tone\b/, 'duotone'], [/\bteal\b/, 'teal'], [/\bgolden hour\b/, 'golden'], [/\bneon\b/, 'neon'], [/\bpastel\b/, 'pastel'], [/\bbleach\b/, 'bleach'], [/\bvivid\b|\bsaturated\b/, 'vivid'], [/\bdreamy look\b|\bsoft glow\b/, 'dream'], [/\bvhs\b|\btape look\b/, 'vhs'], [/\bsuper ?8\b|\bhome movie\b|\bvintage\b|\bretro\b/, 'super8'], [/\bwide[- ]?screen\b|\bletterbox(?:ed)?\b|\bcinematic bars\b/, 'cinema'], [/\bposter(?:ized)?\b|\bscreen ?print\b/, 'poster'], [/\bfilm (?:look|grain|print)\b|\banalog(?:ue)?\b/, 'film'], [/\bwarmer\b|\bwarm look\b/, 'warm'], [/\bcolder\b|\bcooler\b|\bcold look\b/, 'cold']];
export const lookOf = (text) => { const t = String(text || '').toLowerCase(); return (WORDS.find(([re]) => re.test(t)) || [])[1] || null; };
// The settings of the developer for one frame, changed by the look. P: [gain, split, bloom, corners, grain, contrast, colour, shadows x3, lights x3, leak, where, leak colour x3, lift].
export function develop(P, name, t, accent, seed = 0) {
  const L = LOOKS[name]; if (!L || name === 'natural' || name === 'art') return P;
  if (L.gain) P[0] *= L.gain; if (L.flicker) P[0] *= 1 + L.flicker * Math.sin(t * 37 + seed) * Math.sin(t * 11.3); if (L.split) P[1] += L.split; if (L.bloom) P[2] *= L.bloom; if (L.vig !== undefined) P[3] = L.vig; if (L.grain !== undefined) P[4] = L.grain; if (L.con) P[5] *= L.con; if (L.sat !== undefined) P[6] *= L.sat;
  if (L.mono) for (let k = 7; k < 13; k++) P[k] = 1; const hi = L.duo ? duo(accent) : L.hi, lo = L.duo ? [0.3, 0.4, 0.95] : L.lo; if (lo) for (let k = 0; k < 3; k++) P[7 + k] *= lo[k]; if (hi) for (let k = 0; k < 3; k++) P[10 + k] *= hi[k];
  if (L.leak) { P[13] = L.leak; P[14] = ((t * 0.09 + (seed % 97) / 97) % 1.5) - 0.25; P[15] = L.leakc[0]; P[16] = L.leakc[1]; P[17] = L.leakc[2]; } if (L.lift) P[18] = L.lift;
  return P;
}
// The last touch on the finished bytes (rgb), before the words are set on them.
const STEPS = new Map();
export function finish(b, W, H, name, f) {
  const L = LOOKS[name]; if (!L) return;
  if (L.lines) { const roll = (f * 3) % H; for (let y = 1; y < H; y += 2) { const o = y * W * 3; for (let i = 0; i < W * 3; i++) b[o + i] = (b[o + i] * 211) >> 8; } for (let y = roll; y < Math.min(H, roll + 3); y++) { const o = y * W * 3; for (let i = 0; i < W * 3; i++) b[o + i] = Math.min(255, b[o + i] + 26); } }
  if (L.steps) { let t = STEPS.get(L.steps); if (!t) { t = new Uint8Array(256); for (let i = 0; i < 256; i++) t[i] = Math.round((Math.round((i / 255) * (L.steps - 1)) / (L.steps - 1)) * 255); STEPS.set(L.steps, t); } for (let i = 0; i < b.length; i++) b[i] = t[b[i]]; }
  if (L.bars && W / H > 1.2 && W / H < L.bars) { const h = Math.round((H - W / L.bars) / 2); b.fill(0, 0, h * W * 3); b.fill(0, (H - h) * W * 3); }
}
