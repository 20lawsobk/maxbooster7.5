// THE PRESENTER. A drawn person who says the film's words: the mouth takes the shape of every sound at the moment the voice makes it, the eyes
// blink, the brows lift at the start of a line and the head moves with the beat. Six of them, all invented here, cut from paper like the painted
// scenes: nobody's likeness, no photograph of anyone. Drawn once per film as small sprites, so a presenter costs next to nothing per frame.
import { blurred } from './type.js'; import { reading, ways } from './say.js'; import { dice } from './rand.js';
const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v)), ease = (x) => x * x * (3 - 2 * x), mixc = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
export const PRESENTERS = {
  kai: { skin: [196, 140, 104], hair: [30, 26, 28], cut: 'short', top: [46, 48, 58], wears: 'headphones', voice: 'm' },
  dre: { skin: [122, 80, 58], hair: [22, 20, 22], cut: 'fade', top: [232, 228, 218], wears: null, voice: 'm' },
  mira: { skin: [236, 192, 162], hair: [96, 58, 38], cut: 'long', top: [150, 62, 84], wears: null, voice: 'f' },
  june: { skin: [152, 102, 74], hair: [40, 28, 26], cut: 'curly', top: [62, 96, 150], wears: 'glasses', voice: 'f' },
  sol: { skin: [248, 214, 188], hair: [156, 76, 42], cut: 'bun', top: [34, 116, 100], wears: null, voice: 'f' },
  noor: { skin: [174, 122, 86], hair: [26, 22, 26], cut: 'long', top: [232, 180, 70], wears: 'headphones', voice: 'f' },
};
// A presenter put together by whoever asks: { name, like (one of the six to start from), skin, hair, top (colours as #rrggbb), cut, wears }.
const hex3 = (c) => { const m = /^#?([0-9a-f]{6})$/i.exec(String(c || '')); return m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : null; };
export const CUTS = ['short', 'fade', 'long', 'curly', 'bun'], WEARS = ['headphones', 'glasses'];
export function ownPresenter(o) { if (!o || typeof o !== 'object') return null; const like = String(o.like || '').toLowerCase() in PRESENTERS ? String(o.like).toLowerCase() : 'kai', base = PRESENTERS[like], spec = { skin: hex3(o.skin) || base.skin, hair: hex3(o.hair) || base.hair, top: hex3(o.top) || base.top, cut: CUTS.includes(o.cut) ? o.cut : base.cut, wears: o.wears === null || o.wears === 'none' ? null : WEARS.includes(o.wears) ? o.wears : base.wears, voice: base.voice }; return { name: String(o.name || 'yours').replace(/[^\w -]/g, '').slice(0, 24) || 'yours', like, spec }; }
// Which mouth a sound needs.
const MOUTH = { M: 'M', B: 'M', P: 'M', F: 'F', V: 'F', TH: 'L', DH: 'L', L: 'L', T: 'S', D: 'S', N: 'S', NG: 'K', S: 'S', Z: 'S', SH: 'S', ZH: 'S', CH: 'S', JH: 'S', K: 'K', G: 'K', HH: 'K', Y: 'K', R: 'U', W: 'U', AA: 'A', AE: 'A', AH: 'A', AY: 'A', AW: 'A', AO: 'O', OW: 'O', OY: 'O', UH: 'U', UW: 'U', EH: 'E', EY: 'E', IH: 'E', IY: 'E', ER: 'K' }, SHAPES = ['rest', 'M', 'F', 'L', 'S', 'K', 'U', 'O', 'A', 'E'];
const soundsOf = (t) => { try { return reading(String(t)).flatMap((x) => (x.w ? ways(x)[0] || [] : [])); } catch { return []; } };

// Who presents, where, and what the mouth does at every moment: [start, end, shape] for every sound of every spoken word.
export function presenterFor(req, lines, { voice, seed, tall }) {
  if (!req.presenter || !lines.length) return null;
  const own = ownPresenter(req.presenter), names = Object.keys(PRESENTERS), want = own ? own.like : String(req.presenter).toLowerCase(), kind = voice === 'kathleen' ? 'f' : 'm', r = dice('host' + seed), who = names.includes(want) ? want : r.any(names.filter((n) => PRESENTERS[n].voice === kind)), mouths = [];
  for (const l of lines) for (const w of l.words) { const ph = soundsOf(w.t); if (!ph.length) { /* a word the dictionary does not have (another language, a name): the mouth opens once for every syllable */ const k = Math.max(1, (String(w.t).toLowerCase().match(/[aeiouyáàâäãåæéèêëíìîïóòôöõøœúùûüýÿаеёиоуыэюяіїєαεηιουω]+/g) || []).length), d = (w.end - w.start) / k; for (let i = 0; i < k; i++) { mouths.push([w.start + i * d, w.start + i * d + d * 0.62, i % 2 ? 'E' : 'A']); mouths.push([w.start + i * d + d * 0.62, w.start + (i + 1) * d, 'S']); } continue; } const wt = ph.map((p) => (/\d$/.test(p) ? (p.endsWith('1') ? 2.4 : 1.8) : 1)), all = wt.reduce((a, b) => a + b, 0); let t = w.start; ph.forEach((p, i) => { const d = ((w.end - w.start) * wt[i]) / all, m = MOUTH[p.replace(/\d$/, '')] || 'K'; if (mouths.length && mouths[mouths.length - 1][2] === m && Math.abs(mouths[mouths.length - 1][1] - t) < 0.01) mouths[mouths.length - 1][1] = t + d; else mouths.push([t, t + d, m]); t += d; }); }
  const blinks = []; for (let t = 1.2 + r() * 2; t < 3600; t += 2.4 + r() * 3.2) blinks.push(+t.toFixed(2));
  return { who: own ? own.name : who, ...(own ? { own: own.spec } : {}), at: ['full', 'corner', 'left', 'right'].includes(req.presenter_at) ? req.presenter_at : 'corner', mouths, blinks: blinks.slice(0, 900), lines: lines.map((l) => [l.start, l.end]), tall };
}

// ---- drawing: shapes as outlines, filled with exact edges ----
const ell = (cx, cy, rx, ry, n = 56, a0 = 0, a1 = Math.PI * 2) => Array.from({ length: n }, (_, i) => { const a = a0 + ((a1 - a0) * i) / (a0 === 0 && a1 === Math.PI * 2 ? n : n - 1); return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)]; });
const head = (cx, cy, rx, ry) => Array.from({ length: 72 }, (_, i) => { const a = (i / 72) * Math.PI * 2, s = Math.sin(a), c = Math.cos(a), low = Math.max(0, s), k = 1 - 0.2 * low * low, y = cy + ry * Math.sign(s) * Math.abs(s) ** 0.92; return [cx + rx * k * Math.sign(c) * Math.abs(c) ** 0.86, y]; });
const rect = (x0, y0, x1, y1, r = 0) => { if (!r) return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]; const o = []; for (const [cx, cy, a] of [[x1 - r, y0 + r, -0.5], [x1 - r, y1 - r, 0], [x0 + r, y1 - r, 0.5], [x0 + r, y0 + r, 1]]) for (let i = 0; i <= 8; i++) { const t = (a + i / 16) * Math.PI; o.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]); } return o; };
const stroke = (pts, w) => { const up = [], dn = []; pts.forEach((p, i) => { const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)], dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1, k = (w / 2) * (0.55 + 0.45 * Math.sin((Math.PI * i) / (pts.length - 1))); up.push([p[0] - (dy / l) * k, p[1] + (dx / l) * k]); dn.push([p[0] + (dy / l) * k, p[1] - (dx / l) * k]); }); return [...up, ...dn.reverse()]; };
const arc = (cx, cy, rx, ry, a0, a1, n = 24) => Array.from({ length: n }, (_, i) => { const a = a0 + ((a1 - a0) * i) / (n - 1); return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)]; });

