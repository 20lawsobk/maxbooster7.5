# Trains the model from nothing on the lessons (run node train/lessons.mjs first), then writes model/model.json.
#   python3 train/train.py --minutes=45      train for that long (numpy only)
#   python3 train/train.py --resume          go on from train/saved/last.npz (same words only)
#   python3 train/train.py --check           compare the hand-written backward pass with numbers, then stop
#   python3 train/train.py --export          only write model/model.json from train/saved/last.npz
import numpy as np, json, sys, time, os, base64; sys.path.insert(0, os.path.dirname(__file__)); from net import init, step, check
D, L, H, T, F, BATCH = 160, 3, 4, 128, 448, 48
arg = {a.split('=')[0].lstrip('-'): (a.split('=') + [''])[1] for a in sys.argv[1:]}
if 'check' in arg: e = check(); print('worst relative gradient error', e); sys.exit(0 if e < 1e-4 else 1)
here = os.path.dirname(os.path.abspath(__file__)); data = here + '/saved/'; vocab = json.load(open(data + 'vocab.json')); V = len(vocab)
b64 = lambda a: base64.b64encode(np.ascontiguousarray(a).tobytes()).decode()
def export(p):
    w = {}
    for k, v in p.items():
        if v.ndim == 2: sc = np.maximum(np.abs(v).max(1), 1e-12) / 127; w[k] = [list(v.shape), b64(np.round(v / sc[:, None]).astype(np.int8)), b64(sc.astype(np.float32))]
        else: sc = max(float(np.abs(v).max()), 1e-12) / 32767; w[k] = [list(v.shape), b64(np.round(v / sc).astype(np.int16)), b64(np.array([sc], np.float32))]
    json.dump({'d': D, 'H': H, 'L': L, 'F': F, 'T': T, 'vocab': vocab, 'w': w}, open(here + '/../model/model.json', 'w'))
if 'export' in arg: z = np.load(data + 'last.npz'); export({k: z[k] for k in z.files}); print('written model/model.json'); sys.exit()
tok = np.fromfile(data + 'tokens.bin', np.uint16); lens = np.fromfile(data + 'lengths.bin', np.uint16).astype(int); heads = np.fromfile(data + 'heads.bin', np.uint8).astype(int)
starts = np.concatenate([[0], np.cumsum(lens)[:-1]]); hold = np.arange(len(lens)) % 50 == 0; train_i = np.where(~hold)[0]; test_i = np.where(hold)[0][:1500]
MIN = float(arg.get('minutes') or 45); rng = np.random.default_rng(5)
# The loss counts only what comes after the head (what to make), since the head is given.
def batch(idx):
    n = lens[idx].max(); X = np.zeros((len(idx), n - 1), int); Y = np.zeros_like(X); W = np.zeros(X.shape, np.float32)
    for r, i in enumerate(idx):
        s = tok[starts[i]:starts[i] + lens[i]].astype(int); X[r, :len(s) - 1] = s[:-1]; Y[r, :len(s) - 1] = s[1:]; W[r, heads[i] - 1:len(s) - 1] = 1
    return X, Y, W
order = train_i[np.argsort(lens[train_i] + rng.random(len(train_i)))]; chunks = [order[i:i + BATCH] for i in range(0, len(order), BATCH)]
p = init(V, D, L, H, T, F)
if 'resume' in arg: z = np.load(data + 'last.npz'); p = {k: z[k].astype(np.float32) for k in z.files}
m = {k: np.zeros_like(v) for k, v in p.items()}; s = {k: np.zeros_like(v) for k, v in p.items()}; t0 = time.time(); log = open(data + 'log.txt', 'a')
def test():
    tot = 0; n = 0
    for i in range(0, len(test_i), 100): X, Y, W = batch(test_i[i:i + 100]); l, _ = step(p, X, Y, W, L, H, False); tot += l * W.sum(); n += W.sum()
    return tot / n
print('numbers in the model:', sum(v.size for v in p.values()), file=log, flush=True)
it = 0; peak = 3e-3 if 'resume' not in arg else 1e-3
while True:
    it += 1; frac = min(1, (time.time() - t0) / (MIN * 60))
    X, Y, W = batch(chunks[rng.integers(len(chunks))]); loss, G = step(p, X, Y, W, L, H)
    lr = peak * min(1, it / 200) * (0.05 + 0.95 * 0.5 * (1 + np.cos(np.pi * frac)))
    gn = np.sqrt(sum((g * g).sum() for g in G.values())); c = min(1, 1 / (gn + 1e-6))
    for k in p:
        g = G[k] * c; m[k] = 0.9 * m[k] + 0.1 * g; s[k] = 0.99 * s[k] + 0.01 * g * g; p[k] -= lr * (m[k] / (1 - 0.9 ** it)) / (np.sqrt(s[k] / (1 - 0.99 ** it)) + 1e-8) + (lr * 0.01 * p[k] if p[k].ndim == 2 else 0)
    if it % 200 == 0 or frac >= 1:
        print(it, round(float(loss), 4), 'held back', round(float(test()), 4), f'{time.time() - t0:.0f}s', file=log, flush=True); np.savez(data + 'last.npz', **p)
    if frac >= 1: break
print('done', it, file=log, flush=True); export(p)
