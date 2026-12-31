// The stage's host: loads stage/stage.wasm and hands it layers, photographs, words and settings. One per worker.
import fs from 'fs'; import path from 'path'; import { fileURLToPath } from 'url';
const WASM = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'stage', 'stage.wasm'); let code = null;
export function openStage(W, H) {
  code ||= new WebAssembly.Module(fs.readFileSync(WASM)); const X = new WebAssembly.Instance(code, {}).exports, mem = () => X.memory.buffer, need = (n) => { const p = X.alloc(n) >>> 0; if (!p) throw new Error('The film needs more memory than there is.'); return p; };
  const n = W * H, A = need(n * 16), B = need(n * 16), C = need(n * 16), OUT = need(n * 3 + 64), P = need(256), words = new Map(); let base = X.mark(), floor = base; const sets = new Map();
  return {
    X, W, H, A, B, C,
    // Layers of one shot, kept until too many shots are held.
    hold(key, make) { if (sets.has(key)) return sets.get(key); if (sets.size >= 2 || (words.size > 400)) { X.release(base); sets.clear(); words.clear(); } const got = make(), list = got.map((L) => { if (!L) return null; const q = need(L.d.length * 4); new Float32Array(mem(), q, L.d.length).set(L.d); let sp = 0; if (!L.solid) { sp = need(L.H * 8); X.spans(q, L.W, L.H, sp); } return { q, sp, W: L.W, H: L.H }; }); sets.set(key, list); return list; },
    lay(to, L, z, ox, oy, turn = 0, gain = 1, first = false) { X.lay(to, W, H, L.q, L.sp, L.W, L.H, z, ox, oy, Math.cos(turn), Math.sin(turn), gain, first ? 1 : 0); },
    walk(to, L, fit, zf, zn, px, py, ox, oy) { X.walk(to, W, H, L.q, L.W, L.H, fit, zf, zn, px, py, ox, oy); },
    air(to, t, kind, count, seed, c, amount, hit = 0) { X.air(to, W, H, t, { dust: 0, rain: 1, snow: 2, sparks: 3, bokeh: 4 }[kind], count, seed, c[0], c[1], c[2], amount, hit); },
    turn(to, a, b, kind, k) { X.turn(to, a, b, W, H, { melt: 0, whip: 1, push: 2, flash: 3, wipe: 4, lift: 5 }[kind] ?? 0, k); },
    develop(from, p, seed) { new Float32Array(mem(), P, p.length).set(p); X.develop(OUT, from, W, H, P, seed); },
    stamp(w, x, y, z = 1, a = 1) { let q = words.get(w.id); if (!q) { q = need(w.d.length); new Uint8Array(mem(), q, w.d.length).set(w.d); words.set(w.id, q); } X.stamp(OUT, W, H, q, w.W, w.H, x, y, z, a); },
    out: () => Buffer.from(new Uint8Array(mem(), OUT, n * 3)),
  };
}
