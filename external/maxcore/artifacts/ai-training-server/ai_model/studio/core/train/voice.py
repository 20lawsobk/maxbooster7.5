# Makes a voice from recordings of one person. Two ways to run it:
#   python3 train/voice.py NAME recordings/          a folder of sound files, each with its words in a .txt of the same name
#   python3 train/voice.py NAME file.pcm             (24 kHz 16-bit mono, with file.json: [{ "n": samples, "text": ... }])
# About 20 minutes is the least that sounds connected; an hour is good. Only use recordings of yourself, or of someone who agreed to it.
# What it does: lines up every sound (train/align.py), measures pitch and tone, and trains a small network that learns how long, how high
# and with what color this person says each sound in its place. src/voice.js then speaks new text from the person's own sounds.
import numpy as np, json, sys, os, subprocess, glob, gzip, base64, math, time
from align import align, cepstra, njit, prange, PH, PI_, R
here = os.path.dirname(os.path.abspath(__file__)); VO = set('AA AE AH AO AW AY EH ER EY IH IY OW OY UH UW'.split()); VOICED = VO | set('B D DH G JH L M N NG R V W Y Z ZH'.split())
def gather(path):
    if path.endswith('.pcm'): return np.fromfile(path, np.int16), json.load(open(path[:-4] + '.json'))
    a, m = [], []
    for f in sorted(glob.glob(path + '/**/*.*', recursive=True)):
        t = os.path.splitext(f)[0] + '.txt'
        if f.endswith('.txt') or not os.path.exists(t): continue
        x = np.frombuffer(subprocess.run(['ffmpeg', '-v', 'error', '-i', f, '-ac', '1', '-ar', str(R), '-f', 's16le', '-'], capture_output=True).stdout, np.int16)
        if len(x) > R // 2: a.append(x); m.append({'n': len(x), 'text': open(t, encoding='utf8').read().strip(), 'id': os.path.basename(f)})
    return np.concatenate(a), m
