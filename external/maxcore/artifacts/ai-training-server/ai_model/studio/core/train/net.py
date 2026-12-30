# The model: a small decoder transformer, written out by hand in numpy, trained from nothing. Forward and backward pass, no framework.
# Each block: RMS norm, 4-head causal attention, RMS norm, ReLU feed-forward. The embedding table is also the output layer.
import numpy as np
f32 = np.float32
def rms(x, g):
    r = 1 / np.sqrt((x * x).mean(-1, keepdims=True) + 1e-5); n = x * r; return n * g, (n, r)
def drms(dy, g, c):
    n, r = c; dg = (dy * n).sum(tuple(range(dy.ndim - 1))); dn = dy * g
    return r * (dn - n * (dn * n).mean(-1, keepdims=True)), dg
def init(V, D, L, H, T, F, seed=1):
    r = np.random.default_rng(seed); p = {'E': r.normal(0, 0.02, (V, D)), 'P': r.normal(0, 0.01, (T, D)), 'nf': np.ones(D)}
    for l in range(L):
        p[f'n{l}'] = np.ones(D); p[f'm{l}'] = np.ones(D); p[f'q{l}'] = r.normal(0, 0.02, (D, 3 * D)); p[f'o{l}'] = r.normal(0, 0.02 / np.sqrt(2 * L), (D, D))
        p[f'a{l}'] = r.normal(0, 0.02, (D, F)); p[f'ab{l}'] = np.zeros(F); p[f'b{l}'] = r.normal(0, 0.02 / np.sqrt(2 * L), (F, D))
    return {k: v.astype(f32) for k, v in p.items()}
def step(p, ids, tgt, w, L, H, grad=True):
    B, T = ids.shape; D = p['E'].shape[1]; F = p['ab0'].shape[0]; dh = D // H; root = float(np.sqrt(dh)) # a plain number keeps the arrays 32-bit
    x = p['E'][ids] + p['P'][:T]; cache = []
    mask = np.triu(np.full((T, T), -1e9, p['E'].dtype), 1)
    for l in range(L):
        h, c1 = rms(x, p[f'n{l}']); qkv = h @ p[f'q{l}']; q, k, v = [z.reshape(B, T, H, dh).transpose(0, 2, 1, 3) for z in np.split(qkv, 3, -1)]
        a = q @ k.transpose(0, 1, 3, 2) / root + mask; a = np.exp(a - a.max(-1, keepdims=True)); a /= a.sum(-1, keepdims=True)
        o = (a @ v).transpose(0, 2, 1, 3).reshape(B, T, D); x = x + o @ p[f'o{l}']
        h2, c2 = rms(x, p[f'm{l}']); u = h2 @ p[f'a{l}'] + p[f'ab{l}']; g = np.maximum(u, 0); x = x + g @ p[f'b{l}']
        cache.append((h, c1, q, k, v, a, o, h2, c2, u, g))
    # Only the places that count are turned into words: the head and the padding are skipped.
    xf, cf = rms(x, p['nf']); at = np.nonzero(w > 0); xs = xf[at]; ws = w[at]; ts = tgt[at]; n = max(float(w.sum()), 1.0); row = np.arange(len(ts))
    z = xs @ p['E'].T; z -= z.max(-1, keepdims=True); e = np.exp(z); e /= e.sum(-1, keepdims=True); loss = float(-(np.log(e[row, ts] + 1e-30) * ws).sum()) / n
    if not grad: return loss, None
    G = {k: np.zeros_like(v) for k, v in p.items()}; e[row, ts] -= 1; e *= (ws / n)[:, None].astype(e.dtype)
    G['E'] += e.T @ xs; dxf = np.zeros_like(xf); dxf[at] = e @ p['E']; dx, G['nf'] = drms(dxf, p['nf'], cf)
    for l in reversed(range(L)):
        h, c1, q, k, v, a, o, h2, c2, u, g = cache[l]
        G[f'b{l}'] = g.reshape(-1, F).T @ dx.reshape(-1, D); du = (dx @ p[f'b{l}'].T) * (u > 0)
        G[f'ab{l}'] = du.sum((0, 1)); G[f'a{l}'] = h2.reshape(-1, D).T @ du.reshape(-1, F); d, G[f'm{l}'] = drms(du @ p[f'a{l}'].T, p[f'm{l}'], c2); dx = dx + d
        G[f'o{l}'] = o.reshape(-1, D).T @ dx.reshape(-1, D); do = (dx @ p[f'o{l}'].T).reshape(B, T, H, dh).transpose(0, 2, 1, 3)
        da = do @ v.transpose(0, 1, 3, 2); dv = a.transpose(0, 1, 3, 2) @ do; ds = a * (da - (da * a).sum(-1, keepdims=True)) / root
        dq = ds @ k; dk = ds.transpose(0, 1, 3, 2) @ q; dqkv = np.concatenate([t.transpose(0, 2, 1, 3).reshape(B, T, D) for t in (dq, dk, dv)], -1)
        G[f'q{l}'] = h.reshape(-1, D).T @ dqkv.reshape(-1, 3 * D); d, G[f'n{l}'] = drms(dqkv @ p[f'q{l}'].T, p[f'n{l}'], c1); dx = dx + d
    flat = ids.ravel(); order = np.argsort(flat, kind='stable'); u, first = np.unique(flat[order], return_index=True)
    G['E'][u] += np.add.reduceat(dx.reshape(-1, D)[order], first, axis=0); G['P'][:T] += dx.sum(0)
    return loss, G
def check():
    p = {k: v.astype(np.float64) for k, v in init(11, 8, 2, 2, 6, 12).items()}; r = np.random.default_rng(3); ids = r.integers(0, 11, (2, 6)); tgt = r.integers(0, 11, (2, 6)); w = (r.random((2, 6)) > 0.3).astype(float)
    for k in p: p[k] += r.normal(0, 0.05, p[k].shape)
    _, G = step(p, ids, tgt, w, 2, 2); worst = 0
    for k in p:
        for i in r.choice(p[k].size, min(6, p[k].size), replace=False):
            o = p[k].flat[i]; p[k].flat[i] = o + 1e-6; a, _ = step(p, ids, tgt, w, 2, 2, False); p[k].flat[i] = o - 1e-6; b, _ = step(p, ids, tgt, w, 2, 2, False); p[k].flat[i] = o
            num = (a - b) / 2e-6; worst = max(worst, abs(num - G[k].flat[i]) / (abs(num) + abs(G[k].flat[i]) + 1e-9))
    return worst
