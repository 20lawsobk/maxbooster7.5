#!/usr/bin/env node
// THE SERVER. The base model over HTTP, with no packages. Start: node server.js   (settings below come from the environment)
import http from 'http'; import fs from 'fs'; import path from 'path'; import os from 'os'; import crypto from 'crypto'; import { fileURLToPath } from 'url'; import { Worker } from 'worker_threads'; import { pipeline } from 'stream/promises';
import { open, StudioError } from './src/studio.js'; import { load } from './src/model.js'; import { openStore } from './src/store.js'; import { openTrainer } from './src/trainer.js'; import { recordOf } from './src/shell.js'; import { learned } from './src/ads.js'; import { ANGLES } from './src/text.js';
const HERE = path.dirname(fileURLToPath(import.meta.url)), env = process.env, list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean), CORES = os.cpus().length;
const CFG = {
  port: +(env.PORT || env.STUDIO_PORT || 8787), host: env.STUDIO_HOST || '127.0.0.1', keys: list(env.STUDIO_KEYS), admin: list(env.STUDIO_ADMIN_KEYS),
  workers: Math.max(1, +(env.STUDIO_WORKERS || Math.max(1, CORES - 1))), quick: Math.max(1, +(env.STUDIO_QUICK_WORKERS || Math.max(1, Math.floor(CORES / 4)))), queue: +(env.STUDIO_QUEUE || 200), perMinute: +(env.STUDIO_RATE || 600),
  files: path.resolve(env.STUDIO_FILES || path.join(HERE, 'data', 'files')), store: path.resolve(env.STUDIO_STORE || path.join(HERE, 'data', 'store')), keepHours: +(env.STUDIO_KEEP_HOURS || 24), publicUrl: (env.STUDIO_PUBLIC_URL || '').replace(/\/$/, ''),
  cors: env.STUDIO_CORS || '', waitSeconds: +(env.STUDIO_WAIT || 300), model: env.STUDIO_MODEL || path.join(HERE, 'model', 'model.json'), learned: env.STUDIO_LEARNED || path.join(HERE, 'model', 'learned.json'), extra: env.STUDIO_EXTRA || path.join(HERE, 'lessons', 'extra', 'shell.jsonl'), python: env.STUDIO_PYTHON || 'python3', trainWorkers: +(env.STUDIO_TRAIN_WORKERS || 0) || undefined,
  limits: { videoSeconds: +(env.STUDIO_MAX_VIDEO_SECONDS || 120), audioSeconds: +(env.STUDIO_MAX_AUDIO_SECONDS || 600), videoSide: +(env.STUDIO_MAX_VIDEO_SIDE || 1920), imageSide: +(env.STUDIO_MAX_IMAGE_SIDE || 4096) },
};
fs.mkdirSync(CFG.files, { recursive: true });

// ---------- Workers: a quick lane for words and listening, so a long video never holds up a caption, and a lane for everything ----------
const main = open({ model: CFG.model, learned: CFG.learned, limits: CFG.limits }), pool = [], waiting = [], jobs = new Map(), store = openStore(CFG.store); let version = hashOf(CFG.model), closing = false;
function hashOf(f) { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); }
const QUICK = new Set(['text', 'image', 'script', 'visual', 'judge', 'midi', 'voice', 'ads']);
function spawnWorker(lane) {
  const w = new Worker(new URL('./src/worker.js', import.meta.url), { workerData: { model: CFG.model, limits: CFG.limits, learnedState: main.learnedState() } }); w.busy = null; w.lane = lane;
  w.on('message', (m) => { const j = jobs.get(m.job); if (!j) return; if (m.progress !== undefined) { j.progress = +m.progress.toFixed(3); return; } w.busy = null; if (m.error) finish(j, null, m.error, m.status); else { for (const o of [m.out, ...(m.out.ads || [])]) if (o.trace) { main.remember(o.id, o.trace, o.type || 'text'); delete o.trace; } finish(j, m.out); } next(); });
  // A worker that stops takes only its own job with it; a new one takes its place.
  w.on('error', (e) => { w.failed = e.message; }); w.on('exit', () => { const i = pool.indexOf(w); if (i >= 0) pool.splice(i, 1); if (closing) return; const j = w.busy && jobs.get(w.busy); if (j && !j.ended) finish(j, null, j.cancelled ? 'The job was cancelled.' : 'The worker stopped: ' + (w.failed || 'no reason given'), j.cancelled ? 410 : 500); spawnWorker(lane); next(); });
  pool.push(w); return w;
}
for (let i = 0; i < CFG.quick; i++) spawnWorker('quick'); for (let i = 0; i < CFG.workers; i++) spawnWorker('any');
function next() { for (const w of pool) { if (w.busy) continue; const i = waiting.findIndex((j) => w.lane === 'any' || j.quick); if (i < 0) continue; const [j] = waiting.splice(i, 1); w.busy = j.id; j.status = 'running'; j.started = Date.now(); w.postMessage({ job: j.id, call: j.call, req: j.req }); } }
const tell = (m) => { for (const w of pool) w.postMessage(m); }, broadcast = () => tell({ learned: main.learnedState() });
async function reload() { const M = load(CFG.model); main.setModel(M); version = hashOf(CFG.model); tell({ reload: CFG.model, learnedState: main.learnedState() }); }
const trainer = openTrainer({ root: HERE, store, reload, python: CFG.python, workers: CFG.trainWorkers });

