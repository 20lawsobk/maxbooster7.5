#!/usr/bin/env node
// THE SERVER. A JSON API over HTTP for the studio, with no packages. Start: node server.js   (settings below come from the environment)
import http from 'http'; import fs from 'fs'; import path from 'path'; import os from 'os'; import crypto from 'crypto'; import { fileURLToPath } from 'url';
import { Worker } from 'worker_threads';
import { open, StudioError } from './src/studio.js';
const HERE = path.dirname(fileURLToPath(import.meta.url)), env = process.env;
const CFG = {
  port: +(env.PORT || env.STUDIO_PORT || 8787), host: env.STUDIO_HOST || '0.0.0.0', keys: (env.STUDIO_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean),
  workers: Math.max(1, +(env.STUDIO_WORKERS || Math.max(1, os.cpus().length - 1))), queue: +(env.STUDIO_QUEUE || 200), perMinute: +(env.STUDIO_RATE || 120),
  files: path.resolve(env.STUDIO_FILES || path.join(HERE, 'data', 'files')), keepHours: +(env.STUDIO_KEEP_HOURS || 24), publicUrl: (env.STUDIO_PUBLIC_URL || '').replace(/\/$/, ''),
  cors: env.STUDIO_CORS || '', waitSeconds: +(env.STUDIO_WAIT || 300), model: env.STUDIO_MODEL || path.join(HERE, 'model', 'model.json'), learned: env.STUDIO_LEARNED || path.join(HERE, 'model', 'learned.json'),
  limits: { videoSeconds: +(env.STUDIO_MAX_VIDEO_SECONDS || 120), audioSeconds: +(env.STUDIO_MAX_AUDIO_SECONDS || 600), videoSide: +(env.STUDIO_MAX_VIDEO_SIDE || 1920), imageSide: +(env.STUDIO_MAX_IMAGE_SIDE || 4096) },
};
fs.mkdirSync(CFG.files, { recursive: true });
// The main thread checks requests, keeps what was learned and hands work to the workers.
const main = open({ model: CFG.model, learned: CFG.learned, limits: CFG.limits }), pool = [], waiting = [], jobs = new Map();
const spawnWorker = () => { const w = new Worker(new URL('./src/worker.js', import.meta.url), { workerData: { model: CFG.model, limits: CFG.limits, learnedState: main.learnedState() } }); w.busy = null;
  w.on('message', (m) => { const j = jobs.get(m.job); if (!j) return; if (m.progress !== undefined) { j.progress = +m.progress.toFixed(3); return; } w.busy = null; if (m.error) finish(j, null, m.error, m.status); else { const out = m.out; if (out.file) out.file.data = Buffer.from(out.file.data.buffer, out.file.data.byteOffset, out.file.data.byteLength); main.remember(out.id, out.trace, out.type); delete out.trace; finish(j, out); } next(); });
  w.on('error', (e) => { const j = w.busy && jobs.get(w.busy); if (j) finish(j, null, 'The worker stopped: ' + e.message, 500); pool.splice(pool.indexOf(w), 1); spawnWorker(); next(); }); pool.push(w); };
