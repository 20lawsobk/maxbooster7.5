// ANALYSIS. Scores for text (quality, sentiment, engagement, viral pull), a safety screen, and audio analysis with mix and master advice.
// Text scores combine readable measures with the model's own judgement: how natural the words are to it (its average surprise).
// Audio is measured from the samples: loudness (ITU-R BS.1770, LUFS), true peak, tempo, key, balance across the spectrum, stereo.
import fs from 'fs'; import path from 'path'; import os from 'os'; import { execFileSync } from 'child_process'; import { fileURLToPath } from 'url';
import { session } from './model.js';
import { toTokens } from './words.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const r1 = (x, k = 1) => Math.round(x * 10 ** k) / 10 ** k, clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ---------- Text ----------
const POS = 'love loved lovely great good best better amazing awesome happy joy beautiful brilliant excellent fantastic fun glad grateful incredible nice perfect proud smooth strong win wins winning wonderful fresh free easy finally favorite fire hit hits gold clean warm calm bright excited exciting thank thanks thankful helpful useful real worth enjoy enjoyed delicious cozy gorgeous legendary epic stunning wow yes success successful hope hopeful peace safe ready clear inspiring inspired masterpiece banger vibe vibes blessed'.split(' ');
const NEG = 'hate hated bad worst worse awful terrible horrible sad angry annoying annoyed boring broken cheap disappointed disappointing fail failed failure fake hard hurt lost lose loser mess miss missed never no not pain painful poor problem problems scam slow sorry stuck tired ugly upset weak wrong waste wasted dead dull empty fear scared lonely cold expensive late noise noisy trash garbage cringe flop mid sucks lazy rude risk'.split(' ');
const STRONG = new Set('very really so super extremely totally absolutely incredibly truly'.split(' ')), FLIP = new Set("not no never don't doesn't didn't isn't wasn't can't won't nothing hardly".split(' '));
const SPOS = new Set(POS), SNEG = new Set(NEG);
export function sentiment(text) {
  const w = String(text).toLowerCase().match(/[a-z']+|[!?]/g) || []; let score = 0, pos = 0, neg = 0; const hits = [];
  w.forEach((x, i) => { let v = SPOS.has(x) ? 1 : SNEG.has(x) && !FLIP.has(x) ? -1 : 0; if (!v) return; if (STRONG.has(w[i - 1])) v *= 1.5; if (w.slice(Math.max(0, i - 3), i).some((y) => FLIP.has(y))) v *= -0.7; score += v; v > 0 ? pos++ : neg++; hits.push(x); });
  const bangs = (String(text).match(/!/g) || []).length, comp = Math.tanh((score * (1 + Math.min(bangs, 3) * 0.1)) / Math.sqrt(w.length / 8 + 1));
  return { label: comp > 0.2 ? 'positive' : comp < -0.2 ? 'negative' : 'neutral', score: r1(comp, 3), positive: pos, negative: neg, intensity: r1(Math.min(1, Math.abs(comp) + bangs * 0.05), 2), words: [...new Set(hits)].slice(0, 20) };
}
const syll = (w) => { w = w.toLowerCase().replace(/[^a-z]/g, ''); if (w.length <= 3) return 1; const m = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '').match(/[aeiouy]{1,2}/g); return Math.max(1, m ? m.length : 1); };
export function readability(text) {
  const sents = String(text).split(/[.!?\n]+/).filter((s) => /\w/.test(s)), words = String(text).match(/[A-Za-z']+/g) || []; if (!words.length) return { words: 0, sentences: 0, ease: 0, grade: 0 };
  const sy = words.reduce((a, w) => a + syll(w), 0), wps = words.length / Math.max(1, sents.length), spw = sy / words.length;
  return { words: words.length, sentences: sents.length, wordsPerSentence: r1(wps), ease: r1(clamp(206.835 - 1.015 * wps - 84.6 * spw, 0, 100)), grade: r1(clamp(0.39 * wps + 11.8 * spw - 15.59, 0, 18)) };
}
// How natural the text is to the model in that kind of writing: average surprise per word it knows, and the share of words it never learned.
export function fluency(M, text, kind = 'caption', field = 'life', tone = 'plain') {
  const toks = toTokens(String(text).slice(0, 2000)), known = toks.filter((t) => M.id.has(t)).slice(0, M.T - 6); if (!known.length) return { surprise: null, unknown: 1, natural: 0 };
  const head = ['<s>', 'text', '@' + (M.id.has('@' + kind) ? kind : 'caption'), '#' + (M.id.has('#' + field) ? field : 'life'), '~' + tone], s = session(M); let lo; for (const t of head) lo = s.step(M.id.get(t)); let sum = 0;
  for (const t of known) { const i = M.id.get(t); let mx = -Infinity; for (const v of lo) if (v > mx) mx = v; let z = 0; for (const v of lo) z += Math.exp(v - mx); sum += -(lo[i] - mx - Math.log(z)); if (s.length < M.T) lo = s.step(i); }
  const surprise = sum / known.length, unknown = 1 - known.length / toks.length; return { surprise: r1(surprise, 2), unknown: r1(unknown, 2), natural: Math.round(clamp(100 - Math.max(0, surprise - 1.5) * 9 - unknown * 30, 0, 100)) };
}
const LIMIT = { twitter: 280, x: 280, instagram: 2200, tiktok: 2200, facebook: 63206, linkedin: 3000, youtube: 5000, threads: 500, sms: 160, email: 100000, google: 90, meta: 125 };
const BEST = { twitter: [70, 120], x: [70, 120], instagram: [100, 300], tiktok: [60, 150], facebook: [40, 120], linkedin: [400, 1300], youtube: [200, 1000], threads: [80, 250], sms: [60, 140], email: [300, 1200] };
export function score(M, text, o = {}) {
  const t = String(text || ''), rd = readability(t), se = sentiment(t), fl = M ? fluency(M, t, o.kind, o.field, o.tone) : null, plat = String(o.platform || '').toLowerCase(), lim = LIMIT[plat], best = BEST[plat] || [60, 600], len = t.length, notes = [];
  const lenS = len < best[0] ? 100 * (len / best[0]) : len > best[1] ? Math.max(30, 100 - ((len - best[1]) / best[1]) * 60) : 100; if (len < best[0]) notes.push(`Short for ${plat || 'this use'}: around ${best[0]}–${best[1]} characters works best.`); if (len > best[1]) notes.push(`Long for ${plat || 'this use'}: try ${best[0]}–${best[1]} characters.`);
  if (lim && len > lim) notes.push(`Over the ${plat} limit of ${lim} characters by ${len - lim}.`);
  const readS = clamp(rd.ease * 1.1, 0, 100); if (rd.grade > 10) notes.push('Hard to read: shorter sentences and plainer words help.');
  const first = t.split(/\n|(?<=[.!?])\s/)[0] || '', hookS = clamp(40 + (first.length <= 70 ? 20 : 0) + (/\?/.test(first) ? 12 : 0) + (/\d/.test(first) ? 8 : 0) + (/\byou(r)?\b/i.test(first) ? 10 : 0) + (/^(stop|wait|pov|new|finally|meet|this)/i.test(first) ? 10 : 0), 0, 100); if (hookS < 60) notes.push('The first line could pull harder: a question, a number or "you" helps.');
  const cta = /(link in bio|listen|stream|shop|buy|get yours|sign up|subscribe|follow|comment|save|share|tap|click|try|learn more|order|pre-?save|join)/i.test(t), ctaS = cta ? 100 : 45; if (!cta) notes.push('No call to action: say what to do next.');
  const natS = fl ? fl.natural : 70, total = Math.round(0.22 * lenS + 0.23 * readS + 0.25 * hookS + 0.18 * ctaS + 0.12 * natS);
  return { score: total, grade: total >= 85 ? 'A' : total >= 70 ? 'B' : total >= 55 ? 'C' : 'D', parts: { length: Math.round(lenS), readability: Math.round(readS), hook: Math.round(hookS), callToAction: Math.round(ctaS), natural: natS }, model_view: fl ? (fl.natural >= 75 ? 'reads like the writing I learned' : fl.natural >= 45 ? 'partly new to me' : 'far from the writing I learned') : null, readability: rd, sentiment: se, model: fl, characters: len, limit: lim || null, notes };
}
export function engagement(M, text, o = {}) {
  const s = score(M, text, o), t = String(text || ''), tags = (t.match(/#\w+/g) || []).length, q = /\?/.test(t), emo = (t.match(/\p{Extended_Pictographic}/gu) || []).length, plat = String(o.platform || '').toLowerCase(), notes = [...s.notes];
  const tagBest = { instagram: [3, 8], tiktok: [3, 5], twitter: [0, 2], x: [0, 2], linkedin: [1, 3], youtube: [2, 5], facebook: [0, 2] }[plat] || [1, 5], tagS = tags < tagBest[0] ? 60 : tags > tagBest[1] ? 55 : 100; if (tags < tagBest[0]) notes.push(`Add hashtags: ${tagBest[0]}–${tagBest[1]} fit ${plat || 'most platforms'}.`); if (tags > tagBest[1]) notes.push(`Too many hashtags for ${plat}: keep ${tagBest[0]}–${tagBest[1]}.`);
  const emoS = emo === 0 ? 75 : emo <= 4 ? 100 : 70, convS = q ? 100 : 70, intS = 60 + s.sentiment.intensity * 40;
  const e = Math.round(0.45 * s.score + 0.15 * tagS + 0.1 * emoS + 0.15 * convS + 0.15 * intS), v = Math.round(clamp(0.55 * e + 0.25 * s.parts.hook + 0.2 * intS + (o.trend ? 5 : 0), 0, 100));
  if (!q) notes.push('A question invites replies.');
  return { engagement: e, viral: v, label: v >= 80 ? 'high' : v >= 60 ? 'medium' : 'low', parts: { content: s.score, hashtags: tagS, emoji: emoS, conversation: convS, emotion: Math.round(intS), hook: s.parts.hook }, hashtags: tags, sentiment: s.sentiment, notes: [...new Set(notes)], note: 'An estimate from the text itself. Real reach also depends on the account, timing and the platform.' };
}

// ---------- Safety ----------
let LIST = null; const lists = () => LIST || (LIST = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'model', 'safety.json'), 'utf8')));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), wordRe = (l) => (l.length ? new RegExp(`\\b(?:${l.map(esc).join('|')})\\b`, 'gi') : null);
export function screen(text, o = {}) {
  const t = String(text || ''), L = lists(), found = [], add = (cat, sev, m, why) => found.push({ category: cat, severity: sev, match: m.slice(0, 60), why });
  for (const [cat, c] of Object.entries(L.words)) { const re = wordRe(c.list); if (re) for (const m of t.matchAll(re)) add(cat, c.severity, m[0], c.why); }
  for (const [cat, c] of Object.entries(L.patterns)) for (const p of c.list) for (const m of t.matchAll(new RegExp(p, 'gi'))) add(cat, c.severity, m[0], c.why);
  if (/\b(?:\d[ -]?){13,19}\b/.test(t)) for (const m of t.matchAll(/\b(?:\d[ -]?){13,19}\b/g)) { const d = m[0].replace(/\D/g, ''); let s = 0; for (let i = 0; i < d.length; i++) { let x = +d[d.length - 1 - i]; if (i % 2) { x *= 2; if (x > 9) x -= 9; } s += x; } if (s % 10 === 0) add('personal_data', 'block', '•••• ' + d.slice(-4), 'Looks like a payment card number.'); }
  const caps = (t.match(/\b[A-Z]{4,}\b/g) || []).length, bang = (t.match(/!/g) || []).length; if (caps > 5 || bang > 6) add('spam', 'review', `${caps} words in capitals, ${bang} exclamation marks`, 'Reads as spam to platforms and filters.');
  const strict = o.strict === true, rank = { block: 3, review: 2, note: 1 }, worst = found.reduce((a, f) => Math.max(a, rank[f.severity] || 1), 0);
  const decision = worst >= 3 || (strict && worst >= 2) ? 'block' : worst === 2 ? 'review' : 'allow';
  return { decision, safe: decision === 'allow', flags: found, categories: [...new Set(found.map((f) => f.category))], checked: Object.keys(L.words).concat(Object.keys(L.patterns), ['payment cards', 'spam']), note: 'Rules from model/safety.json, which you can extend.' };
}

// ---------- Audio ----------
// Reads WAV (16/24/32-bit, float), or any format through ffmpeg when it is installed. Returns { rate, ch: [Float32Array...] }.
export function decode(buf) {
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    let o = 12, fmt = null; while (o + 8 <= buf.length) { const id = buf.toString('ascii', o, o + 4), n = buf.readUInt32LE(o + 4); if (id === 'fmt ') fmt = { code: buf.readUInt16LE(o + 8), chans: buf.readUInt16LE(o + 10), rate: buf.readUInt32LE(o + 12), bits: buf.readUInt16LE(o + 22) }; if (id === 'data' && fmt) {
      const code = fmt.code === 0xfffe ? (fmt.bits === 32 && buf.length ? 3 : 1) : fmt.code, bps = fmt.bits / 8, frames = Math.floor(Math.min(n, buf.length - o - 8) / (bps * fmt.chans)), ch = Array.from({ length: fmt.chans }, () => new Float32Array(frames)), d = o + 8;
      for (let i = 0; i < frames; i++) for (let c = 0; c < fmt.chans; c++) { const p = d + (i * fmt.chans + c) * bps; ch[c][i] = code === 3 ? (bps === 4 ? buf.readFloatLE(p) : buf.readDoubleLE(p)) : bps === 2 ? buf.readInt16LE(p) / 32768 : bps === 3 ? buf.readIntLE(p, 3) / 8388608 : bps === 4 ? buf.readInt32LE(p) / 2147483648 : (buf[p] - 128) / 128; }
      return { rate: fmt.rate, ch }; } o += 8 + n + (n & 1); }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'an-')), a = path.join(dir, 'in'), b = path.join(dir, 'out.wav');
  try { fs.writeFileSync(a, buf); execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', a, '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', b], { stdio: 'pipe' }); return decode(fs.readFileSync(b)); }
  catch (e) { throw Object.assign(new Error(e.code === 'ENOENT' ? 'Only WAV can be read without ffmpeg installed.' : 'The audio could not be read.'), { status: 400 }); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function biquad(x, b0, b1, b2, a1, a2) { const y = new Float32Array(x.length); let x1 = 0, x2 = 0, y1 = 0, y2 = 0; for (let i = 0; i < x.length; i++) { const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v; } return y; }
// The K-weighting filters of BS.1770 for any sample rate.
function kweight(x, fs) {
  let K = Math.tan((Math.PI * 1681.974450955533) / fs), Vh = 10 ** (3.999843853973347 / 20), Vb = Vh ** 0.4996667741545416, Q = 0.7071752369554196, a0 = 1 + K / Q + K * K;
  const y = biquad(x, (Vh + (Vb * K) / Q + K * K) / a0, (2 * (K * K - Vh)) / a0, (Vh - (Vb * K) / Q + K * K) / a0, (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0);
  K = Math.tan((Math.PI * 38.13547087602444) / fs); Q = 0.5003270373238773; a0 = 1 + K / Q + K * K; return biquad(y, 1 / a0, -2 / a0, 1 / a0, (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0);
}
export function loudness(ch, fs) {
  const k = ch.map((c) => kweight(c, fs)), blk = Math.round(0.4 * fs), hop = Math.round(0.1 * fs), z = [];
  for (let s = 0; s + blk <= k[0].length; s += hop) { let e = 0; for (const c of k) { let a = 0; for (let i = s; i < s + blk; i++) a += c[i] * c[i]; e += a / blk; } z.push(e); }
  const L = (e) => -0.691 + 10 * Math.log10(e + 1e-12), abs = z.filter((e) => L(e) > -70); if (!abs.length) return { integrated: -70, range: 0, shortTermMax: -70 };
  const rel = L(abs.reduce((a, b) => a + b, 0) / abs.length) - 10, g = abs.filter((e) => L(e) > rel), I = L(g.reduce((a, b) => a + b, 0) / g.length);
  const st = []; for (let i = 0; i + 30 <= z.length; i += 10) st.push(L(z.slice(i, i + 30).reduce((a, b) => a + b, 0) / 30)); const sg = st.filter((v) => v > -70 && v > I - 20).sort((a, b) => a - b), lra = sg.length > 2 ? sg[Math.floor(sg.length * 0.95)] - sg[Math.floor(sg.length * 0.1)] : 0;
  return { integrated: r1(I), range: r1(lra), shortTermMax: r1(st.length ? Math.max(...st) : I) };
}
export function fft(re, im) { const n = re.length; for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } } for (let len = 2; len <= n; len <<= 1) { const a = (-2 * Math.PI) / len, wr = Math.cos(a), wi = Math.sin(a); for (let i = 0; i < n; i += len) { let cr = 1, ci = 0; for (let j = 0; j < len / 2; j++) { const ur = re[i + j], ui = im[i + j], vr = re[i + j + len / 2] * cr - im[i + j + len / 2] * ci, vi = re[i + j + len / 2] * ci + im[i + j + len / 2] * cr; re[i + j] = ur + vr; im[i + j] = ui + vi; re[i + j + len / 2] = ur - vr; im[i + j + len / 2] = ui - vi; const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t; } } } }
const KEYS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'], MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88], MIN = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const corr = (a, b) => { const ma = a.reduce((x, y) => x + y) / 12, mb = b.reduce((x, y) => x + y) / 12; let n = 0, da = 0, db = 0; for (let i = 0; i < 12; i++) { n += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) ** 2; db += (b[i] - mb) ** 2; } return n / Math.sqrt(da * db + 1e-12); };
export function analyzeAudio(buf) {
  const { rate: fs0, ch } = decode(buf), n = ch[0].length, secs = n / fs0; if (n < fs0 * 0.5) throw Object.assign(new Error('The audio is shorter than half a second.'), { status: 400 });
  const mono = new Float32Array(n); for (const c of ch) for (let i = 0; i < n; i++) mono[i] += c[i] / ch.length;
  let peak = 0, sum = 0, clip = 0, dc = 0; for (const c of ch) for (let i = 0; i < n; i++) { const a = Math.abs(c[i]); if (a > peak) peak = a; if (a >= 0.999) clip++; sum += c[i] * c[i]; } for (let i = 0; i < n; i++) dc += mono[i]; dc /= n;
  // True peak: four times oversampled with a windowed-sinc, checked on the loudest stretches.
  let tp = peak; for (const c of ch) for (let i = 2; i < n - 3; i++) { if (Math.abs(c[i]) < peak * 0.7) continue; for (const f of [0.25, 0.5, 0.75]) { let v = 0; for (let k = -2; k <= 3; k++) { const x = f - k, s = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x), w = 0.5 + 0.5 * Math.cos((Math.PI * x) / 3.5); v += c[i + k] * s * w; } if (Math.abs(v) > tp) tp = Math.abs(v); } }
  const rms = Math.sqrt(sum / (n * ch.length)), lu = loudness(ch, fs0);
  // Spectrum and key from frames of 8192 samples over the first 90 seconds.
  const N = 8192, bands = { sub: [20, 60], low: [60, 250], lowMid: [250, 2000], high: [2000, 8000], air: [8000, 20000] }, be = Object.fromEntries(Object.keys(bands).map((k) => [k, 0])), chroma = new Array(12).fill(0), win = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  for (let s = 0; s + N <= Math.min(n, fs0 * 90); s += N) { const re = new Float64Array(N), im = new Float64Array(N); for (let i = 0; i < N; i++) re[i] = mono[s + i] * win[i]; fft(re, im); const fr = new Array(12).fill(0);
    for (let b = 1; b < N / 2; b++) { const f = (b * fs0) / N, p = re[b] * re[b] + im[b] * im[b]; for (const [k, [lo, hi]] of Object.entries(bands)) if (f >= lo && f < hi) be[k] += p; if (f > 110 && f < 1800) { const nt = 12 * Math.log2(f / 440) + 69, off = Math.abs(nt - Math.round(nt)); fr[(Math.round(nt) + 1200) % 12] += Math.sqrt(p) * (1 - off) * (f > 220 ? 1 : 0.5); } } const mx = Math.max(...fr) || 1; for (let i = 0; i < 12; i++) chroma[i] += fr[i] / mx; }
  const tot = Object.values(be).reduce((a, b) => a + b, 0) || 1, balance = Object.fromEntries(Object.entries(be).map(([k, v]) => [k, r1((100 * v) / tot)]));
  let key = null, best = -2; for (let k = 0; k < 12; k++) for (const [mode, prof] of [['major', MAJ], ['minor', MIN]]) { const rot = prof.map((_, i) => prof[(i - k + 12) % 12]), c = corr(chroma, rot); if (c > best) { best = c; key = KEYS[k] + ' ' + mode; } }
  // Tempo: onsets from the rise in energy, then the beat length that repeats most.
  const hop = 512, env = []; let prevE = 0; for (let s = 0; s + hop <= Math.min(n, fs0 * 90); s += hop) { let e = 0; for (let i = s; i < s + hop; i++) e += mono[i] * mono[i]; e = Math.log(1e-9 + e); env.push(Math.max(0, e - prevE)); prevE = e; }
  const fps = fs0 / hop, mean = env.reduce((a, b) => a + b, 0) / env.length; const ac = (lag) => { let a = 0, m = 0; for (let i = Math.ceil(lag); i < env.length; i++) { const p = i - lag, f = p - Math.floor(p); a += (env[i] - mean) * (env[Math.floor(p)] * (1 - f) + env[Math.min(env.length - 1, Math.floor(p) + 1)] * f - mean); m++; } return m > 8 ? a / m : 0; };
  let bpm = null, bestA = 0; for (let b = 60; b <= 190; b += 0.5) { const lag = (60 / b) * fps; let a = 0.6 * ac(lag) + 0.6 * ac(lag * 2) + 1.4 * ac(lag * 4) + 0.8 * ac(lag * 8) + 0.5 * ac(lag / 2) + 0.5 * ac(lag / 4); a *= Math.exp(-0.5 * (Math.log2(b / 115) / 0.9) ** 2); if (a > bestA) { bestA = a; bpm = b; } }
  // Five against four, three against two: a tempo that only repeats where the real one does catches few of the onsets on its own
  // eighths. When one of those relatives catches clearly more, it is the tempo.
  if (bpm) { const grid = (c) => { const step = (30 / c) * fps; let top = 0; for (let o = 0; o < step; o += 0.5) { let s0 = 0, k = 0; for (let t = o; t < env.length - 1; t += step, k++) { const i = Math.floor(t); s0 += Math.max(env[i], env[i + 1]); } if (k > 8) top = Math.max(top, s0 / k); } return top; }; let g0 = grid(bpm), pick = bpm; for (const q of [5 / 4, 4 / 5, 8 / 5, 5 / 8, 4 / 3, 3 / 4, 3 / 2, 2 / 3]) for (let d = -1; d <= 1; d += 0.5) { const c = Math.round((bpm * q + d) * 2) / 2; if (c < 60 || c > 190) continue; const g = grid(c); if (g > g0 * 1.12) { g0 = g; pick = c; } } bpm = pick; }
  // Stereo: how alike the two sides are, and how much side signal sits in the low end.
  let width = null, corrLR = null, lowSide = null; if (ch.length > 1) { const [Lc, Rc] = ch; let lr = 0, ll = 0, rr = 0, m2 = 0, s2 = 0; for (let i = 0; i < n; i++) { lr += Lc[i] * Rc[i]; ll += Lc[i] ** 2; rr += Rc[i] ** 2; m2 += ((Lc[i] + Rc[i]) / 2) ** 2; s2 += ((Lc[i] - Rc[i]) / 2) ** 2; } corrLR = r1(lr / Math.sqrt(ll * rr + 1e-12), 2); width = r1(Math.sqrt(s2 / (m2 + 1e-12)), 2);
    const a = Math.exp((-2 * Math.PI * 150) / fs0); let yl = 0, yr = 0, sl = 0, ml = 0; for (let i = 0; i < n; i++) { yl = (1 - a) * Lc[i] + a * yl; yr = (1 - a) * Rc[i] + a * yr; sl += ((yl - yr) / 2) ** 2; ml += ((yl + yr) / 2) ** 2; } lowSide = r1(Math.sqrt(sl / (ml + 1e-12)), 2); }
  let lead = 0; while (lead < n && Math.abs(mono[lead]) < 0.001) lead++; let tail = 0; while (tail < n && Math.abs(mono[n - 1 - tail]) < 0.001) tail++;
  const db = (x) => r1(20 * Math.log10(x + 1e-12));
  const a = { seconds: r1(secs, 2), sampleRate: fs0, channels: ch.length, loudness: { integratedLUFS: lu.integrated, rangeLU: lu.range, shortTermMaxLUFS: lu.shortTermMax }, peakDBFS: db(peak), truePeakDBTP: db(tp), rmsDBFS: db(rms), crestDB: r1(db(peak) - db(rms)), clippedSamples: clip, dcOffset: r1(dc, 5), bpm, key, keyConfidence: r1(best, 2), balance, stereo: ch.length > 1 ? { correlation: corrLR, width, lowEndSide: lowSide } : null, silence: { startSeconds: r1(lead / fs0, 2), endSeconds: r1(tail / fs0, 2) } };
  a.energy = Math.round(clamp((lu.integrated + 30) * 3 + (bpm ? (bpm - 60) / 3 : 0), 0, 100)); a.mood = a.energy > 65 ? (key && key.endsWith('minor') ? 'intense' : 'upbeat') : a.energy > 40 ? (key && key.endsWith('minor') ? 'moody' : 'warm') : 'calm';
  return a;
}
// Beats, bars, sections and energy over time, for pictures that move with a song.
export function timeline(buf) {
  const r = r1;
  const a = analyzeAudio(buf), { rate: fs, ch } = decode(buf), n = Math.min(ch[0].length, fs * 300), hop = Math.round(fs / 43), mono = (i) => { let s = 0; for (const c of ch) s += c[i]; return s / ch.length; }, frames = Math.floor(n / hop), e = new Float32Array(frames), lowE = new Float32Array(frames); let y = 0; const k = Math.exp((-2 * Math.PI * 150) / fs);
  for (let f = 0; f < frames; f++) { let s = 0, l = 0; for (let i = f * hop; i < (f + 1) * hop; i++) { const v = mono(i); s += v * v; y = (1 - k) * v + k * y; l += y * y; } e[f] = Math.sqrt(s / hop); lowE[f] = Math.sqrt(l / hop); }
  const top = e.reduce((m, v) => Math.max(m, v), 1e-9), fps = fs / hop, flux = e.map((v, i) => (i ? Math.max(0, Math.log(v + 1e-5) - Math.log(e[i - 1] + 1e-5)) : 0)), mean = flux.reduce((x, v) => x + v, 0) / frames, onsets = []; for (let i = 1; i + 1 < frames; i++) if (flux[i] > mean * 2.5 && flux[i] >= flux[i - 1] && flux[i] > flux[i + 1] && (!onsets.length || i / fps - onsets[onsets.length - 1] > 0.08)) onsets.push(r(i / fps, 3));
  // Beats: a steady grid at the measured tempo, shifted to where the onsets are strongest.
  const beat = 60 / (a.bpm || 120), secs = n / fs; let off = 0, bestS = -1; for (let o = 0; o < beat; o += beat / 32) { let s = 0; for (let t = o; t < secs; t += beat) s += flux[Math.round(t * fps)] || 0; if (s > bestS) { bestS = s; off = o; } } const beats = []; for (let t = off; t < secs; t += beat) beats.push(r(t, 3)); let bar = 0, bs = -1; for (let q = 0; q < 4; q++) { let s = 0; for (let i = q; i < beats.length; i += 4) s += lowE[Math.round(beats[i] * fps)] || 0; if (s > bs) { bs = s; bar = q; } } const downbeats = beats.filter((_, i) => i % 4 === bar), lows = []; for (let i = 2; i + 1 < frames; i++) { const d = Math.log(lowE[i] + 1e-5) - Math.log(lowE[i - 2] + 1e-5); if (d > 0.7 && lowE[i] > top * 0.15 && (!lows.length || i / fps - lows[lows.length - 1] > 0.18)) lows.push(r(i / fps, 3)); }
  // Sections: where the energy of four bars differs clearly from the four before.
  const step = beat * 16, cuts = [0]; const level = (x, z) => { let s = 0, c = 0; for (let i = Math.floor(x * fps); i < Math.min(frames, z * fps); i++) { s += e[i]; c++; } return c ? s / c / top : 0; }; for (let t = (downbeats[0] || 0) + step; t < secs - step / 2; t += step) if (Math.abs(level(t, t + step) - level(t - step, t)) > 0.12) cuts.push(r(t, 3)); cuts.push(r(secs, 3)); const lv = cuts.slice(0, -1).map((c, i) => level(c, cuts[i + 1])), mx = Math.max(...lv), sections = lv.map((v, i) => ({ start: cuts[i], end: cuts[i + 1], label: lv.length === 1 ? 'full' : i === 0 && v < mx * 0.8 ? 'intro' : i === lv.length - 1 && v < mx * 0.8 ? 'outro' : v > mx * 0.88 ? 'chorus' : v < mx * 0.45 ? 'bridge' : 'verse' }));
  const pts = Math.min(400, frames), env = Array.from({ length: pts }, (_, i) => r(e[Math.floor((i * frames) / pts)] / top, 4)), [key, mode] = a.key.split(' ');
  return { duration_sec: r(secs, 3), duration: r(secs, 3), sample_rate: fs, bpm: a.bpm, tempo: a.bpm, bpm_alternatives: [r(a.bpm / 2, 1), r(a.bpm * 2, 1)], beats, downbeats, onsets: onsets.slice(0, 4000), kicks: lows, energy_times: env.map((_, i) => r((i * secs) / pts, 3)), energy_envelope: env, energy_curve: env, sections, key, mode, musical_key: a.key, key_confidence: a.keyConfidence, mood: [a.mood], energy: a.energy, loudness: a.loudness, peakDBFS: a.peakDBFS, truePeakDBTP: a.truePeakDBTP, crestDB: a.crestDB, balance: a.balance, stereo: a.stereo, silence: a.silence, clippedSamples: a.clippedSamples, analysis_ok: true, notes: '', source: 'content_studio' };
}
const TARGETS = { spotify: [-14, -1], apple: [-16, -1], youtube: [-14, -1], tiktok: [-14, -1], soundcloud: [-14, -1], amazon: [-14, -2], tidal: [-14, -1], club: [-9, -0.3], cd: [-9, -0.1], broadcast: [-23, -1] };
// Mixing and mastering advice from an analysis, for a platform (spotify by default) and a style.
export function advise(a, o = {}) {
  const plat = TARGETS[String(o.platform || 'spotify').toLowerCase()] ? String(o.platform || 'spotify').toLowerCase() : 'spotify', [tl, tp] = TARGETS[plat], style = String(o.style || o.genre || '').toLowerCase(), mix = [], master = [];
  const lowHeavy = /trap|drill|reggaeton|house|techno|afro/.test(style), b = a.balance, ref = lowHeavy ? { sub: 35, low: 45, lowMid: 16, high: 3, air: 0.6 } : { sub: 15, low: 45, lowMid: 32, high: 6, air: 1 }; // rough shares of energy in finished mixes
  for (const [k, want] of Object.entries(ref)) { const d = 10 * Math.log10(Math.max(0.05, b[k]) / want); if (Math.abs(d) > (want > 30 ? 3 : 6)) mix.push({ area: k, issue: d > 0 ? `${k} is heavy (${b[k]}% of the energy, about ${want}% is usual${style ? ' for ' + style : ''})` : `${k} is thin (${b[k]}%, about ${want}% is usual${style ? ' for ' + style : ''})`, fix: d > 0 ? { sub: 'High-pass everything but kick and bass near 30 Hz; tame the 808 or sub with a shelf.', low: 'Cut 150–300 Hz on pads, keys and vocals to clear mud.', lowMid: 'A gentle dip around 400–800 Hz opens the mix.', high: 'Soften 3–6 kHz harshness with a dynamic EQ or de-esser.', air: 'Ease the top above 10 kHz; check hats and sibilance.' }[k] : { sub: 'Lift the kick or 808 fundamental (40–60 Hz) or add a sub layer.', low: 'Add body around 100–200 Hz on bass and drums.', lowMid: 'Bring up vocals and chords; the mids carry them on phones.', high: 'Add presence near 3–5 kHz on the lead or vocal.', air: 'A high shelf above 10 kHz adds air and detail.' }[k] }); }
  if (a.stereo) { if (a.stereo.correlation < 0.2) mix.push({ area: 'stereo', issue: `The sides barely agree (correlation ${a.stereo.correlation}); it may collapse in mono.`, fix: 'Narrow wide reverbs and doublers; keep kick, bass and lead in the middle.' }); if (a.stereo.lowEndSide > 0.25) mix.push({ area: 'stereo', issue: 'Bass sits in the sides.', fix: 'Make everything below 120–150 Hz mono.' }); if (a.stereo.width < 0.08) mix.push({ area: 'stereo', issue: 'Very narrow image.', fix: 'Pan supporting parts and add a stereo send for space.' }); }
  if (a.crestDB < 7) mix.push({ area: 'dynamics', issue: `Little punch left (crest ${a.crestDB} dB).`, fix: 'Back off bus compression; use slower attack so transients get through.' }); if (a.crestDB > 20) mix.push({ area: 'dynamics', issue: `Very dynamic (crest ${a.crestDB} dB).`, fix: 'Light bus compression (2:1, 2–3 dB) glues the mix.' });
  if (Math.abs(a.dcOffset) > 0.002) mix.push({ area: 'cleanup', issue: 'DC offset.', fix: 'A high-pass at 10–20 Hz removes it.' }); if (a.silence.startSeconds > 0.5) mix.push({ area: 'cleanup', issue: `${a.silence.startSeconds} s of silence at the start.`, fix: 'Trim it so playback starts on the music.' });
  const gain = r1(tl - a.loudness.integratedLUFS); master.push({ step: 'loudness', now: a.loudness.integratedLUFS, target: tl, change: gain, say: Math.abs(gain) < 1 ? `Loudness is right for ${plat}.` : gain > 0 ? `Raise about ${gain} dB with a limiter to reach ${tl} LUFS (stop sooner if the punch goes).` : `${plat} will turn it down ${-gain} dB; master to ${tl} LUFS to keep the dynamics you paid for.` });
  if (a.truePeakDBTP > tp) master.push({ step: 'true peak', now: a.truePeakDBTP, target: tp, say: `True peak is above ${tp} dBTP; set the limiter ceiling to ${tp} dBTP with oversampling.` }); else master.push({ step: 'true peak', now: a.truePeakDBTP, target: tp, say: 'True peak is safe.' });
  if (a.clippedSamples > 10) master.push({ step: 'clipping', now: a.clippedSamples, say: `${a.clippedSamples} clipped samples: lower the level before the limiter.` });
  if (a.loudness.rangeLU > 12) master.push({ step: 'range', now: a.loudness.rangeLU, say: 'Wide loudness range: quiet parts may get lost on phones; gentle upward compression helps.' });
  return { platform: plat, target: { lufs: tl, truePeak: tp }, mix, master, chain: ['Corrective EQ (cuts above)', 'Bus compressor 2:1, 2–3 dB', 'Tone EQ (shelves)', a.stereo ? 'Mono below 120 Hz' : null, `Limiter: ceiling ${tp} dBTP, output ${tl} LUFS`].filter(Boolean) };
}