// ---------- Jobs and files ----------
const fileUrl = (name) => `${CFG.publicUrl}/v1/files/${name}`, at = (name) => path.join(CFG.files, name), SAFE = /^[\w-]+(?:\.[\w-]+)?\.(?:wav|png|mp4|mid|json|bin)$/, MIME = { wav: 'audio/wav', png: 'image/png', mp4: 'video/mp4', mid: 'audio/midi' };
function finish(j, out, error, status) {
  j.ended = Date.now(); if (error) { j.status = j.cancelled ? 'cancelled' : 'failed'; j.error = error; j.code = status; } else {
    let file; if (out.file) { const name = `${out.id}.${out.file.ext}`, data = Buffer.from(out.file.data.buffer, out.file.data.byteOffset, out.file.data.byteLength); fs.writeFileSync(at(name), data); file = { url: fileUrl(name), name, mime: out.file.mime, bytes: data.length }; if (j.inline) file.base64 = data.toString('base64'); if (j.wantRaw) j.raw = { data, mime: out.file.mime }; }
    if (out.extra?.song) { fs.writeFileSync(at(out.id + '.song.json'), JSON.stringify(out.extra)); file.stems = `${CFG.publicUrl}/v1/audio/${out.id}/stems`; file.midi = `${CFG.publicUrl}/v1/audio/${out.id}/midi`; }
    const rest = { ...out }; delete rest.file; delete rest.extra; j.result = j.call ? out : { ...rest, file }; j.status = 'done'; j.progress = 1;
  } for (const f of j.waiters.splice(0)) f();
}
const publicJob = (j) => ({ job: j.id, status: j.status, type: j.type, progress: j.status === 'done' ? 1 : j.progress || 0, queued: j.status === 'queued' ? waiting.indexOf(j) + 1 : undefined, created: new Date(j.created).toISOString(), ...(j.result && !j.call ? { result: j.result } : {}), ...(j.error ? { error: j.error } : {}) });
function submit(job) { if (waiting.length >= CFG.queue) throw new StudioError('The queue is full; try again shortly.', 503); const j = { id: crypto.randomBytes(9).toString('base64url'), status: 'queued', created: Date.now(), waiters: [], ...job, quick: QUICK.has(job.call || job.type) && job.slow !== true }; jobs.set(j.id, j); waiting.push(j); next(); return j; }
const settled = (j) => (j.ended ? Promise.resolve() : new Promise((ok) => { const t = setTimeout(ok, CFG.waitSeconds * 1000); j.waiters.push(() => { clearTimeout(t); ok(); }); }));
async function call(name, req, key) { const j = submit({ call: name, type: name, req, owner: key }); await settled(j); jobs.delete(j.id); if (j.status === 'done') return j.result; throw new StudioError(j.error || 'It took too long.', j.code || 504); }
function cancel(j) { if (j.ended) return { ok: true, action: 'no_op', job: j.id, status: j.status }; j.cancelled = true; const i = waiting.indexOf(j); if (i >= 0) { waiting.splice(i, 1); finish(j, null, 'The job was cancelled.', 410); } else pool.find((w) => w.busy === j.id)?.terminate(); return { ok: true, action: 'cancelled', job: j.id, status: 'cancelled' }; }