// A canvas in the presenter's own measure (1000 wide for the bust), drawn at `px` pixels per unit.
function canvas(x0, y0, w, h, px) {
  const W = Math.max(2, Math.ceil(w * px)), H = Math.max(2, Math.ceil(h * px)), n = W * H, a = new Float32Array(n), rgb = new Float32Array(n * 3), SS = 3;
  const mask = (pts) => { const m = new Float32Array(n), P = pts.map(([x, y]) => [(x - x0) * px, (y - y0) * px]); let ya = Infinity, yb = -Infinity; for (const p of P) { ya = Math.min(ya, p[1]); yb = Math.max(yb, p[1]); } const r0 = Math.max(0, Math.floor(ya)), r1 = Math.min(H - 1, Math.ceil(yb)), xs = [];
    for (let y = r0; y <= r1; y++) for (let s = 0; s < SS; s++) { const yy = y + (s + 0.5) / SS; xs.length = 0; for (let i = 0; i < P.length; i++) { const p = P[i], q = P[(i + 1) % P.length]; if ((p[1] <= yy && q[1] > yy) || (q[1] <= yy && p[1] > yy)) xs.push(p[0] + ((yy - p[1]) * (q[0] - p[0])) / (q[1] - p[1])); } xs.sort((u, v) => u - v);
      for (let i = 0; i + 1 < xs.length; i += 2) { const xa = Math.max(0, xs[i]), xb = Math.min(W, xs[i + 1]); if (xb <= xa) continue; const ia = Math.floor(xa), ib = Math.min(W - 1, Math.floor(xb)); if (ia === ib) m[y * W + ia] += (xb - xa) / SS; else { m[y * W + ia] += (ia + 1 - xa) / SS; for (let x = ia + 1; x < ib; x++) m[y * W + x] += 1 / SS; m[y * W + ib] += (xb - ib) / SS; } } }
    return m; };
  const put = (m, col, k = 1) => { for (let i = 0; i < n; i++) { const q = Math.min(1, m[i] * k); if (q <= 0.002) continue; a[i] = q + a[i] * (1 - q); for (let j = 0; j < 3; j++) rgb[i * 3 + j] = col[j] * q + rgb[i * 3 + j] * (1 - q); } };
  const times = (m, o) => m.map((v, i) => v * Math.min(1, o[i])), minus = (m, o) => m.map((v, i) => Math.max(0, v - o[i])), shift = (m, dx, dy) => { const o = new Float32Array(n), sx = Math.round(dx * px), sy = Math.round(dy * px); for (let y = 0; y < H; y++) { const yy = y - sy; if (yy < 0 || yy >= H) continue; for (let x = 0; x < W; x++) { const xx = x - sx; if (xx >= 0 && xx < W) o[y * W + x] = m[yy * W + xx]; } } return o; }, soft = (m, r) => blurred(m, W, H, Math.max(1, r * px));
  const bytes = (id) => { const d = new Uint8Array(n * 4); for (let i = 0; i < n; i++) { d[i * 4] = Math.round(Math.min(255, rgb[i * 3])); d[i * 4 + 1] = Math.round(Math.min(255, rgb[i * 3 + 1])); d[i * 4 + 2] = Math.round(Math.min(255, rgb[i * 3 + 2])); d[i * 4 + 3] = Math.round(Math.min(1, a[i]) * 255); } return { id, W, H, d }; };
  return { W, H, mask, put, times, minus, shift, soft, bytes };
}

