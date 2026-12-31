# Trains the part of src/say.js that sounds out unknown words: letters are lined up with sounds by counting (EM), then a small network
# learns the sound of each letter from its neighbors. numpy only. Run node train/words.mjs first.
import numpy as np, json, gzip, base64, os, collections, math
here = os.path.dirname(os.path.abspath(__file__)); rows = [l.split() for l in open(here + '/data/spell.txt')]; rows = [(r[0], r[1:]) for r in rows if len(r) - 1 <= 2 * len(r[0]) and len(r[0]) < 18]; rng = np.random.default_rng(3); SIDE = 4
# 1. which letter makes which sounds: each letter takes none, one or two
P = collections.defaultdict(lambda: 1.0)
def align(w, p, count=None):
    n, m = len(w), len(p); best = {(0, 0): (0.0, None)}
    for i in range(n):
        for j in range(m + 1):
            if (i, j) not in best: continue
            s = best[i, j][0]
            for k in (0, 1, 2):
                if j + k > m or m - j - k > 2 * (n - i - 1): continue
                g = ' '.join(p[j:j + k]); c = s + math.log(P[w[i], g]); q = best.get((i + 1, j + k))
                if q is None or c > q[0]: best[i + 1, j + k] = (c, (i, j, g))
    if (n, m) not in best: return None
    out = []; k = (n, m)
    while best[k][1]: a, b, g = best[k][1]; out.append(g); k = (a, b)
    return out[::-1]
strip = lambda p: [x.rstrip('012') for x in p]
for it in range(5):
    c = collections.Counter(); sub = rows if it > 2 else rows[::6]
    for w, p in sub:
        if it == 0:
            for i, ch in enumerate(w):
                j = i * len(p) // len(w)
                for q in p[max(0, j - 1):j + 2]: c[ch, q.rstrip('012')] += 1
            continue
        a = align(w, strip(p))
        if a: c.update(zip(w, a))
    tot = collections.Counter()
    for (ch, g), v in c.items(): tot[ch] += v
    P = collections.defaultdict(lambda: 1e-6, {(ch, g): (v + 0.1) / (tot[ch] + 5) for (ch, g), v in c.items()})
    for ch in 'abcdefghijklmnopqrstuvwxyz': P[ch, ''] = max(P[ch, ''], 0.02 if it else 0.05)
data = []; freq = collections.Counter()
for w, p in rows:
    a = align(w, strip(p))
    if not a: continue
    o = []; j = 0
    for g in a: k = len(g.split()); o.append(' '.join(p[j:j + k])); j += k
    data.append((w, o)); freq.update(o)
OUT = [''] + [g for g, v in freq.most_common() if g and v >= 12]; idx = {g: i for i, g in enumerate(OUT)}; O = len(OUT); data = [(w, [idx.get(g, 0) for g in o]) for w, o in data if sum(g not in idx for g in o) == 0]; rng.shuffle(data); print(len(data), 'words lined up,', O, 'kinds of sounds')
def table(ds):
    X = []; Y = []; W = []
    for wi, (w, o) in enumerate(ds):
        L = len(w); c = [0] * SIDE + [ord(x) - 96 for x in w] + [0] * SIDE
        for i in range(L): X.append([j * 27 + c[i + j] for j in range(2 * SIDE + 1)] + [(2 * SIDE + 1) * 27 + (o[i - 1] if i else O), (2 * SIDE + 1) * 27 + O + 1 + (o[i - 2] if i > 1 else O)]); Y.append(o[i]); W.append(wi)
    return np.array(X), np.array(Y), np.array(W)
test, tr = data[:4000], data[4000:]; X, Y, _ = table(tr); I = (2 * SIDE + 1) * 27 + 2 * (O + 1); Hn = 224; A = rng.normal(0, 0.05, (I, Hn)).astype(np.float32); a = np.zeros(Hn, np.float32); B = rng.normal(0, 0.05, (Hn, O)).astype(np.float32); b = np.zeros(O, np.float32); par = [A, a, B, b]; m = [np.zeros_like(x) for x in par]; v = [np.zeros_like(x) for x in par]; t = 0; BS = 512; EP = 9; N = len(Y)
for ep in range(EP):
    o = rng.permutation(N); ls = 0
    for s in range(0, N - BS, BS):
        k = o[s:s + BS]; x = X[k]; h0 = A[x].sum(1) + a; h = np.maximum(h0, 0); keep = (rng.random(h.shape) > 0.15) / 0.85; h = (h * keep).astype(np.float32); z = h @ B + b; z -= z.max(1, keepdims=True); e = np.exp(z); e /= e.sum(1, keepdims=True); ls += -np.log(e[np.arange(BS), Y[k]] + 1e-9).mean(); e[np.arange(BS), Y[k]] -= 1; e /= BS; gB = h.T @ e; gb = e.sum(0); gh = (e @ B.T) * (h0 > 0) * keep; gA = np.zeros_like(A); np.add.at(gA, x.ravel(), np.repeat(gh, x.shape[1], 0).astype(np.float32)); t += 1; lr = 2.2e-3 * min(1, t / 300) * (0.03 + 0.97 * 0.5 * (1 + math.cos(math.pi * t / (EP * N / BS))))
        for i, g in enumerate((gA, gh.sum(0), gB, gb)): m[i] = 0.9 * m[i] + 0.1 * g; v[i] = 0.99 * v[i] + 0.01 * g * g; par[i] -= (lr * m[i] / (1 - 0.9 ** t) / (np.sqrt(v[i] / (1 - 0.99 ** t)) + 1e-8)).astype(np.float32)
    ok = ok2 = 0
    for w, y in test[:2500]:
        L = len(w); c = [0] * SIDE + [ord(q) - 96 for q in w] + [0] * SIDE; r = []
        for i in range(L): xi = [j * 27 + c[i + j] for j in range(2 * SIDE + 1)] + [(2 * SIDE + 1) * 27 + (r[-1] if i else O), (2 * SIDE + 1) * 27 + O + 1 + (r[-2] if i > 1 else O)]; r.append(int((np.maximum(A[xi].sum(0) + a, 0) @ B + b).argmax()))
        g = ' '.join(OUT[q] for q in r if q); u = ' '.join(OUT[q] for q in y if q); ok += g == u; ok2 += ''.join(q for q in g if not q.isdigit()) == ''.join(q for q in u if not q.isdigit())
    print('round', ep + 1, 'loss', round(ls / (N // BS), 3), 'words never seen: right', round(ok / 25, 1), '%, sounds right', round(ok2 / 25, 1), '%', flush=True)
q = lambda x: {'k': float(np.abs(x).max() / 127), 'b': base64.b64encode(np.round(x / (np.abs(x).max() / 127)).astype(np.int8).tobytes()).decode()}
gzip.open(here + '/../voice/spell.gz', 'wt').write(json.dumps({'out': OUT, 'hidden': Hn, 'side': SIDE, 'A': q(A), 'a': q(a), 'B': q(B), 'b': q(b)}))