// ---------- HTTP ----------
const hits = new Map(), rate = (who) => { const now = Date.now(), l = (hits.get(who) || []).filter((t) => now - t < 60000); l.push(now); hits.set(who, l); return l.length <= CFG.perMinute; };
const send = (res, code, body, extra = {}) => { const s = JSON.stringify(body); res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(s), ...extra }); res.end(s); }, fail = (res, code, msg) => send(res, code, { error: { message: msg, status: code } });
const body = (req, most = 1e6) => new Promise((ok, no) => { let n = 0; const c = []; req.on('data', (d) => { n += d.length; if (n > most) { no(new StudioError(`The request body is over ${Math.round(most / 1e6)} MB.`, 413)); req.destroy(); } else c.push(d); }); req.on('end', () => { if (!n) return ok({}); try { const v = JSON.parse(Buffer.concat(c).toString('utf8')); if (!v || typeof v !== 'object') throw 0; ok(v); } catch { no(new StudioError('The body must be JSON.')); } }); req.on('error', no); });
const same = (l, k) => l.some((x) => { const a = Buffer.from(x), b = Buffer.from(k); return a.length === b.length && crypto.timingSafeEqual(a, b); }), bearer = (req) => { const a = req.headers.authorization || ''; return a.startsWith('Bearer ') ? a.slice(7).trim() : req.headers['x-api-key'] || ''; };
const isAdmin = (req) => { const k = req.headers['x-admin-key'] || bearer(req); return !!CFG.admin.length && !!k && same(CFG.admin, k); };
const modelInfo = () => ({ ...main.info, sha256: version, ready: true, makes: ['text', 'audio', 'image', 'video', 'voice', 'ads'], training: trainer.status() });
function sendFile(req, res, name, as) {
  const f = at(name), st = fs.statSync(f), type = MIME[name.split('.').pop()] || 'application/octet-stream', head = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=86400', ...(as ? { 'content-disposition': `attachment; filename="${as}"` } : {}) }, range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) { const a = range[1] ? +range[1] : Math.max(0, st.size - +range[2]), b = range[1] && range[2] ? Math.min(+range[2], st.size - 1) : st.size - 1; if (a > b || a >= st.size) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end(); } res.writeHead(206, { ...head, 'content-length': b - a + 1, 'content-range': `bytes ${a}-${b}/${st.size}` }); return fs.createReadStream(f, { start: a, end: b }).pipe(res); }
  res.writeHead(200, { ...head, 'content-length': st.size }); return fs.createReadStream(f).pipe(res);
}
// An uploaded or made sound by its id, as a file on disk.
function soundOf(id) { const k = String(id || '').replace(/\.wav$/, ''); if (!/^[\w-]+$/.test(k)) throw new StudioError('audio_id is not valid.'); for (const n of [k + '.bin', k + '.wav']) if (fs.existsSync(at(n))) return at(n); throw new StudioError('No sound with that audio_id is kept here.', 404); }
// A picture by its id (uploaded, or made here), for covers and screens in photographs.
function artOf(id) { const k = String(id || '').replace(/\.png$/, ''); if (!/^[\w-]+$/.test(k)) throw new StudioError('art_id is not valid.'); for (const n of [k + '.bin', k + '.png']) if (fs.existsSync(at(n))) return at(n); throw new StudioError('No picture with that art_id is kept here.', 404); }
// Ads and how they did, kept per account. A result for the same ad replaces the one before: send the totals so far.
const accountOf = (b) => { const a = String(b.account ?? 'main').trim().slice(0, 100); if (!/^[\w@.:-]+$/.test(a)) throw new StudioError('account may hold letters, digits and @ . : - _ only.'); return a; }, whole = (v) => Math.max(0, Math.min(1e12, Math.round(Number(v) || 0)));
const adResults = (a) => Object.values(store.get('ads')[a]?.results || {});
function keepAds(a, out, b) { store.change('ads', (t) => { const x = (t[a] ||= { made: {}, results: {} }); for (const o of out.ads) x.made[o.id] = { angle: o.angle, platform: o.platform, goal: o.goal, tone: o.tone, field: o.field, topic: out.topic, headline: o.headline, hook: o.hook, body: o.body, cta: o.cta, at: Date.now() }; const k = Object.keys(x.made); for (const i of k.slice(0, Math.max(0, k.length - 3000))) delete x.made[i]; void b; }); }
function addResults(a, rows) { if (!Array.isArray(rows) || !rows.length) throw new StudioError('results must be a list of { id, impressions, clicks, engagements, conversions }.'); let kept = 0, unknown = 0; const taught = []; store.change('ads', (t) => { const x = (t[a] ||= { made: {}, results: {} }); for (const r of rows.slice(0, 1000)) { const made = x.made[r.id] || (r.hook && Object.values(x.made).find((m) => m.hook === r.hook)), angle = made?.angle || (ANGLES.includes(r.angle) ? r.angle : null), id = String(r.id || r.run_id || crypto.createHash('sha1').update(JSON.stringify([r.hook, r.platform, angle])).digest('hex').slice(0, 16)); if (!angle) { unknown++; continue; } const old = x.results[id]; x.results[id] = { id, angle, platform: made?.platform || String(r.platform || ''), goal: made?.goal || r.goal || 'streams', impressions: whole(r.impressions), engagements: whole(r.engagements), clicks: whole(r.clicks), conversions: whole(r.conversions), leaned: old?.leaned || 0, at: Date.now() }; kept++; }
    const k = Object.keys(x.results); for (const i of k.slice(0, Math.max(0, k.length - 5000))) delete x.results[i];
    // Ads that clearly did better or worse than this account's average move the wording a little, once per ad and only by what is new since last time; clear winners also become lessons.
    const all = Object.values(x.results); for (const r of all) { if (r.impressions < 300) continue; const L = learned(all, { goal: r.goal }), key = L.counted_as, avg = L.average; if (!avg || all.length < 3) continue; const n = r.impressions, p = r[key] / n, z = (p - avg) / Math.sqrt((avg * (1 - avg)) / n), want = Math.abs(z) < 1.64 ? 0 : Math.max(-1, Math.min(1, Math.log(Math.max(0.05, p / avg)))); const by = want - r.leaned; if (Math.abs(by) < 0.1) continue; try { main.feedback({ id: r.id, rating: by }); r.leaned = want; taught.push(r.id); } catch { /* made too long ago to know its words */ } const made = x.made[r.id]; if (want > 0.25 && made && !made.lesson && !['offer', 'proof', 'clock'].includes(made.angle)) { made.lesson = true; addRecords([{ platform: made.platform, goal: made.goal, tone: made.tone, field: made.field, idea: made.topic, angle: made.angle, headline: made.headline, hook: made.hook, body: made.body, cta: made.cta }], false); } } }); if (taught.length) broadcast(); return { kept, unknown, leaned: taught.length }; }
