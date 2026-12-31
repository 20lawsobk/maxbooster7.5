// THE PAINTER. Pictures are painted in layers of light (linear colour, 0 to 1), with soft edges, then
// stacked with an optional camera move (near layers move more), turned into 8-bit colour and written as PNG.
import zlib from 'zlib';

const clamp = (v, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
export const mix = (a, b, t) => { t = clamp(t); return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; };

// A layer holds, for each pixel, colour already multiplied by how covered the pixel is, then the cover: r g b a.
export const layer = (W, H) => ({ W, H, d: new Float32Array(W * H * 4) });

// Lays colour c over one pixel with strength a.
export function over(L, x, y, c, a = 1) {
  x = Math.round(x); y = Math.round(y); if (x < 0 || y < 0 || x >= L.W || y >= L.H || !(a > 0)) return; a = a > 1 ? 1 : a;
  const o = (y * L.W + x) * 4, k = 1 - a, D = L.d; D[o] = c[0] * a + D[o] * k; D[o + 1] = c[1] * a + D[o + 1] * k; D[o + 2] = c[2] * a + D[o + 2] * k; D[o + 3] = a + D[o + 3] * k;
}
const colAt = (col, x, y) => (typeof col === 'function' ? col(x, y) : col);
// Runs f over the pixels in a box, with each pixel's centre.
const box = (L, x0, y0, x1, y1, f) => { const ax = Math.max(0, Math.floor(x0)), ay = Math.max(0, Math.floor(y0)), bx = Math.min(L.W - 1, Math.ceil(x1)), by = Math.min(L.H - 1, Math.ceil(y1)); for (let y = ay; y <= by; y++) for (let x = ax; x <= bx; x++) f(x, y, x + 0.5, y + 0.5); };

// A filled circle; soft is how many pixels the edge fades over. col may be a colour or (x, y) => colour.
export function disc(L, cx, cy, r, col, a = 1, soft = 1) {
  if (!(r > 0)) return; const s = Math.max(0.5, soft);
  box(L, cx - r - s, cy - r - s, cx + r + s, cy + r + s, (x, y, px, py) => { const d = Math.hypot(px - cx, py - cy), cov = clamp((r - d) / s + 0.5); if (cov > 0) over(L, x, y, colAt(col, x, y), a * cov); });
}
// Light that falls away from a point.
export function glow(L, cx, cy, r, col, a = 1) {
  if (!(r > 0)) return; box(L, cx - r, cy - r, cx + r, cy + r, (x, y, px, py) => { const d = Math.hypot(px - cx, py - cy) / r; if (d < 1) over(L, x, y, colAt(col, x, y), a * (1 - d) * (1 - d)); });
}
// A straight stroke of width w with round ends.
export function line(L, x0, y0, x1, y1, w, col, a = 1) {
  const hw = Math.max(0.35, w / 2), dx = x1 - x0, dy = y1 - y0, len2 = dx * dx + dy * dy || 1e-9;
  box(L, Math.min(x0, x1) - hw - 1, Math.min(y0, y1) - hw - 1, Math.max(x0, x1) + hw + 1, Math.max(y0, y1) + hw + 1, (x, y, px, py) => { const t = clamp(((px - x0) * dx + (py - y0) * dy) / len2), d = Math.hypot(px - x0 - t * dx, py - y0 - t * dy), cov = clamp(hw - d + 0.5); if (cov > 0) over(L, x, y, colAt(col, x, y), a * cov); });
}
// A circle outline of width w.
export function ring(L, cx, cy, r, w, col, a = 1) {
  const hw = Math.max(0.35, w / 2); box(L, cx - r - hw - 1, cy - r - hw - 1, cx + r + hw + 1, cy + r + hw + 1, (x, y, px, py) => { const cov = clamp(hw - Math.abs(Math.hypot(px - cx, py - cy) - r) + 0.5); if (cov > 0) over(L, x, y, colAt(col, x, y), a * cov); });
}
// A filled polygon (even-odd), smoothed with four samples down each pixel. fade(y) can thin it out by height.
export function poly(L, pts, col, a = 1, fade) {
  if (!pts || pts.length < 3) return; let y0 = Infinity, y1 = -Infinity; for (const p of pts) { if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
  const ay = Math.max(0, Math.floor(y0)), by = Math.min(L.H - 1, Math.ceil(y1)), cover = new Float32Array(L.W + 2), xs = [];
  for (let y = ay; y <= by; y++) {
    cover.fill(0); let lo = L.W, hi = -1;
    for (let sub = 0; sub < 4; sub++) {
      const sy = y + (sub + 0.5) / 4; xs.length = 0;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) { const [xa, ya] = pts[i], [xb, yb] = pts[j]; if ((ya <= sy) !== (yb <= sy)) xs.push(xa + ((sy - ya) / (yb - ya)) * (xb - xa)); }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const sa = Math.max(0, xs[k]), sb = Math.min(L.W, xs[k + 1]); if (sb <= sa) continue; const fa = Math.floor(sa), fb = Math.floor(sb);
        if (fa === fb) cover[fa] += (sb - sa) / 4; else { cover[fa] += (fa + 1 - sa) / 4; for (let x = fa + 1; x < fb; x++) cover[x] += 0.25; if (fb < L.W) cover[fb] += (sb - fb) / 4; }
        lo = Math.min(lo, fa); hi = Math.max(hi, Math.min(L.W - 1, fb));
      }
    }
    const fy = fade ? clamp(fade(y + 0.5)) : 1; if (!(fy > 0)) continue;
    for (let x = lo; x <= hi; x++) if (cover[x] > 0) over(L, x, y, colAt(col, x, y), a * fy * Math.min(1, cover[x]));
  }
}