const dark = (c, k) => c.map((v) => v * k), EYES = [-88, 88];
function hairBack(c, p, clip) { const h = p.hair; if (p.cut === 'long') c.put(clip(c.mask([[268, 300], [330, 190], [500, 150], [670, 190], [732, 300], [762, 640], [748, 900], [660, 930], [640, 700], [360, 700], [340, 930], [252, 900], [238, 640]])), h); if (p.cut === 'curly') { for (const [x, y, r] of [[500, 250, 190], [330, 330, 130], [670, 330, 130], [290, 470, 100], [710, 470, 100], [400, 210, 120], [600, 210, 120]]) c.put(clip(c.mask(ell(x, y, r, r))), h); } if (p.cut === 'bun') c.put(c.mask(ell(500, 150, 92, 84)), h); }
function hairFront(c, p) { const h = p.hair, hi = mixc(h, [255, 255, 255], 0.1);
  if (p.cut === 'short') { c.put(c.mask([[292, 420], [286, 300], [340, 210], [430, 172], [530, 168], [640, 200], [704, 280], [712, 420], [682, 330], [600, 268], [470, 262], [372, 290], [318, 350]]), h); c.put(c.mask(stroke(arc(500, 330, 150, 110, -2.5, -0.9), 14)), hi, 0.5); }
  if (p.cut === 'fade') { c.put(c.mask([[300, 380], [296, 300], [350, 218], [440, 184], [540, 182], [640, 212], [700, 296], [702, 380], [668, 300], [590, 252], [470, 246], [380, 268], [330, 316]]), h); c.put(c.mask([[296, 300], [300, 440], [316, 440], [318, 330]]), h, 0.45); c.put(c.mask([[704, 300], [700, 440], [684, 440], [682, 330]]), h, 0.45); }
  if (p.cut === 'long') { c.put(c.mask([[286, 470], [280, 310], [340, 208], [440, 168], [560, 168], [660, 208], [720, 310], [714, 470], [690, 360], [610, 270], [500, 300], [420, 268], [340, 320], [310, 380]]), h); c.put(c.mask(stroke(arc(520, 330, 170, 120, -2.3, -0.8), 12)), hi, 0.5); }
  if (p.cut === 'curly') { for (const [x, y, r] of [[380, 262, 78], [470, 232, 82], [560, 236, 80], [640, 272, 74], [316, 330, 60], [690, 336, 58]]) c.put(c.mask(ell(x, y, r, r * 0.92)), h); for (const [x, y] of [[420, 226], [540, 214], [630, 250]]) c.put(c.mask(ell(x, y, 22, 14)), hi, 0.35); }
  if (p.cut === 'bun') { c.put(c.mask([[290, 430], [288, 310], [344, 214], [440, 178], [560, 178], [656, 214], [712, 310], [710, 430], [684, 330], [600, 250], [500, 232], [400, 250], [316, 330]]), h); c.put(c.mask(stroke(arc(500, 150, 60, 54, -2.6, -0.6), 10)), hi, 0.4); } }