async function upload(req, res) { const id = 'up_' + crypto.randomBytes(12).toString('hex'), f = at(id + '.bin'); let n = 0; try { await pipeline(req, async function* (src) { for await (const d of src) { n += d.length; if (n > 100e6) throw new StudioError('The file is over 100 MB.', 413); yield d; } }, fs.createWriteStream(f)); if (!n) throw new StudioError('The upload is empty.'); } catch (e) { fs.rmSync(f, { force: true }); throw e; } return send(res, 201, { audio_id: id, art_id: id, bytes: n }); }

async function admin(req, res, p) {
  if (!CFG.admin.length) return fail(res, 403, 'Set STUDIO_ADMIN_KEYS to use training and model control.'); if (!isAdmin(req)) return fail(res, 401, 'An admin key is needed: X-Admin-Key: <key>.');
  if (req.method === 'GET') { if (p === '/v1/train/status') return send(res, 200, { ...trainer.status(), continuous: trainer.continuous.status(), records: countRecords() }); if (p === '/v1/train/logs') return send(res, 200, { logs: trainer.logs(200) }); if (p === '/v1/train/runs') return send(res, 200, { runs: trainer.runs() }); return fail(res, 404, 'Not found.'); }
  const b = await body(req, 50e6);
  // The shell's own examples: kept in lessons/extra and part of every training from now on.
  if (p === '/v1/train/records') return send(res, 200, addRecords(b.records, b.replace === true));
  if (p === '/v1/train/start') { const kept = b.records ? addRecords(b.records, b.replace === true) : undefined, r = trainer.start({ minutes: b.minutes, steps: b.steps, fresh: b.fresh, lr: b.lr, force: b.force, kind: b.kind || 'shell' }); return send(res, r.success ? 202 : 409, { ...r, records: kept }); }
  if (p === '/v1/train/stop') return send(res, 200, trainer.stop()); if (p === '/v1/train/undo') return send(res, 200, await trainer.undo());
  if (p === '/v1/train/continuous/start') return send(res, 200, trainer.continuous.start(b)); if (p === '/v1/train/continuous/stop') return send(res, 200, trainer.continuous.stop());
  if (p === '/v1/model/reload') { await reload(); return send(res, 200, { ok: true, sha256: version }); } return fail(res, 404, 'Not found.');
}
const readRecords = () => { try { return fs.readFileSync(CFG.extra, 'utf8').split('\n').filter(Boolean); } catch { return []; } }, countRecords = () => readRecords().length;
function addRecords(rows, replace) { if (!Array.isArray(rows)) throw new StudioError('records must be a list.'); const good = rows.map(recordOf).filter(Boolean).map((x) => JSON.stringify(x)), all = [...new Set([...(replace ? [] : readRecords()), ...good])].slice(-20000); fs.mkdirSync(path.dirname(CFG.extra), { recursive: true }); fs.writeFileSync(CFG.extra + '.new', all.join('\n') + (all.length ? '\n' : '')); fs.renameSync(CFG.extra + '.new', CFG.extra); return { received: rows.length, usable: good.length, kept: all.length }; }

