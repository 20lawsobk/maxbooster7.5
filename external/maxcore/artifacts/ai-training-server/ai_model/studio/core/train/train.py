# Trains the model from nothing on the lessons (run node train/lessons.mjs first), then writes model/model.json.
#   python3 train/train.py --minutes=45      train for that long (numpy only), on every core
#   python3 train/train.py --workers=8       how many cores to use (default: all of them); --steps=300 stops after that many steps
#   python3 train/train.py --out=file.json   write the finished model there instead of model/model.json
#   python3 train/train.py --resume          go on from train/saved/last.npz; new words are added, the rest is kept
#   python3 train/train.py --check           compare the hand-written backward pass with numbers, then stop
#   python3 train/train.py --export          only write model/model.json from train/saved/last.npz
# In parallel: every worker reads its own examples and works out its own corrections at the same time. The corrections are
# added up in shared memory, and each worker then updates its own share of the numbers. All workers hold one and the same model.
import os
for k in ('OPENBLAS_NUM_THREADS', 'OMP_NUM_THREADS', 'MKL_NUM_THREADS'): os.environ[k] = '1' # one thread per worker, so they do not get in each other's way
import numpy as np, json, sys, time, base64, signal, multiprocessing as mp; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); from net import init, step, check
D, L, H, T, F, BATCH = 160, 3, 4, 128, 448, 32
arg = {a.split('=')[0].lstrip('-'): (a.split('=') + [''])[1] for a in sys.argv[1:]}
here = os.path.dirname(os.path.abspath(__file__)); data = here + '/saved/'
b64 = lambda a: base64.b64encode(np.ascontiguousarray(a).tobytes()).decode()
def export(p, vocab):
    w = {}
    for k, v in p.items():
        if v.ndim == 2: sc = np.maximum(np.abs(v).max(1), 1e-12) / 127; w[k] = [list(v.shape), b64(np.round(v / sc[:, None]).astype(np.int8)), b64(sc.astype(np.float32))]
        else: sc = max(float(np.abs(v).max()), 1e-12) / 32767; w[k] = [list(v.shape), b64(np.round(v / sc).astype(np.int16)), b64(np.array([sc], np.float32))]
    out = os.path.abspath(arg.get('out') or here + '/../model/model.json'); tmp = out + '.new'; json.dump({'d': D, 'H': H, 'L': L, 'F': F, 'T': T, 'vocab': vocab, 'w': w}, open(tmp, 'w')); os.replace(tmp, out)
def save(name, **a): np.savez(data + name + '.new.npz', **a); os.replace(data + name + '.new.npz', data + name + '.npz')
def start(vocab, log):
    V = len(vocab); p = init(V, D, L, H, T, F)
    if 'resume' not in arg: return p
    z = np.load(data + 'last.npz'); old = {k: z[k].astype(np.float32) for k in z.files}; f = data + 'last.vocab.json'; ov = json.load(open(f)) if os.path.exists(f) else vocab
    oi = {t: i for i, t in enumerate(ov)}; E = np.tile(old['E'].mean(0), (V, 1)) + np.random.default_rng(5).normal(0, 0.02, (V, D)).astype(np.float32)
    for i, t in enumerate(vocab):
        if t in oi: E[i] = old['E'][oi[t]]
    old['E'] = E.astype(np.float32); print('kept', sum(t in oi for t in vocab), 'words, new', sum(t not in oi for t in vocab), file=log, flush=True); return old
def view(buf, shapes):
    flat = np.frombuffer(buf, np.float32); out = {}; o = 0
    for k, sh in shapes: n = int(np.prod(sh)); out[k] = flat[o:o + n].reshape(sh); o += n
    return flat, out