// Everything that does not move, as two sprites (behind and with the head); and the parts that do: eyes, brows, mouths.
const kept = new Map();
export function sprites(who, px, accent = [255, 222, 40], round = false, own = null) {
  const key = `${who} ${px.toFixed(4)} ${accent} ${round} ${own ? JSON.stringify(own) : ''}`; if (kept.has(key)) return kept.get(key); const p = own || PRESENTERS[who] || PRESENTERS.kai, skin = p.skin, shade = dark(skin, 0.8), lip = mixc(skin, [170, 60, 70], 0.42);
  // behind: hair at the back, shoulders, neck; in a round badge also the disc they stand on and its ring
  const tallB = round ? 1240 : 1900, B = canvas(-40, 0, 1080, tallB, px), disc = round ? B.mask(ell(500, 600, 520, 520, 96)) : null; if (round) { B.put(B.soft(B.shift(disc, 0, 14), 16), [0, 0, 0], 0.45); B.put(disc, mixc(dark(accent, 0.2), [18, 18, 24], 0.55)); B.put(B.times(B.mask(ell(500, 420, 560, 420, 64)), disc), dark(accent, 0.34), 0.5); }
  const body = B.mask([[60, 1240], [84, 1040], [150, 930], [290, 860], [410, 820], [500, 850], [590, 820], [710, 860], [850, 930], [916, 1040], [940, 1240], ...(round ? [] : [[956, 1900], [44, 1900]])]), neck = B.mask(rect(424, 600, 576, 880, 40)), hd = B.mask(head(500, 450, 208, 254)), wide = round ? B.mask(ell(500, 560, 540, 560, 96)) : null, clip = (m) => (round ? B.times(m, disc) : m);
  hairBack(B, p, (m) => (round ? B.times(m, wide) : m)); // hair may stand a little over the top of the badge, never out of its sides
  B.put(clip(body), p.top); B.put(clip(B.mask([[410, 820], [500, 850], [590, 820], [560, 930], [500, 960], [440, 930]])), skin); B.put(clip(B.mask(stroke([[404, 824], [440, 934], [500, 966], [560, 934], [596, 824]], 16))), dark(p.top, 0.72));
  B.put(clip(B.times(B.soft(B.shift(hd, 0, 70), 26), body)), [0, 0, 0], 0.22); B.put(clip(neck), shade); B.put(clip(B.times(B.soft(B.shift(hd, 0, 44), 14), neck)), [0, 0, 0], 0.3);
  B.put(clip(B.times(B.minus(body, B.shift(body, -22, 10)), body)), accent, 0.5);
  if (round) B.put(B.minus(B.mask(ell(500, 600, 520, 520, 96)), B.mask(ell(500, 600, 496, 496, 96))), accent);
  // with the head: ears, face, hair in front, nose, what is worn
  const Hd = canvas(200, 60, 600, 700, px), hm = Hd.mask(head(500, 450, 208, 254));
  for (const s of [-1, 1]) { Hd.put(Hd.mask(ell(500 + s * 208, 468, 34, 56)), skin); Hd.put(Hd.mask(ell(500 + s * 212, 470, 15, 30)), shade, 0.8); }
  Hd.put(hm, skin); Hd.put(Hd.times(Hd.soft(Hd.mask(ell(500, 760, 200, 110)), 30), hm), shade, 0.5);
  for (const s of [-1, 1]) Hd.put(Hd.times(Hd.soft(Hd.mask(ell(500 + s * 120, 540, 46, 30)), 16), hm), [235, 110, 110], 0.2);
  Hd.put(Hd.times(Hd.minus(hm, Hd.shift(hm, -18, 6)), hm), accent, 0.42); Hd.put(Hd.times(Hd.soft(Hd.mask(ell(500, 300, 190, 70)), 22), hm), [0, 0, 0], 0.12); hairFront(Hd, p);
  Hd.put(Hd.mask(stroke([[508, 468], [520, 520], [512, 540], [484, 544]], 13)), shade, 0.9);
  if (p.wears === 'headphones') { Hd.put(Hd.mask(stroke(arc(500, 420, 236, 300, -Math.PI + 0.12, -0.12, 40), 34)), [34, 34, 40]); for (const s of [-1, 1]) { Hd.put(Hd.mask(rect(500 + s * 232 - 44, 386, 500 + s * 232 + 44, 560, 36)), [28, 28, 34]); Hd.put(Hd.mask(rect(500 + s * 240 - 22, 410, 500 + s * 240 + 22, 536, 20)), accent); } }
  if (p.wears === 'glasses') { for (const s of EYES) Hd.put(Hd.minus(Hd.mask(rect(500 + s - 62, 388, 500 + s + 62, 478, 26)), Hd.mask(rect(500 + s - 52, 398, 500 + s + 52, 468, 18))), [24, 24, 28]); Hd.put(Hd.mask(rect(474, 418, 526, 430, 4)), [24, 24, 28]); }
  // eyes: open, half shut, shut
  const eyes = [0, 1, 2].map((st) => { const E = canvas(340, 380, 320, 110, px); for (const s of EYES) { const x = 500 + s, white = E.mask(ell(x, 432, 36, st === 0 ? 23 : 12)); if (st < 2) { E.put(white, [250, 248, 244]); E.put(E.times(E.mask(ell(x + 2, 434, 17, 17)), white), [58, 38, 30]); E.put(E.times(E.mask(ell(x + 2, 434, 8, 8)), white), [12, 10, 12]); E.put(E.times(E.mask(ell(x + 8, 427, 5, 5)), white), [255, 255, 255]); E.put(E.mask(stroke(arc(x, 436, 40, st === 0 ? 27 : 14, -Math.PI + 0.25, -0.25, 16), 9)), dark(skin, 0.35)); } else E.put(E.mask(stroke(arc(x, 424, 38, 12, 0.3, Math.PI - 0.3, 16), 9)), dark(skin, 0.35)); } return E.bytes(`${key} eye${st}`); });
  const Bw = canvas(340, 330, 320, 70, px); for (const s of [-1, 1]) Bw.put(Bw.mask(stroke(arc(500 + s * 88, 392, 52, 30, -Math.PI + 0.45 + (s > 0 ? 0.1 : 0), -0.45 - (s < 0 ? 0.1 : 0), 14), 17)), mixc(p.hair, skin, 0.12)); const brows = Bw.bytes(`${key} brow`);
  // mouths: one for every shape a sound asks for
  const mouths = {}; for (const m of SHAPES) { const Mo = canvas(400, 540, 200, 130, px), cx = 500, cy = 602, open = (rx, ry, { teeth = 0, tongue = 0, up = 0 } = {}) => { const hole = Mo.mask(ell(cx, cy, rx, ry)); Mo.put(Mo.mask(ell(cx, cy, rx + 9, ry + 9)), lip); Mo.put(hole, [52, 18, 24]); if (teeth) Mo.put(Mo.times(Mo.mask(rect(cx - rx, cy - ry - 4, cx + rx, cy - ry + teeth, 3)), hole), [250, 248, 244]); if (tongue) Mo.put(Mo.times(Mo.mask(ell(cx, up ? cy - ry * 0.35 : cy + ry * 0.75, rx * 0.62, ry * 0.6)), hole), [222, 108, 118]); };
    if (m === 'rest') Mo.put(Mo.mask(stroke(arc(cx, cy - 34, 62, 44, 0.42, Math.PI - 0.42, 18), 11)), dark(lip, 0.72)); else if (m === 'M') Mo.put(Mo.mask(stroke([[cx - 50, cy], [cx - 20, cy + 3], [cx + 20, cy + 3], [cx + 50, cy]], 13)), dark(lip, 0.7)); else if (m === 'A') open(44, 36, { teeth: 15, tongue: 1 }); else if (m === 'E') open(54, 19, { teeth: 14 }); else if (m === 'O') open(27, 32); else if (m === 'U') open(18, 17); else if (m === 'K') open(34, 13, { teeth: 7 }); else if (m === 'L') open(38, 22, { teeth: 9, tongue: 1, up: 1 }); else if (m === 'S') { open(44, 13, { teeth: 26 }); Mo.put(Mo.mask(rect(cx - 40, cy - 1.5, cx + 40, cy + 1.5)), [150, 140, 140], 0.8); } else if (m === 'F') { open(40, 12, { teeth: 13 }); Mo.put(Mo.mask(stroke([[cx - 38, cy + 10], [cx, cy + 15], [cx + 38, cy + 10]], 12)), lip); }
    mouths[m] = Mo.bytes(`${key} mouth${m}`); }
  const out = { behind: B.bytes(`${key} behind`), mid: tallB / 2, head: Hd.bytes(`${key} head`), eyes, brows, mouths, px }; kept.set(key, out); if (kept.size > 12) kept.delete(kept.keys().next().value); return out;
}