async function handle(req, res) {
  const url = new URL(req.url, 'http://x'), p = url.pathname.replace(/\/+$/, '') || '/', cors = CFG.cors ? { 'access-control-allow-origin': CFG.cors, 'access-control-allow-headers': 'authorization, content-type, x-api-key', 'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS' } : {};
  for (const [k, v] of Object.entries(cors)) res.setHeader(k, v); if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (p === '/v1/health' || p === '/health') return send(res, 200, { ok: true, model: { ...main.info, sha256: version }, workers: pool.length, busy: pool.filter((w) => w.busy).length, queued: waiting.length });
  const key = bearer(req), who = isAdmin(req); if (CFG.keys.length && !same(CFG.keys, key) && !who) return fail(res, 401, 'A valid API key is needed: Authorization: Bearer <key>.');
  if (!rate(key || req.socket.remoteAddress)) return fail(res, 429, `More than ${CFG.perMinute} requests in a minute.`);
  if (/^\/v1\/(?:train\/|model\/reload$)/.test(p)) return admin(req, res, p); let m;
  if ((m = /^\/v1\/jobs\/([\w-]+)$/.exec(p)) && ['GET', 'DELETE'].includes(req.method)) { const j = jobs.get(m[1]); if (!j || j.call || (j.owner && j.owner !== key && !who)) return fail(res, 404, 'No such job.'); return send(res, 200, req.method === 'GET' ? publicJob(j) : cancel(j)); }
  if (req.method === 'GET') {
    if (p === '/v1/ads/learned') { const q = Object.fromEntries(url.searchParams), { _by, ...L } = learned(adResults(accountOf(q)), { goal: q.goal, platform: q.platform }); return send(res, 200, { account: accountOf(q), ...L }); }
    if (p === '/v1/options') return send(res, 200, main.options()); if (p === '/v1/model') return send(res, 200, modelInfo());
    if (p.startsWith('/v1/files/')) { const name = path.basename(p); if (!SAFE.test(name) || !MIME[name.split('.').pop()] || !fs.existsSync(at(name))) return fail(res, 404, `No such file (files are kept ${CFG.keepHours} hours).`); return sendFile(req, res, name, url.searchParams.get('download') === '1' ? name : null); }
    // The parts of a song (drums, bass, keys, lead) as sound files, and the notes as MIDI. Made the first time they are asked for.
    if ((m = /^\/v1\/audio\/([\w-]+)\/(stems|midi)$/.exec(p))) {
      const f = at(m[1] + '.song.json'); if (!fs.existsSync(f)) return fail(res, 404, 'No song with that id is kept here.'); const { song, gain } = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (m[2] === 'midi') { const n = m[1] + '.mid'; if (!fs.existsSync(at(n))) fs.writeFileSync(at(n), (await call('midi', { song }, key)).data); return sendFile(req, res, n, n); }
      const names = ['drums', 'bass', 'keys', 'lead'], miss = names.filter((n) => !fs.existsSync(at(`${m[1]}.${n}.wav`))); if (miss.length) for (const x of (await call('stems', { song, gain, parts: miss }, key)).files) fs.writeFileSync(at(`${m[1]}.${x.name}.wav`), x.data); return send(res, 200, { id: m[1], stems: Object.fromEntries(names.map((n) => [n, fileUrl(`${m[1]}.${n}.wav`)])) });
    }
  }
  if (req.method !== 'POST') return fail(res, 404, 'Not found. See GET /v1/options and the README.');
  if (p === '/v1/uploads') return upload(req, res);
  const b = await body(req); delete b.song_file; delete b.art_file; delete b.results_of; // only the server itself points at files
  if (p === '/v1/feedback') { const r = main.feedback(b); broadcast(); return send(res, 200, r); } if (p === '/v1/learn') { const r = main.learn(b); broadcast(); return send(res, 200, r); } if (p === '/v1/forget') { const r = main.forget(b); broadcast(); return send(res, 200, r); }
  if (p === '/v1/script' || p === '/v1/visual') { if (![b.idea, b.topic, b.prompt].some((x) => typeof x === 'string' && x.trim())) return fail(res, 400, 'idea is required: what the text is about.'); return send(res, 200, await call(p.slice(4), b, key)); }
  if (p === '/v1/ads') { if (![b.product, b.idea, b.topic, b.prompt].some((x) => typeof x === 'string' && x.trim())) return fail(res, 400, 'product is required: what the ads are for.'); const a = accountOf(b), out = await call('ads', { ...b, results: adResults(a) }, key); keepAds(a, out, b); return send(res, 200, { account: a, ...out }); }
  if (p === '/v1/ads/results') { const a = accountOf(b), done = addResults(a, b.results || (b.id || b.hook ? [b] : null)), { _by, ...L } = learned(adResults(a), { goal: b.goal }); return send(res, 200, { account: a, ...done, learned: L }); }
  if (p === '/v1/judge') return send(res, 200, await call('judge', b, key)); if (p === '/v1/listen') return send(res, 200, await call('listen', { platform: b.platform, style: b.style || b.genre, file: soundOf(b.audio_id) }, key));
  if (!(m = /^\/v1\/(generate|text|audio|image|video|voice)$/.exec(p))) return fail(res, 404, 'Not found. See GET /v1/options and the README.');
  const r = { ...b }; if (m[1] !== 'generate') r.type = m[1]; const s = main.settings(r); if (b.audio_id) { if (s.media !== 'video') return fail(res, 400, 'audio_id is for video: the pictures follow that sound.'); r.song_file = soundOf(b.audio_id); } if (b.art_id) { if (!['image', 'video'].includes(s.media)) return fail(res, 400, 'art_id is for photographs and films: your cover in the picture.'); r.art_file = artOf(b.art_id); } // checked before it waits in line
  const j = submit({ req: r, type: s.media, owner: key || null, inline: !!b.inline, slow: s.media === 'image' && s.look === 'photo', wantRaw: url.searchParams.get('raw') === '1' || b.raw === true });
  if (b.async === true || url.searchParams.get('async') === '1') return send(res, 202, publicJob(j), { location: `/v1/jobs/${j.id}` });
  await settled(j);
  if (j.status === 'done') { if (j.raw) { const raw = j.raw; j.raw = null; res.writeHead(200, { 'content-type': raw.mime, 'content-length': raw.data.length, 'x-studio-id': j.result.id, 'x-studio-seed': j.result.seed, 'x-studio-info': encodeURIComponent(JSON.stringify(j.result.info || {})) }); return res.end(raw.data); } return send(res, 200, j.result); }
  if (j.ended) return fail(res, j.code || 500, j.error); return send(res, 202, publicJob(j), { location: `/v1/jobs/${j.id}` });
}
// Old files and finished jobs are cleared every ten minutes.
setInterval(() => { const cut = Date.now() - CFG.keepHours * 3600e3; for (const f of fs.readdirSync(CFG.files)) { try { if (fs.statSync(at(f)).mtimeMs < cut) fs.unlinkSync(at(f)); } catch {} } for (const [id, j] of jobs) if (j.ended && j.ended < cut) jobs.delete(id); for (const [k, l] of hits) if (!l.some((t) => Date.now() - t < 60000)) hits.delete(k); }, 600e3).unref();
const server = http.createServer((req, res) => handle(req, res).catch((e) => { if (!e.status) console.error(e); if (!res.headersSent) fail(res, e.status || 500, e.status ? e.message : 'Something went wrong: ' + e.message); else res.end(); }));
server.requestTimeout = 0; server.listen(CFG.port, CFG.host, () => console.log(`studio listening on http://${CFG.host}:${CFG.port}  workers ${CFG.quick} quick + ${CFG.workers}${CFG.keys.length ? '  keys required' : '  open (set STUDIO_KEYS to require keys)'}${CFG.admin.length ? '' : '  training control off (set STUDIO_ADMIN_KEYS)'}`));
const stop = () => { closing = true; server.close(); trainer.stop(); store.flush(); for (const w of pool) w.terminate(); process.exit(0); }; process.on('SIGINT', stop); process.on('SIGTERM', stop);
