// THE MODEL. A small decoder transformer trained from nothing on the lessons (train/train.py), run here in plain JavaScript.
// Pre-norm blocks: RMS norm, 4-head causal attention, RMS norm, ReLU feed-forward. Embeddings are shared with the output.
// Weights are stored in model/model.json as 8-bit numbers with one scale per row (16-bit for the small vectors), about 1 million in all.
import fs from 'fs';

const i8 = (b64) => { const b = Buffer.from(b64, 'base64'); return new Int8Array(b.buffer, b.byteOffset, b.length); };
const i16 = (b64) => { const b = Buffer.from(b64, 'base64'), c = Buffer.alloc(b.length); b.copy(c); return new Int16Array(c.buffer, c.byteOffset, c.length / 2); };
const f32 = (b64) => { const b = Buffer.from(b64, 'base64'), c = Buffer.alloc(b.length); b.copy(c); return new Float32Array(c.buffer, c.byteOffset, c.length / 4); };

export function load(file) {
  const meta = typeof file === 'object' ? file : JSON.parse(fs.readFileSync(file, 'utf8')), w = {};
  for (const [k, [shape, data, scale]] of Object.entries(meta.w)) {
    const q = shape.length === 1 ? i16(data) : i8(data), s = f32(scale), rows = shape[0], cols = shape[1] || 1, out = new Float32Array(q.length);
    for (let r = 0; r < rows; r++) { const sc = s.length === 1 ? s[0] : s[r]; for (let c = 0; c < cols; c++) out[r * cols + c] = q[r * cols + c] * sc; }
    w[k] = out;
  }
  const M = { d: meta.d, H: meta.H, L: meta.L, F: meta.F, T: meta.T, vocab: meta.vocab, w, id: new Map(meta.vocab.map((t, i) => [t, i])), learned: new Map(), trace: null };
  M.has = (t) => M.id.has(t);
  return M;
}

const rms = (x, g, out) => { let s = 0; for (let i = 0; i < x.length; i++) s += x[i] * x[i]; const k = 1 / Math.sqrt(s / x.length + 1e-5); for (let i = 0; i < x.length; i++) out[i] = x[i] * k * g[i]; return out; };
// out[j] = sum_i x[i] * W[i, j] for W stored rows x cols. Four rows at a time, and rows that count for nothing are left out.
const used = new Int32Array(8192);
const matvec = (x, W, cols, out) => {
  out.fill(0); let n = 0; for (let i = 0; i < x.length; i++) if (x[i]) used[n++] = i;
  let k = 0; for (; k + 3 < n; k += 4) {
    const a = used[k], b = used[k + 1], c = used[k + 2], d = used[k + 3], va = x[a], vb = x[b], vc = x[c], vd = x[d], oa = a * cols, ob = b * cols, oc = c * cols, od = d * cols;
    for (let j = 0; j < cols; j++) out[j] += va * W[oa + j] + vb * W[ob + j] + vc * W[oc + j] + vd * W[od + j];
  }
  for (; k < n; k++) { const v = x[used[k]], o = used[k] * cols; for (let j = 0; j < cols; j++) out[j] += v * W[o + j]; }
  return out;
};
// The sum of a[i] * b[at + i].
const dot = (a, b, at, n) => { let p = 0, q = 0, r = 0, s = 0, i = 0; for (; i + 3 < n; i += 4) { p += a[i] * b[at + i]; q += a[i + 1] * b[at + i + 1]; r += a[i + 2] * b[at + i + 2]; s += a[i + 3] * b[at + i + 3]; } for (; i < n; i++) p += a[i] * b[at + i]; return p + q + r + s; };