for (let i = 0; i < CFG.workers; i++) spawnWorker();
const next = () => { for (const w of pool) { if (w.busy || !waiting.length) continue; const j = waiting.shift(); w.busy = j.id; j.status = 'running'; j.started = Date.now(); w.postMessage({ job: j.id, req: j.req }); } };
const fileUrl = (name) => `${CFG.publicUrl}/v1/files/${name}`;
function finish(j, out, error, status) { j.ended = Date.now(); if (error) { j.status = 'failed'; j.error = error; j.code = status; } else { let file; if (out.file) { const name = `${out.id}.${out.file.ext}`; fs.writeFileSync(path.join(CFG.files, name), out.file.data); file = { url: fileUrl(name), name, mime: out.file.mime, bytes: out.file.data.length }; if (j.inline) file.base64 = out.file.data.toString('base64'); } j.result = { ...out, file }; j.status = 'done'; j.raw = j.wantRaw ? out.file : null; } for (const f of j.waiters.splice(0)) f(); }
const publicJob = (j) => ({ job: j.id, status: j.status, type: j.type, progress: j.status === 'done' ? 1 : j.progress || 0, queued: j.status === 'queued' ? waiting.indexOf(j) + 1 : undefined, created: new Date(j.created).toISOString(), ...(j.result ? { result: j.result } : {}), ...(j.error ? { error: j.error } : {}) });
// Keys, rate and size limits.
const hits = new Map(); const rate = (who) => { const now = Date.now(), l = (hits.get(who) || []).filter((t) => now - t < 60000); l.push(now); hits.set(who, l); return l.length <= CFG.perMinute; };
const send = (res, code, body, extra = {}) => { const s = JSON.stringify(body); res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(s), ...extra }); res.end(s); };
const fail = (res, code, msg) => send(res, code, { error: { message: msg, status: code } });
const body = (req) => new Promise((ok, no) => { let n = 0; const c = []; req.on('data', (d) => { n += d.length; if (n > 1e6) { no(new StudioError('The request body is over 1 MB.', 413)); req.destroy(); } else c.push(d); }); req.on('end', () => { if (!n) return ok({}); try { ok(JSON.parse(Buffer.concat(c).toString('utf8'))); } catch { no(new StudioError('The body must be JSON.')); } }); req.on('error', no); });
const keyOf = (req) => { const a = req.headers.authorization || ''; return a.startsWith('Bearer ') ? a.slice(7).trim() : req.headers['x-api-key'] || ''; };
const allowed = (k) => !CFG.keys.length || CFG.keys.some((x) => x.length === k.length && crypto.timingSafeEqual(Buffer.from(x), Buffer.from(k)));
const MIME = { wav: 'audio/wav', png: 'image/png', mp4: 'video/mp4' };
async function handle(req, res) {
  const url = new URL(req.url, 'http://x'), p = url.pathname.replace(/\/+$/, '') || '/', cors = CFG.cors ? { 'access-control-allow-origin': CFG.cors, 'access-control-allow-headers': 'authorization, content-type, x-api-key', 'access-control-allow-methods': 'GET, POST, OPTIONS' } : {};
  for (const [k, v] of Object.entries(cors)) res.setHeader(k, v); if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (p === '/v1/health' || p === '/health') return send(res, 200, { ok: true, model: main.info, workers: pool.length, busy: pool.filter((w) => w.busy).length, queued: waiting.length });
  const key = keyOf(req); if (!allowed(key)) return fail(res, 401, 'A valid API key is needed: Authorization: Bearer <key>.');
  if (!rate(key || req.socket.remoteAddress)) return fail(res, 429, `More than ${CFG.perMinute} requests in a minute.`);
  if (req.method === 'GET' && p === '/v1/options') return send(res, 200, main.options());
  if (req.method === 'GET' && p.startsWith('/v1/files/')) { const name = path.basename(p); const f = path.join(CFG.files, name); if (!/^[\w-]+\.(wav|png|mp4)$/.test(name) || !fs.existsSync(f)) return fail(res, 404, 'No such file (files are kept ' + CFG.keepHours + ' hours).'); const st = fs.statSync(f), type = MIME[name.split('.').pop()], range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (range) { const a = range[1] ? +range[1] : st.size - +range[2], b = range[1] && range[2] ? Math.min(+range[2], st.size - 1) : st.size - 1; if (a > b || a >= st.size) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end(); } res.writeHead(206, { 'content-type': type, 'content-length': b - a + 1, 'content-range': `bytes ${a}-${b}/${st.size}`, 'accept-ranges': 'bytes' }); return fs.createReadStream(f, { start: a, end: b }).pipe(res); }
    res.writeHead(200, { 'content-type': type, 'content-length': st.size, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=86400' }); return fs.createReadStream(f).pipe(res); }
  if (req.method === 'GET' && p.startsWith('/v1/jobs/')) { const j = jobs.get(path.basename(p)); if (!j || (j.owner && j.owner !== key)) return fail(res, 404, 'No such job.'); return send(res, 200, publicJob(j)); }
  if (req.method !== 'POST') return fail(res, 404, 'Not found. See GET /v1/options and the README.');
  const b = await body(req);
  if (p === '/v1/feedback') return send(res, 200, main.feedback(b), {}), broadcast();
  if (p === '/v1/learn') return send(res, 200, main.learn(b)), broadcast();
  if (p === '/v1/forget') return send(res, 200, main.forget(b)), broadcast();
  const m = /^\/v1\/(generate|text|audio|image|video)$/.exec(p); if (!m) return fail(res, 404, 'Not found. See GET /v1/options and the README.');
  const r = { ...b }; if (m[1] !== 'generate') r.type = m[1]; const s = main.settings(r); // checks the request before it waits in line
  if (waiting.length >= CFG.queue) return fail(res, 503, 'The queue is full; try again shortly.');
  const j = { id: crypto.randomBytes(9).toString('base64url'), req: r, type: s.media, status: 'queued', created: Date.now(), waiters: [], owner: key || null, inline: !!b.inline, wantRaw: url.searchParams.get('raw') === '1' || b.raw === true }; jobs.set(j.id, j); waiting.push(j); next();
  if (b.async === true || url.searchParams.get('async') === '1') return send(res, 202, publicJob(j), { location: `/v1/jobs/${j.id}` });
  await new Promise((ok) => { j.waiters.push(ok); setTimeout(ok, CFG.waitSeconds * 1000); });
  if (j.status === 'done') { if (j.raw) { const raw = j.raw; j.raw = null; res.writeHead(200, { 'content-type': raw.mime, 'content-length': raw.data.length, 'x-studio-id': j.result.id, 'x-studio-seed': j.result.seed, 'x-studio-info': encodeURIComponent(JSON.stringify(j.result.info || {})) }); return res.end(raw.data); } return send(res, 200, j.result); }
  if (j.status === 'failed') return fail(res, j.code || 500, j.error);
  return send(res, 202, publicJob(j), { location: `/v1/jobs/${j.id}` });
}
const broadcast = () => { const l = main.learnedState(); for (const w of pool) w.postMessage({ learned: l }); };
// Old files and finished jobs are cleared every ten minutes.
setInterval(() => { const cut = Date.now() - CFG.keepHours * 3600e3; for (const f of fs.readdirSync(CFG.files)) { const fp = path.join(CFG.files, f); try { if (fs.statSync(fp).mtimeMs < cut) fs.unlinkSync(fp); } catch { /* Somebody else removed it first. */ } } for (const [id, j] of jobs) if (j.ended && j.ended < cut) jobs.delete(id); }, 600e3).unref();
const server = http.createServer((req, res) => handle(req, res).catch((e) => { if (!res.headersSent) fail(res, e.status || 500, e.status ? e.message : 'Something went wrong: ' + e.message); else res.end(); }));
server.requestTimeout = 0; server.listen(CFG.port, CFG.host, () => console.log(`studio listening on http://${CFG.host}:${CFG.port}  workers ${CFG.workers}${CFG.keys.length ? '  keys required' : '  open (set STUDIO_KEYS to require keys)'}`));
const stop = () => { server.close(); for (const w of pool) w.terminate(); process.exit(0); }; process.on('SIGINT', stop); process.on('SIGTERM', stop);
