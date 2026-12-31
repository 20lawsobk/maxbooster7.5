# Finds where every sound starts and ends in a set of recordings with their texts: a chain of simple models (three states a sound, a few
# Gaussians a state) that starts from nothing and is lined up with the recordings again and again until it fits. numpy; numba makes it fast.
import numpy as np, json, subprocess, os, sys, time, math
try: from numba import njit, prange
except ImportError:
    prange = range
    def njit(*a, **k): return a[0] if a and callable(a[0]) else (lambda f: f)
here = os.path.dirname(os.path.abspath(__file__)); R = 24000
PH = ['_'] + 'B CH D DH F G HH JH K L M N NG P R S SH T TH V W Y Z ZH AA AE AH AO AW AY EH ER EY IH IY OW OY UH UW'.split(); PI_ = {p: i for i, p in enumerate(PH)}
def mel(n, fft, rate, lo=60, hi=8000):
    m = lambda f: 2595 * np.log10(1 + f / 700); f = 700 * (10 ** (np.linspace(m(lo), m(min(hi, rate / 2)), n + 2) / 2595) - 1); b = np.arange(fft // 2 + 1) * rate / fft; F = np.zeros((n, len(b)), np.float32)
    for i in range(n): F[i] = np.maximum(0, np.minimum((b - f[i]) / (f[i + 1] - f[i]), (f[i + 2] - b) / (f[i + 2] - f[i + 1])))
    return F
FFT, WIN = 1024, 600; FB = mel(28, FFT, R); DCT = np.cos(np.pi / 28 * (np.arange(28) + 0.5)[None] * np.arange(13)[:, None]).astype(np.float32) * math.sqrt(2 / 28); HAM = np.hamming(WIN).astype(np.float32)
def cepstra(x, hop):
    x = x.astype(np.float32) / 32768; x = np.append(x[0], x[1:] - 0.97 * x[:-1]); n = 1 + len(x) // hop; x = np.pad(x, (WIN // 2, WIN)); i = np.arange(n)[:, None] * hop + np.arange(WIN)[None]; P = np.abs(np.fft.rfft(x[i] * HAM, FFT)) ** 2; return (np.log(P.astype(np.float32) @ FB.T + 1e-7) @ DCT.T).astype(np.float32)
def feats(x, hop):
    c = cepstra(x, hop); k = 2 if hop > 200 else 4; d = lambda y: (np.roll(np.pad(y, ((k, k), (0, 0)), 'edge'), -k, 0) - np.roll(np.pad(y, ((k, k), (0, 0)), 'edge'), k, 0))[k:-k]; a = d(c); return np.concatenate([c, a, d(a)], 1)
@njit(parallel=True, fastmath=True, cache=True)
def score(X, mu, iv, gc, need):
    T, D = X.shape; S, M = gc.shape; o = np.full((T, S), -1e9, np.float32)
    for t in prange(T):
        for s in range(S):
            if not need[s]: continue
            best = -1e30
            for m in range(M):
                q = gc[s, m]
                for d in range(D): e = X[t, d] - mu[s, m, d]; q -= 0.5 * e * e * iv[s, m, d]
                if q > best: best = q
            o[t, s] = best
    return o
@njit(cache=True, fastmath=True)
def best_path(L, st, pred, np_, first, last):
    T = L.shape[0]; S = len(st); D = np.full(S, -1e30); bk = np.zeros((T, S), np.int16)
    for i in range(S):
        if first[i]: D[i] = L[0, st[i]]
    for t in range(1, T):
        E = np.full(S, -1e30)
        for s in range(S):
            b = D[s]; k = s
            for j in range(np_[s]):
                q = pred[s, j]
                if D[q] > b: b = D[q]; k = q
            E[s] = b + L[t, st[s]]; bk[t, s] = k
        D = E
    e = -1; b = -1e31
    for s in range(S):
        if last[s] and D[s] > b: b = D[s]; e = s
    p = np.zeros(T, np.int32); p[T - 1] = e
    for t in range(T - 1, 0, -1): p[t - 1] = bk[t, p[t]]
    return p, b
def graph(words):
    st, pr, info = [], [], []
    def chain(ph, starts, tag):
        for k in range(3): st.append(PI_[ph] * 3 + k); pr.append(list(starts) if k == 0 else [len(st) - 2]); info.append(tag)
        return len(st) - 1
    s0 = chain('_', [], (-1, 0, 0)); ends = [s0]; first = [0]
    for wi, w in enumerate(words):
        ne = []
        for vi, way in enumerate(w['ways']):
            e = ends
            for pi, p in enumerate(way):
                a = len(st); l = chain(p.rstrip('012'), e, (wi, vi, pi)); e = [l]
                if wi == 0 and pi == 0: first.append(a)
            ne += e
        sil = chain('_', ne, (wi, -1, 0)); ends = ne + [sil]
    f = np.zeros(len(st), bool); f[first] = True; l = np.zeros(len(st), bool); l[ends] = True; n = np.array([len(x) for x in pr]); P = np.zeros((len(st), max(1, n.max())), np.int32)
    for i, x in enumerate(pr): P[i, :len(x)] = x
    return np.array(st), P, n, f, l, info
def flat(words, T): # first guess: every sound equally long, silence at both ends
    ph = ['_']
    for w in words: ph += [p.rstrip('012') for p in w['ways'][0]] + (['_'] if w['pause'] >= 2 else [])
    s = np.array([PI_[p] * 3 + k for p in ph for k in range(3)]); return s[np.minimum(len(s) - 1, np.arange(T) * len(s) // T)]
def fit(X, Z, S, old=None, M=1):
    D = X.shape[1]; gv = X.var(0) + 1e-3; mu = np.zeros((S, M, D), np.float32); iv = np.ones((S, M, D), np.float32); gc = np.full((S, M), -1e9, np.float32); o = np.argsort(Z, kind='stable'); c = np.bincount(Z, minlength=S); e = np.cumsum(c); rng = np.random.default_rng(1)
    for s in range(S):
        x = X[o[e[s] - c[s]:e[s]]]
        if len(x) < 8: mu[s] = X.mean(0) if len(x) == 0 else x.mean(0); iv[s] = 1 / gv; gc[s] = -0.5 * (np.log(gv).sum() + D * 1.8379) - math.log(M); continue
        k = min(M, max(1, len(x) // 40)); C = x[rng.choice(len(x), k, replace=False)] if k > 1 else x.mean(0)[None]
        sd = 1 / np.sqrt(x.var(0) + 0.01 * gv); y = x * sd; cy = C * sd
        for _ in range(6 if k > 1 else 0):
            a = ((y ** 2).sum(1)[:, None] - 2 * y @ cy.T + (cy ** 2).sum(1)[None]).argmin(1); cy = np.stack([y[a == j].mean(0) if (a == j).sum() > 3 else y[rng.integers(len(y))] for j in range(k)])
        a = ((y ** 2).sum(1)[:, None] - 2 * y @ cy.T + (cy ** 2).sum(1)[None]).argmin(1) if k > 1 else np.zeros(len(x), int)
        for j in range(k):
            q = x[a == j]
            if len(q) < 5: continue
            v = np.maximum((q.var(0) * len(q) + 10 * x.var(0)) / (len(q) + 10), 0.02 * gv); mu[s, j] = q.mean(0); iv[s, j] = 1 / v; gc[s, j] = math.log(len(q) / len(x)) - 0.5 * (np.log(v).sum() + D * 1.8379)
    return mu, iv, gc
def align(pcm, meta, log=print):
    n = [m['n'] for m in meta]; o = np.concatenate([[0], np.cumsum(n)]); wav = [pcm[o[i]:o[i + 1]] for i in range(len(n))]; words = json.loads(subprocess.run(['node', here + '/phones.mjs'], input=json.dumps([m['text'] for m in meta]), capture_output=True, text=True, check=True).stdout); G = [graph(w) for w in words]; S = len(PH) * 3; t0 = time.time()
    norm = lambda F: [(f - A) / B for f in F]
    F = [feats(w, 240) for w in wav]; Q = np.concatenate(F); A, B = Q.mean(0), Q.std(0); F = norm(F); X = np.concatenate(F); Z = np.concatenate([flat(w, len(f)) for w, f in zip(words, F)]); need = [np.isin(np.arange(S), g[0]) for g in G]
    for it, M in enumerate([1, 1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 4]):
        mu, iv, gc = fit(X, Z, S, M=M); z = []; tot = 0
        for f, g, nd in zip(F, G, need): p, b = best_path(score(f, mu, iv, gc, nd), *g[:5]); z.append(g[0][p]); tot += b
        Z = np.concatenate(z); log('  pass', it + 1, 'fit', round(tot / len(X), 3), f'{time.time() - t0:.0f}s')
    out = []
    for w, g, nd, ws, q in zip(wav, G, need, words, n):
        f = (feats(w, 120) - A) / B; f[:, 13:26] *= 1; p, b = best_path(score(f.astype(np.float32), mu, iv, gc, nd), *g[:5]); seg = []; last = None; quality = b / len(f)
        for t, s in enumerate(p):
            tag = g[5][s]
            if tag != last: seg.append([PH[g[0][s] // 3], t * 120, 0, tag]); last = tag
            seg[-1][2] = min(q, (t + 1) * 120)
        out.append({'words': ws, 'seg': seg, 'fit': float(quality)})
    return out
if __name__ == '__main__':
    v = sys.argv[1]; pcm = np.fromfile(v + '.pcm', np.int16); meta = json.load(open(v + '.json')); r = align(pcm, meta); json.dump(r, open(v + '.align.json', 'w')); s = r[5]['seg']; print(meta[5]['text']); print(' '.join(f"{x[0]}:{(x[2] - x[1]) / 24:.0f}" for x in s)); fi = np.array([x['fit'] for x in r]); print('fit', np.percentile(fi, [1, 10, 50, 90]).round(2))