// Smooth noise: n(x, y, octaves) gives a number from 0 to 1 that changes gently with x and y.
export function noise2(seed) {
  let s = 0; for (const ch of String(seed)) s = (Math.imul(s, 31) + ch.charCodeAt(0)) | 0;
  const g = new Float32Array(256 * 256); for (let i = 0; i < g.length; i++) { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; g[i] = ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
  const at = (x, y) => g[(x & 255) + ((y & 255) << 8)], sm = (t) => t * t * (3 - 2 * t);
  const one = (x, y) => { const xi = Math.floor(x), yi = Math.floor(y), fx = sm(x - xi), fy = sm(y - yi), a = at(xi, yi), b = at(xi + 1, yi), c = at(xi, yi + 1), d = at(xi + 1, yi + 1); return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy; };
  return (x, y = 0, oct = 4) => { let sum = 0, amp = 0.5, f = 1, tot = 0; for (let o = 0; o < oct; o++) { sum += amp * one(x * f + o * 17.3, y * f + o * 31.7); tot += amp; amp *= 0.5; f *= 2.03; } return sum / tot; };
}

// Stacks the layers into one W x H picture. A layer may be bigger than the picture (room for the camera); its middle is shown.
// cam = { zoom, x, y, depth: [how much each layer moves] } moves the view; near layers move more.
export function flatten(layers, W, H, cam) {
  const out = new Float32Array(W * H * 3);
  layers.forEach((L, li) => {
    if (!L) return; const D = L.d, LW = L.W, LH = L.H, dep = cam ? (cam.depth && cam.depth[li] !== undefined ? cam.depth[li] : 1) : 0;
    const z = cam ? 1 + ((cam.zoom || 1) - 1) * dep : 1, ox = cam ? (cam.x || 0) * dep * W : 0, oy = cam ? (cam.y || 0) * dep * H : 0;
    if (z === 1 && !ox && !oy && LW === W && LH === H) { for (let i = 0, o = 0, q = 0; i < W * H; i++, o += 3, q += 4) { const k = 1 - D[q + 3]; out[o] = D[q] + out[o] * k; out[o + 1] = D[q + 1] + out[o + 1] * k; out[o + 2] = D[q + 2] + out[o + 2] * k; } return; }
    for (let y = 0; y < H; y++) {
      const sy = (y + 0.5 - H / 2 - oy) / z + LH / 2 - 0.5, y0 = Math.floor(sy), fy = sy - y0, ya = Math.max(0, Math.min(LH - 1, y0)), yb = Math.max(0, Math.min(LH - 1, y0 + 1));
      for (let x = 0; x < W; x++) {
        const sx = (x + 0.5 - W / 2 - ox) / z + LW / 2 - 0.5, x0 = Math.floor(sx), fx = sx - x0, xa = Math.max(0, Math.min(LW - 1, x0)), xb = Math.max(0, Math.min(LW - 1, x0 + 1));
        const p00 = (ya * LW + xa) * 4, p10 = (ya * LW + xb) * 4, p01 = (yb * LW + xa) * 4, p11 = (yb * LW + xb) * 4, w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
        const a = D[p00 + 3] * w00 + D[p10 + 3] * w10 + D[p01 + 3] * w01 + D[p11 + 3] * w11; if (a <= 0) continue; const o = (y * W + x) * 3, k = 1 - a;
        for (let c = 0; c < 3; c++) out[o + c] = D[p00 + c] * w00 + D[p10 + c] * w10 + D[p01 + c] * w01 + D[p11 + c] * w11 + out[o + c] * k;
      }
    }
  });
  return out;
}

// Linear light to 8-bit sRGB, with a gentle highlight roll-off, optional gain and darker corners.
const LUT = new Uint8Array(4097); for (let i = 0; i <= 4096; i++) { const v = i / 4096; LUT[i] = Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)); }
export function toBytes(img, W, H, opt = {}) {
  const gain = opt.gain ?? 1, vig = opt.vignette ?? 0, out = Buffer.alloc(W * H * 3), cx = W / 2, cy = H / 2, R = Math.hypot(cx, cy);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 3, d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / R, k = gain * (1 - vig * d * d);
    for (let c = 0; c < 3; c++) { let v = img[o + c] * k; if (v > 0.8) v = 0.8 + (1 - Math.exp(-(v - 0.8) * 5)) * 0.2; out[o + c] = LUT[Math.round(clamp(v) * 4096)]; }
  }
  return out;
}

// 8-bit RGB to a PNG file.
const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc = (b) => { let c = -1; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4), body = Buffer.concat([Buffer.from(type, 'ascii'), data]), sum = Buffer.alloc(4); len.writeUInt32BE(data.length); sum.writeUInt32BE(crc(body)); return Buffer.concat([len, body, sum]); };
export function png(rgb, W, H, says) { /* `says`: words written into the file's details (a Comment), for whoever looks there */
  const raw = Buffer.alloc((W * 3 + 1) * H); for (let y = 0; y < H; y++) { raw[y * (W * 3 + 1)] = 0; rgb.copy(raw, y * (W * 3 + 1) + 1, y * W * 3, (y + 1) * W * 3); }
  const head = Buffer.alloc(13); head.writeUInt32BE(W, 0); head.writeUInt32BE(H, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), ...(says ? [chunk('tEXt', Buffer.from('Comment\0' + String(says).replace(/[^\x20-\x7e]/g, ' '), 'latin1'))] : []), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}