// Puts the presenter on a finished frame. `stamp(sprite, x, y, scale, alpha)` is the stage's own.
export function openPresenter(plan, stamp, one) {
  // In a corner: a round badge. In the middle of the frame: head and shoulders, the chin a little under the middle, so the words stand on the
  // chest and never on the face.
  const h = one || plan.host, { W, H } = plan, tall = H > W * 1.2, full = h.at === 'full', D = full ? Math.min((H * (tall ? 0.36 : 0.46) * 1080) / 536, W * 1.5) : Math.round(Math.min(W, H) * (tall ? 0.36 : 0.3)), px = D / 1080, S = sprites(h.who, px, plan.accent, !full, h.own || null);
  const cx = full ? W / 2 : h.at === 'right' ? W - (tall ? W * 0.1 : W * 0.045) - D / 2 : (tall ? W * 0.1 : W * 0.045) + D / 2, top = full ? H * (tall ? 0.47 : 0.6) - 704 * px : (tall ? H * 0.145 : H * 0.07), at = (x, y) => [cx + (x - 500) * px, top + y * px]; let k = 0;
  return (t, hit = 0) => { const card = plan.card?.at ?? 1e9, a = full ? clamp((card - t) / 0.2) : 1; if (a <= 0) return;
    while (k < h.mouths.length - 1 && h.mouths[k][1] <= t) k++; while (k > 0 && h.mouths[k][0] > t) k--; const m = h.mouths[k], shape = m && t >= m[0] && t < m[1] ? m[2] : 'rest', talking = h.lines.some(([s, e]) => t >= s - 0.05 && t < e + 0.05);
    const line = h.lines.find(([s]) => t >= s && t < s + 0.5), lift = line ? Math.sin(Math.PI * clamp((t - line[0]) / 0.5)) : 0, bl = h.blinks.find((b) => t >= b && t < b + 0.16), eye = bl === undefined ? 0 : t - bl < 0.04 || t - bl > 0.12 ? 1 : 2;
    const dx = Math.sin(t * 0.9) * 5 * px + (talking ? Math.sin(t * 5.3) * 2.2 * px : 0), dy = (Math.sin(t * 1.3) * 4 + hit * 9 + (talking ? Math.abs(Math.sin(t * 4.1)) * 3 : 0)) * px, [bx, by] = at(500, S.mid), [hx, hy] = at(500, 410);
    stamp(S.behind, bx, by, 1, a); stamp(S.head, hx + dx, hy + dy, 1, a); const [ex, ey] = at(500, 435); stamp(S.eyes[eye], ex + dx, ey + dy, 1, a); const [wx, wy] = at(500, 365); stamp(S.brows, wx + dx, wy + dy - lift * 9 * px, 1, a); const [mx, my] = at(500, 605); stamp(S.mouths[shape], mx + dx, my + dy, 1, a); };
}