# Room noise out (only where the room is louder than -70 dB), rumble out, every line at one level.
def tidy(pcm, meta):
    out = []; o = 0; N, H = 1024, 256; w = np.sqrt(np.hanning(N + 1)[:N]).astype(np.float32); spec = []
    for m in meta:
        x = pcm[o:o + m['n']].astype(np.float32) / 32768; o += m['n']; n = max(1, 1 + (len(x) - 1) // H); y = np.pad(x, (N // 2, N)); i = np.arange(n + 3)[:, None] * H + np.arange(N)[None]; y = np.pad(y, (0, max(0, i.max() + 1 - len(y)))); spec.append((len(x), np.fft.rfft(y[i] * w).astype(np.complex64)))
    P = np.concatenate([np.abs(s[1][::7]) ** 2 for s in spec]); e = P.sum(1); q = P[e <= np.percentile(e[e > np.percentile(e, 1)], 6)].mean(0); level = 10 * np.log10(q.sum() / N / N * 2 + 1e-12); f = np.arange(N // 2 + 1) * R / N; hp = np.clip((f - 45) / 35, 0, 1); print('  room noise', round(float(level)), 'dB')
    for L, S in spec:
        if level > -78: M = np.abs(S) ** 2; k = np.ones(5) / 5; Ms = np.apply_along_axis(lambda z: np.convolve(z, k, 'same'), 1, M); g = np.maximum(0.12, 1 - 2.2 * q / (Ms + 1e-12)); g = (g + np.roll(g, 1, 0) + np.roll(g, -1, 0)) / 3; S = S * g
        y = np.fft.irfft(S * hp, N).astype(np.float32) * w; z = np.zeros(len(y) * H + N, np.float32)
        for t in range(len(y)): z[t * H:t * H + N] += y[t]
        x = z[N // 2:N // 2 + L] / 2; fr = x[:len(x) // 480 * 480].reshape(-1, 480); en = (fr ** 2).mean(1); lv = math.sqrt(en[en > np.percentile(en, 60)].mean() + 1e-9); out.append(np.clip(x * (0.11 / lv) * 32768, -32767, 32767).astype(np.int16))
    return np.concatenate(out)
@njit(cache=True, fastmath=True)
def ncc(x, hop, lo, hi, W):
    T = len(x) // hop; K = hi - lo + 1; C = np.zeros((T, K), np.float32)
    for t in range(T):
        a = t * hop - W // 2
        for k in range(K):
            L = lo + k; s = p = q = 1e-3; i0 = a - L // 2
            if i0 < 0 or i0 + W + L >= len(x): continue
            for i in range(0, W, 2): u = x[i0 + i]; v = x[i0 + i + L]; s += u * v; p += u * u; q += v * v
            C[t, k] = s / math.sqrt(p * q)
    return C
@njit(cache=True, fastmath=True)
def track(C, lo, uv, jump):
    T, K = C.shape; D = np.zeros(K + 1); B = np.zeros((T, K + 1), np.int16)
    for t in range(T):
        E = np.zeros(K + 1); bu = D[K]; ku = K; m = -1e9; mi = 0
        for k in range(K):
            if D[k] > m: m = D[k]; mi = k
        if m - 0.25 > bu: bu = m - 0.25; ku = mi
        E[K] = bu + uv; B[t, K] = ku
        for k in range(K):
            b = D[K] - 0.25; bi = K
            for j in range(max(0, k - 6), min(K, k + 7)):
                q = D[j] - jump * abs(math.log((lo + j) / (lo + k)))
                if q > b: b = q; bi = j
            E[k] = b + C[t, k] - 0.0006 * k; B[t, k] = bi
        D = E
    p = np.zeros(T, np.int16); p[T - 1] = np.argmax(D)
    for t in range(T - 1, 0, -1): p[t - 1] = B[t, p[t]]
    return p
def pitch(x): # Hz every 5 ms, 0 where the voice cords rest
    y = x.astype(np.float32); y = np.convolve(y, np.hanning(17) / np.hanning(17).sum(), 'same')[::3].astype(np.float32); r = R // 3; lo, hi = r // 420, r // 62; C = ncc(y, r // 200, lo, hi, r // 40); p = track(C, lo, 0.52, 2.0); K = C.shape[1]; f = np.zeros(len(p), np.float32); v = p < K
    for t in np.where(v)[0]:
        k = p[t]; d = 0.0
        if 0 < k < K - 1: a, b, c = C[t, k - 1], C[t, k], C[t, k + 1]; d = 0.5 * (a - c) / (a - 2 * b + c - 1e-9); d = max(-0.5, min(0.5, d))
        f[t] = r / (lo + k + d)
    return f
@njit(cache=True, fastmath=True)
def marks(x, f, hop): # one mark per opening of the voice cords, on the strongest swing; every 5 ms elsewhere
    out = []; n = len(x); t = 0; on = False
    while t < n - 1:
        k = min(len(f) - 1, t // hop); h = f[k]
        if h <= 0: on = False; out.append(-t - 1); t += hop; continue
        T = int(24000 / h)
        if not on:
            a = t; b = min(n, t + T); m = a
            for i in range(a, b):
                if x[i] > x[m]: m = i
            if out and m - abs(out[-1]) < T // 3: m = min(n - 1, abs(out[-1]) + T // 2)
            on = True
        else:
            g = t + T; a = max(t + T // 2, g - T // 6); b = min(n, g + T // 6 + 1); m = min(g, n - 1); best = -1e30
            for i in range(a, b):
                q = x[i] * (1 - 0.8 * abs(i - g) / T)
                if q > best: best = q; m = i
        out.append(m + 1); t = m
        if m >= n - 1: break
    return np.array(out)
IN = len(PH) * 5 + 40
def context(seg, words): # what is known of a sound before it is said: itself, its neighbors, stress, its place in word and line
    n = len(seg); P = [PI_[s[0]] for s in seg]; X = np.zeros((n, IN), np.float32); phr = np.cumsum([s[0] == '_' for s in seg]); st = []
    for s in seg:
        w, v, i = s[3]; q = words[w]['ways'][v][i] if s[0] != '_' else ''; st.append(int(q[-1]) if q and q[-1].isdigit() else -1)
    for i in range(n):
        for d in range(-2, 3): X[i, (d + 2) * len(PH) + (P[i + d] if 0 <= i + d < n else 0)] = 1
        b = len(PH) * 5; s = seg[i]
        if s[0] == '_': continue
        w, v, k = s[3]; L = len(words[w]['ways'][v]); m = np.where(phr == phr[i])[0]; m = [j for j in m if seg[j][0] != '_']; ws = [seg[j][3][0] for j in m]; fw, lw = ws[0], ws[-1]; e = words[lw]['end'] or ','; X[i, b + (st[i] + 1)] = 1; X[i, b + 4] = words[w]['w'] in WEAK; X[i, b + 5] = k == 0; X[i, b + 6] = k == L - 1; X[i, b + 7] = min(L, 10) / 10; X[i, b + 8] = min(w - fw, 8) / 8; X[i, b + 9] = min(lw - w, 8) / 8; X[i, b + 10] = w == fw; X[i, b + 11] = w == lw; X[i, b + 12] = min(m[-1] - i, 12) / 12; X[i, b + 13] = min(i - m[0], 12) / 12; X[i, b + 14] = e in '.;:'; X[i, b + 15] = e == '?'; X[i, b + 16] = e == '!'; X[i, b + 17] = e == ','; X[i, b + 18] = min(lw - fw + 1, 14) / 14; X[i, b + 19] = (st[i - 1] if i else -1) == 1; X[i, b + 20] = (st[i + 1] if i + 1 < n else -1) == 1
        vs = [j for j in range(max(0, i - k), min(n, i - k + L)) if st[j] >= 0]; X[i, b + 21] = len(vs) / 5; X[i, b + 22] = sum(j < i for j in vs) / 5; X[i, b + 23] = any(st[j] == 1 and j >= i for j in vs[:1]); X[i, b + 24] = i > 0 and seg[i - 1][0] == '_'; X[i, b + 25] = i + 1 < n and seg[i + 1][0] == '_'; X[i, b + 26] = not any(j > i and st[j] >= 0 for j in m); X[i, b + 27] = sum(1 for j in m if j > i and st[j] >= 0) == 1; X[i, b + 28] = words[w + 1]['w'] in WEAK if w < lw else 0; X[i, b + 29] = words[w - 1]['w'] in WEAK if w > fw else 0
    return X
WEAK = set("a an the and or but of to in on at for from with as is are was were be been am it its it's he she we you they i me my your our his her him them us this that these those than then so if by do does did has have had can could will would shall should not no just there's i'm you're we're they're i'll you'll we'll".split())
def learn(X, Y, W, hold, rounds=26):
    rng = np.random.default_rng(2); H = 176; I, O = X.shape[1], Y.shape[1]; p = [rng.normal(0, 1 / math.sqrt(12), (I, H)), np.zeros(H), rng.normal(0, 1 / math.sqrt(H), (H, H)), np.zeros(H), np.zeros((H, O)), np.zeros(O)]; p = [a.astype(np.float32) for a in p]; m = [np.zeros_like(a) for a in p]; v = [np.zeros_like(a) for a in p]; t = 0; BS = 256; idx = np.where(~hold)[0]; total = rounds * (len(idx) // BS)
    def run(X, drop=0):
        a = np.maximum(X @ p[0] + p[1], 0); da = (rng.random(a.shape) > drop) / (1 - drop) if drop else 1; a = a * da; b = np.maximum(a @ p[2] + p[3], 0); db = (rng.random(b.shape) > drop) / (1 - drop) if drop else 1; b = b * db; return a, da, b, db, b @ p[4] + p[5]
    for r in range(rounds):
        o = rng.permutation(idx)
        for s in range(0, len(o) - BS, BS):
            k = o[s:s + BS]; x = X[k]; a, da, b, db, z = run(x, 0.2); e = np.clip(z - Y[k], -2.5, 2.5) * W[k] / BS; g4 = b.T @ e; gb = (e @ p[4].T) * (b > 0) * db; g2 = a.T @ gb; ga = (gb @ p[2].T) * (a > 0) * da; g = [x.T @ ga, ga.sum(0), g2, gb.sum(0), g4, e.sum(0)]; t += 1; lr = 2e-3 * min(1, t / 200) * (0.03 + 0.97 * 0.5 * (1 + math.cos(math.pi * t / total)))
            for i in range(6): m[i] = 0.9 * m[i] + 0.1 * g[i]; v[i] = 0.99 * v[i] + 0.01 * g[i] ** 2; p[i] -= (lr * m[i] / (1 - 0.9 ** t) / (np.sqrt(v[i] / (1 - 0.99 ** t)) + 1e-8)).astype(np.float32)
    z = run(X[hold])[4]; w = W[hold]; r2 = 1 - ((z - Y[hold]) ** 2 * w).sum(0) / (((Y[hold] - (Y[hold] * w).sum(0) / w.sum(0)) ** 2 * w).sum(0)); return p, r2
def build(name, path, keep=None, credit='', out=None): # out: the folder the voice is written to (default: voice/NAME beside the model's own voices)
    t0 = time.time(); pcm, meta = gather(path); print(name, len(meta), 'lines,', round(len(pcm) / R / 60, 1), 'minutes'); pcm = tidy(pcm, meta); cache = path + '.align.json' if path.endswith('.pcm') else None
    if cache and os.path.exists(cache): al = json.load(open(cache))
    else:
        al = align(pcm, meta)
        if cache: json.dump(al, open(cache, 'w'))
    fits = np.array([a['fit'] for a in al]); bad = fits < np.percentile(fits, 50) - 3.2 * (np.percentile(fits, 50) - np.percentile(fits, 20)); print('  lined up in', round(time.time() - t0), 's; left out', int(bad.sum()), 'lines that do not match their text')
    o = np.concatenate([[0], np.cumsum([m['n'] for m in meta])]); rows, X, T, ep, line = [], [], [], [], []
    for u, a in enumerate(al):
        if bad[u]: continue
        x = pcm[o[u]:o[u + 1]]; f = pitch(x); c = cepstra(x, 120); mk = marks(np.convolve(x.astype(np.float32), np.hanning(13) / 6, 'same').astype(np.float32), f, 120); ep.append((o[u], mk)); lf = np.log(np.maximum(f, 1)); vo = f > 0
        # Move each cut between a stop or a hiss and its neighbor to the steepest change of loudness nearby: the models are good to about 10 ms, the ear to 3.
        en = np.array([10 * math.log10(float((x[max(0, i * 48 - 60):i * 48 + 60].astype(np.float32) ** 2).mean()) + 30) for i in range(len(x) // 48 + 1)]); seg = a['seg']
        for i in range(1, len(seg)):
            p, q = seg[i - 1][0], seg[i][0]; k = seg[i][1] // 48; lo = max(seg[i - 1][1] // 48 + 2, k - 7); hi = min(seg[i][2] // 48 - 2, k + 8)
            if hi - lo < 3: continue
            if q in ('P', 'T', 'K', 'B', 'D', 'G', 'CH', 'JH', '_') and p != '_': d = [en[j - 1] - en[j + 1] for j in range(max(1, lo), min(len(en) - 1, hi))]
            elif (p in ('_',) or p in ('P', 'T', 'K', 'B', 'D', 'G')) and q in VOICED: d = [en[j + 1] - en[j - 1] for j in range(max(1, lo), min(len(en) - 1, hi))]
            else: continue
            j = max(1, lo) + int(np.argmax(d))
            if max(d) > 3: seg[i][1] = seg[i - 1][2] = j * 48
        def tone(s):
            t = min(len(c) - 1, max(0, round(s / 120))); a_, b_ = max(0, t - 1), min(len(c), t + 2); return c[a_:b_].mean(0)
        def high(s):
            t = min(len(f) - 1, max(0, round(s / 120))); z = [k for k in range(max(0, t - 2), min(len(f), t + 3)) if vo[k]]; return float(np.mean(lf[z])) if len(z) >= 2 else 0.0
        X.append(context(seg, a['words']))
        for i, s in enumerate(seg):
            m = (s[1] + s[2]) // 2; w, v, k = s[3]; q = a['words'][w]['ways'][v][k] if s[0] != '_' else ''; st = int(q[-1]) if q and q[-1].isdigit() else -1; h = [high(s[1]), high(m), high(s[2])]; rows.append((PI_[s[0]], o[u] + s[1], o[u] + m, o[u] + s[2], st, *h, u)); T.append(np.stack([tone(s[1]), tone(m), tone(s[2])])); line.append(u)
    rows = np.array(rows, np.float64); X = np.concatenate(X); T = np.stack(T); line = np.array(line); dur = np.log(np.maximum(240, rows[:, 3] - rows[:, 1]) / 24); f0 = rows[:, 5:8]; okf = f0 > 0; mf = f0[okf].mean(); sf = f0[okf].std(); print('  voice pitch', round(math.exp(mf)), 'Hz')
    sound = rows[:, 0] > 0; tm, ts = T[sound].reshape(-1, 13).mean(0), T[sound].reshape(-1, 13).std(0); Tn = (T - tm) / ts; dm = dur[sound].mean(); ds = dur[sound].std(); Y = np.concatenate([((dur - dm) / ds)[:, None], (f0 - mf) / sf, Tn[:, 1]], 1).astype(np.float32); W = np.ones_like(Y); W[:, 1:4] = okf; W[:, 4:] = 0.5; W[~sound] = 0; Y[W == 0] = 0; hold = np.isin(line, np.unique(line)[::25]); net, r2 = learn(X, Y, W, hold); print('  what the network can tell ahead of unheard lines: length', round(float(r2[0]), 2), 'pitch', r2[1:4].round(2), 'loudness', round(float(r2[4]), 2), 'color', round(float(r2[5:].mean()), 2), f'({time.time() - t0:.0f}s)')
    # What goes into the voice: sounds with a believable length only; times in units of 24 samples (1 ms).
    med = np.zeros(len(PH)); dev = np.ones(len(PH))
    for p in range(1, len(PH)):
        z = dur[rows[:, 0] == p]
        if len(z): med[p] = np.median(z); dev[p] = max(0.25, z.std())
    odd = sound & (np.abs(dur - med[rows[:, 0].astype(int)]) > 2.6 * dev[rows[:, 0].astype(int)]); q8 = lambda a: np.clip(np.round(a * 32), -127, 127).astype(np.int8); marks_ = np.concatenate([np.where(m > 0, 2 * (a + m - 1) + 1, 2 * (a - m - 1)) for a, m in ep]).astype(np.int64); marks_.sort(); d = np.diff(np.concatenate([[0], marks_ >> 1])); v1 = (marks_ & 1).astype(np.uint16)
    big = []; dd = np.zeros(len(d), np.uint16)
    for i, x in enumerate(d):
        if x >= 32767: big.append([int(i), int(x)]); x = 0
        dd[i] = (int(x) << 1) | int(v1[i])
    out = out or here + '/../voice/' + name; os.makedirs(out, exist_ok=True); b = lambda a: base64.b64encode(a.tobytes()).decode(); qn = lambda a: {'s': list(a.shape), 'k': float(np.abs(a).max() / 127 + 1e-9), 'b': b(np.round(a / (np.abs(a).max() / 127 + 1e-9)).astype(np.int8))}
    json.dump({'name': name, 'rate': R, 'samples': int(len(pcm)), 'lines': int((~bad).sum()), 'minutes': round(len(pcm) / R / 60, 1), 'pitch': round(math.exp(mf)), 'credit': credit, 'phones': PH, 'inputs': IN, 'mf': float(mf), 'sf': float(sf), 'dm': float(dm), 'ds': float(ds), 'n': int(len(rows)), 'p': b(rows[:, 0].astype(np.uint8)), 'st': b((rows[:, 4] + 1).astype(np.uint8)), 'at': b(rows[:, 1].astype(np.int32)), 'mid': b((rows[:, 2] - rows[:, 1]).astype(np.uint16)), 'end': b(np.minimum(65535, rows[:, 3] - rows[:, 1]).astype(np.uint16)), 'line': b(rows[:, 8].astype(np.uint16)), 'odd': b(odd.astype(np.uint8)), 'f0': b(np.where(okf, np.clip(np.round((f0 - mf) / sf * 30), -127, 127), -128).astype(np.int8)), 'tone': b(q8(Tn)), 'net': [qn(a) for a in net], 'marks': b(dd), 'big': big, 'med': [round(float(x), 3) for x in med]}, gzip.open(out + '/voice.gz', 'wt', compresslevel=9))
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 's16le', '-ar', str(R), '-ac', '1', '-i', '-', '-c:a', 'libopus', '-b:a', '32k', '-application', 'audio', '-vbr', 'on', '-frame_duration', '60', out + '/sound.opus'], input=pcm.tobytes(), check=True); print('  ready:', out, [(f, os.path.getsize(out + '/' + f)) for f in os.listdir(out)], f'{time.time() - t0:.0f}s')
if __name__ == '__main__': build(sys.argv[1], sys.argv[2], credit=sys.argv[3] if len(sys.argv) > 3 else '', out=sys.argv[4] if len(sys.argv) > 4 else None)
