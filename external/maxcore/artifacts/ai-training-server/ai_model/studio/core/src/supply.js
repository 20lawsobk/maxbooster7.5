// THE STOCK. Photographed surroundings and surfaces and scanned objects that MaxCore fetched for the camera (CC0 only; ai_model/studio/supply.py
// checks and prepares them). An empty stock is normal: the camera then uses the surroundings in photo/light and its calculated surfaces.
import fs from 'fs'; import path from 'path'; import { fileURLToPath } from 'url';
const HERE = path.dirname(fileURLToPath(import.meta.url)), DIR = () => process.env.STUDIO_SUPPLY_DIR || path.join(HERE, '..', 'supply');
let list = [], stamp = ''; const open = new Map();
const whole = (x) => x && ['light', 'surface', 'object'].includes(x.kind) && /^[a-z0-9-]{3,80}$/.test(x.id) && /^[\w-][\w.-]*\.(?:hdr|ppm|mesh)$/.test(x.file);
export function stock(kind) {
  const f = path.join(DIR(), 'manifest.json'); let now = ''; try { const s = fs.statSync(f); now = `${f}:${s.mtimeMs}:${s.size}`; } catch { list = []; stamp = ''; return []; }
  if (now !== stamp) { try { list = JSON.parse(fs.readFileSync(f, 'utf8')).items.filter(whole).filter((x) => fs.existsSync(fileOf(x))); } catch { list = []; } stamp = now; }
  return kind ? list.filter((x) => x.kind === kind) : list;
}
export const fileOf = (x) => path.join(DIR(), x.kind, x.file);
export const item = (id) => stock().find((x) => x.id === id) || null;
export const lights = (light) => stock('light').filter((x) => (x.suits || []).includes({ gel: 'night', spot: 'night' }[light] || light)).map((x) => x.id);
export const surfaces = (on) => stock('surface').filter((x) => (x.suits || []).includes(on));
// The object that a request names ("a violin on a wooden table"): the longest name that stands in it as a word.
export function named(text) { const t = String(text || '').toLowerCase(); let best = null, long = 0; for (const x of stock('object')) for (const n of x.names || []) if (n.length > long && new RegExp(`\\b${n}s?\\b`).test(t)) { best = x; long = n.length; } return best; }
const keep = (k, make) => { if (!open.has(k)) { open.set(k, make()); if (open.size > 4) open.delete(open.keys().next().value); } return open.get(k); };
export const surface = (x) => keep(x.id, () => { const b = fs.readFileSync(fileOf(x)), m = b.toString('latin1', 0, 40).match(/^P6\s(\d+)\s(\d+)\s255\s/); if (!m) throw new Error('A surface of the stock is damaged.'); return { w: +m[1], h: +m[2], d: new Uint8Array(b.subarray(m[0].length)) }; });
export const model = (x) => keep(x.id, () => {
  const b = fs.readFileSync(fileOf(x)); if (b.toString('latin1', 0, 4) !== 'MESH') throw new Error('An object of the stock is damaged.'); const n = b.readUInt32LE(4), head = JSON.parse(b.toString('utf8', 8, 8 + n)), o = b.byteOffset + 8 + n, copy = b.buffer.slice(o, b.byteOffset + b.length), f = ([at, len]) => new Float32Array(copy, at, len);
  return head.parts.map((p) => ({ P: f(p.P), N: f(p.N), U: f(p.U), I: new Int32Array(copy, p.I[0], p.I[1]), color: p.color, rough: p.rough, metal: p.metal, image: p.image ? { w: p.image.w, h: p.image.h, d: new Uint8Array(copy, p.image.d[0], p.image.d[1]) } : null }));
});
export const credit = (x) => `${x.title}${x.author ? ` by ${x.author}` : ''} (${x.licence})`;