def run(rank, W, shapes, bufs, ctl, bar, vocab, minutes, peak, parent):
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
    flat, p = view(bufs['p'], shapes); grads = [view(b, shapes)[0] for b in bufs['g']]; c = np.frombuffer(ctl, np.float64); num, sq, tl, tn = c[2:2 + W], c[2 + W:2 + 2 * W], c[2 + 2 * W:2 + 3 * W], c[2 + 3 * W:2 + 4 * W]
    wait = lambda: bar.wait(600); lo, hi = [len(flat) * r // W for r in (rank, rank + 1)]; m = np.zeros(hi - lo, np.float32); s = np.zeros(hi - lo, np.float32); decay = np.concatenate([np.full(int(np.prod(sh)), 0.01 if len(sh) == 2 else 0, np.float32) for _, sh in shapes])[lo:hi]
    tok = np.memmap(data + 'tokens.bin', np.uint16, 'r'); lens = np.fromfile(data + 'lengths.bin', np.uint16).astype(int); heads = np.fromfile(data + 'heads.bin', np.uint8).astype(int)
    starts = np.concatenate([[0], np.cumsum(lens)[:-1]]); own = np.zeros(len(lens), bool); f = data + 'extra.json'; own[json.load(open(f)) if os.path.exists(f) else []] = True; extra = np.where(own)[0]
    hold = np.arange(len(lens)) % 50 == 0; train_i = np.where(~hold & ~own)[0]; test_i = np.where(hold & ~own)[0][:1500]; rng = np.random.default_rng(1000 + rank)
    # The shell's own examples get a share of every batch: two in 32 for a handful, up to a quarter for a hundred or more. Half of
    # that share is new examples; the other half is known lessons with the same head, so new lines join the old ones and do not replace them.
    share = min(BATCH // 8, max(1, -(-len(extra) // 24))) if len(extra) else 0; twins = {}
    if share:
        first = lambda i: tuple(int(t) for t in tok[starts[i]:starts[i] + heads[i]]); want = {first(i) for i in extra}
        for i in train_i[np.isin(heads[train_i], (7, 8))]:
            k = first(i)
            if k in want: twins.setdefault(k, []).append(i)
    def fresh(): a = rng.choice(extra, share); return [*a, *(rng.choice(twins.get(first(i)) or extra) for i in a)]
    # The first steps are small: 200 of them from nothing, far fewer when going on from an earlier model or in a short run.
    warm = 40 if 'resume' in arg else 200; warm = max(5, min(warm, int(arg.get('steps') or 0) // 10)) if arg.get('steps') else warm
    # The loss counts only what comes after the head (what to make), since the head is given.
    def batch(idx):
        n = lens[idx].max(); X = np.zeros((len(idx), n - 1), int); Y = np.zeros_like(X); w = np.zeros(X.shape, np.float32)
        for r, i in enumerate(idx): q = np.asarray(tok[starts[i]:starts[i] + lens[i]], int); X[r, :len(q) - 1] = q[:-1]; Y[r, :len(q) - 1] = q[1:]; w[r, heads[i] - 1:len(q) - 1] = 1
        return X, Y, w
    base = np.random.default_rng(5); order = train_i[np.argsort(lens[train_i] + base.random(len(train_i)))]; chunks = [order[i:i + BATCH] for i in range(0, len(order), BATCH)]; tests = [test_i[i:i + 50] for i in range(0, len(test_i), 50)][rank::W]
    log = open(data + 'log.txt', 'a') if rank == 0 else None; t0 = time.time(); it = 0; shown = 0.0; steps = int(arg.get('steps') or 0); pick = np.random.default_rng(int(t0) if 'resume' in arg else 7) if rank == 0 else None
    # Going on from an earlier model: measure it on today's unseen lessons first, so the end can be compared with the start.
    def unseen(note):
        a = b = 0.0
        for q in tests: X, Y, w = batch(q); l, _ = step(p, X, Y, w, L, H, False); a += l * float(w.sum()); b += float(w.sum())
        tl[rank] = a; tn[rank] = b; wait()
        if rank == 0: print(it, note(), 'held back', round(float(tl.sum() / tn.sum()), 4), f'{time.time() - t0:.0f}s', file=log, flush=True)
        wait()
    if 'resume' in arg: unseen(lambda: 0.0)
    while True:
        it += 1
        if os.getppid() != parent: return # the trainer itself is gone
        # All workers take examples of about the same length, so nobody waits long for the others.
        if rank == 0: c[0] = min(1, max((time.time() - t0) / (minutes * 60), it / steps if steps else 0)); c[1] = pick.random()
        wait(); frac = float(c[0]); near = int(c[1] * len(chunks)); mine = chunks[min(len(chunks) - 1, max(0, near + int(rng.integers(-60, 61))))]
        if share: mine = np.concatenate([mine[2 * share:], fresh()])
        X, Y, w = batch(mine); loss, G = step(p, X, Y, w, L, H); g = grads[rank]; o = 0; num[rank] = w.sum()
        for k, sh in shapes: n = G[k].size; g[o:o + n] = G[k].ravel(); o += n
        wait(); tot = float(num.sum()); part = sum((grads[r][lo:hi] * float(num[r] / tot) for r in range(W)), np.zeros(hi - lo, np.float32)); sq[rank] = float((part.astype(np.float64) ** 2).sum()); tl[rank] = loss * num[rank]
        wait(); part *= float(min(1, 1 / (np.sqrt(sq.sum()) + 1e-6))); shown = float(tl.sum() / tot); lr = float(peak * min(1, it / warm) * (0.05 + 0.95 * 0.5 * (1 + np.cos(np.pi * frac))))
        m *= 0.9; m += 0.1 * part; s *= 0.99; s += 0.01 * part * part; mine_p = flat[lo:hi]; upd = (m / (1 - 0.9 ** it)) / (np.sqrt(s / (1 - 0.99 ** it)) + 1e-8) + decay * mine_p
        wait(); mine_p -= lr * upd; wait()
        if it % 200 == 0 or frac >= 1:
            unseen(lambda: round(shown, 4))
            if rank == 0: save('last', **p); json.dump(vocab, open(data + 'last.vocab.json', 'w'))
            wait()
        if frac >= 1: break
    if rank == 0: print('done', it, file=log, flush=True); export(p, vocab)
if __name__ == '__main__':
    if 'check' in arg: e = check(); print('worst relative gradient error', e); sys.exit(0 if e < 1e-4 else 1)
    vocab = json.load(open(data + 'vocab.json'))
    if 'export' in arg: z = np.load(data + 'last.npz'); export({k: z[k] for k in z.files}, vocab); print('written model/model.json'); sys.exit()
    log = open(data + 'log.txt', 'a'); W = max(1, int(arg.get('workers') or os.cpu_count())); p = start(vocab, log); shapes = [(k, v.shape) for k, v in p.items()]; N = sum(v.size for v in p.values())
    print('numbers in the model:', N, ' workers:', W, file=log, flush=True); ctx = mp.get_context('fork'); bufs = {'p': ctx.RawArray('f', N), 'g': [ctx.RawArray('f', N) for _ in range(W)]}; ctl = ctx.RawArray('d', 2 + 4 * W); bar = ctx.Barrier(W)
    for k, v in view(bufs['p'], shapes)[1].items(): v[...] = p[k]
    peak = float(arg.get('lr') or (3e-3 if 'resume' not in arg else 1.5e-3)); ps = [ctx.Process(target=run, args=(r, W, shapes, bufs, ctl, bar, vocab, float(arg.get('minutes') or 45), peak, os.getpid())) for r in range(W)]
    def halt(*_):
        for q in ps:
            if q.is_alive(): q.terminate()
        print('stopped', file=log, flush=True); os._exit(143)
    for q in ps: q.start()
    signal.signal(signal.SIGTERM, halt); signal.signal(signal.SIGINT, halt)
    # If one worker stops, the rest are stopped too, and the last saved model stays as it was.
    while any(q.is_alive() for q in ps):
        if any(q.exitcode not in (None, 0) for q in ps):
            for q in ps: q.terminate()
            print('a worker stopped; the last saved model is in train/saved/last.npz', file=log, flush=True); sys.exit(1)
        time.sleep(0.3)