// One running sequence, with a memory of keys and values so each new token costs one pass.
export function session(M) {
  const { d, H, L, F, T, w } = M, hd = d / H, V = M.vocab.length, K = [], Vv = [];
  for (let l = 0; l < L; l++) { K.push(new Float32Array(T * d)); Vv.push(new Float32Array(T * d)); }
  const x = new Float32Array(d), h = new Float32Array(d), qkv = new Float32Array(3 * d), att = new Float32Array(d), proj = new Float32Array(d), up = new Float32Array(F), down = new Float32Array(d), sc = new Float32Array(T), logits = new Float32Array(V);
  let n = 0;
  const step = (tok) => {
    if (n >= T) throw new Error('The sequence is longer than the model can hold.');
    const E = w.E, P = w.P; for (let i = 0; i < d; i++) x[i] = E[tok * d + i] + P[n * d + i];
    for (let l = 0; l < L; l++) {
      rms(x, w['n' + l], h); matvec(h, w['q' + l], 3 * d, qkv);
      K[l].set(qkv.subarray(d, 2 * d), n * d); Vv[l].set(qkv.subarray(2 * d), n * d); att.fill(0);
      for (let hh = 0; hh < H; hh++) {
        const o = hh * hd; let mx = -Infinity;
        for (let t = 0; t <= n; t++) { let s = 0; for (let j = 0; j < hd; j++) s += qkv[o + j] * K[l][t * d + o + j]; s /= Math.sqrt(hd); sc[t] = s; if (s > mx) mx = s; }
        let sum = 0; for (let t = 0; t <= n; t++) { sc[t] = Math.exp(sc[t] - mx); sum += sc[t]; }
        for (let t = 0; t <= n; t++) { const a = sc[t] / sum; for (let j = 0; j < hd; j++) att[o + j] += a * Vv[l][t * d + o + j]; }
      }
      matvec(att, w['o' + l], d, proj); for (let i = 0; i < d; i++) x[i] += proj[i];
      rms(x, w['m' + l], h); matvec(h, w['a' + l], F, up); const ab = w['ab' + l]; for (let i = 0; i < F; i++) up[i] = Math.max(0, up[i] + ab[i]);
      matvec(up, w['b' + l], d, down); for (let i = 0; i < d; i++) x[i] += down[i];
    }
    rms(x, w.nf, h); for (let v = 0; v < V; v++) logits[v] = dot(h, E, v * d, d);
    n++; return logits;
  };
  return { step, get length() { return n; } };
}

// Writes tokens after a start. allow(token, soFar) says which tokens may come next; stop(soFar) ends early.
// heat is the temperature; top keeps only the most likely few. Returns the new tokens as words.
export function write(M, start, r, opt = {}) {
  const { allow, stop, heat = 0.8, top = 40, max = 100, ban = [], boost = [] } = opt, liked = new Set(boost.map((t) => M.id.get(t))), s = session(M), V = M.vocab.length, key = start.slice(1, 5).join(' '), bias = M.learned && M.learned.get(key), end = M.id.get('<e>'), never = new Set(['<pad>', '<s>', ...ban].map((t) => M.id.get(t)));
  let lo; for (const t of start) { const i = M.id.get(t); if (i === undefined) throw new Error('The model does not know "' + t + '".'); lo = s.step(i); }
  const out = [], ids = [];
  while (out.length < max && s.length < M.T) {
    // The most likely few, best first, found in one pass.
    const pick = []; let found = 0;
    for (let v = 0; v < V; v++) {
      if (never.has(v) || (allow && !allow(M.vocab[v], out))) continue; found++;
      const x = lo[v] / Math.max(0.05, heat) + (bias ? bias.get(v) || 0 : 0) + (liked.has(v) ? 1.5 : 0); if (pick.length === top && x <= pick[top - 1][0]) continue;
      let at = pick.length; while (at > 0 && pick[at - 1][0] < x) at--; pick.splice(at, 0, [x, v]); if (pick.length > top) pick.pop();
    }
    if (!found) break;
    const mx = pick[0][0]; let sum = 0; for (const p of pick) sum += (p[0] = Math.exp(p[0] - mx));
    let u = r() * sum, v = pick[pick.length - 1][1]; for (const p of pick) { u -= p[0]; if (u <= 0) { v = p[1]; break; } }
    if (v === end) break;
    // opt.odds collects how likely the model itself found each word, before heat and choices: low means it was unsure.
    if (opt.odds) { let z = 0; for (let k = 0; k < V; k++) z += Math.exp(lo[k] - lo[pick[0][1]]); opt.odds.push(Math.exp(lo[v] - lo[pick[0][1]]) / z); }
    out.push(M.vocab[v]); ids.push(v); if (stop && stop(out)) break; if (s.length >= M.T) break; lo = s.step(v);
  }
  if (M.trace) M.trace.push([key, ids]);
  return out;
}
