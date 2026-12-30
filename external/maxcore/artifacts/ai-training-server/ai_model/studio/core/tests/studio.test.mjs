// node --test tests/   — checks the model, the reader, every maker, learning and the HTTP server.
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'fs'; import os from 'os'; import path from 'path'; import { spawn, execFileSync } from 'child_process'; import { fileURLToPath } from 'url';
import { open } from '../src/studio.js'; import { understand } from '../src/understand.js'; import { load, session } from '../src/model.js';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-test-'));
const S = open({ learned: path.join(tmp, 'learned.json') });
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

test('the model loads and gives sensible chances', () => { const M = load(path.join(ROOT, 'model/model.json')), s = session(M); let lo; for (const t of ['<s>', 'text', '@caption', '#music', '~loud']) lo = s.step(M.id.get(t)); assert.equal(lo.length, M.vocab.length); assert.ok([...lo].every(Number.isFinite)); const top = [...lo].map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]).slice(0, 5).map(([, i]) => M.vocab[i]); assert.ok(top.every((t) => !/^[@#~%&*$^]|^[KSCHOP]\d/.test(t)), 'after a text start it should want words, got ' + top); });

test('the reader understands plain requests', () => {
  const cases = [['make a dark trap beat at 140 bpm, 30 seconds', { media: 'audio', style: 'trap', mood: 'dark', bpm: 140, seconds: 30 }], ['3 instagram captions for my single "Midnight Sleeve"', { media: 'text', kind: 'caption', count: 3, topic: 'Midnight Sleeve' }], ['album cover, rainy city at night', { media: 'image', scene: 'city', time: 'night' }], ['a 20 second reel of the ocean at sunset', { media: 'video', scene: 'ocean', time: 'dusk', seconds: 20 }], ['lofi beat in F minor', { media: 'audio', style: 'lofi', key: 5, mode: 'minor' }], ['write song lyrics about the come up', { media: 'text', kind: 'lyrics' }], ['a formal email announcing our new office', { media: 'text', kind: 'email', tone: 'formal' }], ['youtube thumbnail of a vinyl record', { media: 'image', object: 'vinyl', width: 1920, height: 1080 }]];
  for (const [p, want] of cases) { const got = understand(p); for (const [k, v] of Object.entries(want)) assert.deepEqual(got[k], v, `${p} → ${k}`); }
});

test('every kind of text comes out finished, with the topic in it', async () => {
  for (const kind of ['caption', 'hook', 'post', 'ad', 'product', 'email', 'title', 'story', 'script', 'slogan', 'bio', 'poem', 'article', 'lyrics', 'songverse', 'songhook']) {
    const o = await S.make({ type: 'text', kind, topic: 'Night Market', name: 'Ava', link: 'https://x.co/n', seed: 'k' + kind }); assert.ok(o.text.length > 8, kind + ' is empty'); assert.ok(!/\{[A-Z]\}|<e>|<s>|@\w|#(?:music|life)/.test(o.text), kind + ' has a raw token: ' + o.text);
    if (['caption', 'ad', 'product', 'email', 'title', 'slogan'].includes(kind)) assert.ok(/Night Market/i.test(o.text), kind + ' should name the topic: ' + o.text);
    if (kind === 'article') assert.match(o.text, /^# .+\n\n/); if (kind === 'lyrics') assert.match(o.text, /\[Hook\][\s\S]+\[Verse 1\][\s\S]+\[Verse 2\]/); if (kind === 'email') assert.match(o.text, /^Subject: /);
  }
});

test('the same seed gives the same work, a new seed new work', async () => { const a = await S.make({ prompt: 'a hype caption for my gym', seed: 9 }), b = await S.make({ prompt: 'a hype caption for my gym', seed: 9 }); assert.equal(a.text, b.text); const c = await S.make({ type: 'image', scene: 'ocean', width: 96, height: 96, seed: 1 }), d = await S.make({ type: 'image', scene: 'ocean', width: 96, height: 96, seed: 1 }); assert.ok(c.file.data.equals(d.file.data)); const texts = new Set(); for (let i = 0; i < 6; i++) texts.add((await S.make({ prompt: 'a caption for my bakery', seed: 'n' + i })).text); assert.ok(texts.size >= 5); });

test('music: a real WAV, the length asked for, loud but never clipped', async () => {
  for (const style of ['trap', 'drill', 'boombap', 'lofi', 'rnb', 'house', 'techno', 'afrobeat', 'pop', 'ambient', 'cinematic', 'reggaeton', 'synthwave']) {
    const o = await S.make({ type: 'audio', style, seconds: 16, seed: style }), b = o.file.data; assert.equal(b.toString('ascii', 0, 4), 'RIFF'); assert.equal(b.readUInt32LE(24), 44100); assert.equal(b.readUInt16LE(22), 2);
    const n = (b.length - 44) / 4; assert.ok(Math.abs(n / 44100 - 16) < 5, style + ' length ' + n / 44100); let peak = 0, sum = 0; for (let i = 44; i < b.length; i += 2) { const v = Math.abs(b.readInt16LE(i)) / 32768; peak = Math.max(peak, v); sum += v * v; } const rms = Math.sqrt(sum / (n * 2));
    assert.ok(peak <= 0.9, style + ' peak ' + peak); assert.ok(rms > 0.04, style + ' too quiet ' + rms); assert.equal(o.info.style, style); assert.equal(o.info.chords.length, 4);
  }
  const k = await S.make({ type: 'audio', prompt: 'house track in G major at 124 bpm', seconds: 10, seed: 3 }); assert.equal(k.info.key, 'G major'); assert.equal(k.info.bpm, 124);
});

test('pictures: PNG of the size asked, with a real picture in it', async () => {
  for (const scene of ['city', 'mountains', 'ocean', 'desert', 'forest', 'space', 'road', 'clouds', 'field', 'street', 'waves', 'shapes', 'flow', 'rays', 'portrait', 'object']) {
    const o = await S.make({ type: 'image', scene, width: 160, height: 120, title: scene === 'city' ? 'Hello' : undefined, seed: scene }), b = o.file.data; assert.equal(b.toString('hex', 0, 8), '89504e470d0a1a0a'); assert.equal(b.readUInt32BE(16), 160); assert.equal(b.readUInt32BE(20), 120); assert.ok(b.length > 4000, scene + ' looks empty'); assert.equal(o.info.scene, scene); assert.equal(o.info.colors.length, 5);
  }
});

test('video: an MP4 with picture and sound', { skip: !hasFfmpeg && 'ffmpeg is not installed' }, async () => { const o = await S.make({ prompt: 'a calm forest video at dawn, 5 seconds', width: 192, height: 108, seed: 2, title: 'Morning' }), f = path.join(tmp, 'v.mp4'); fs.writeFileSync(f, o.file.data); const p = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height:format=duration', '-of', 'json', f]).toString(), j = JSON.parse(p); assert.deepEqual(j.streams.map((s) => s.codec_type).sort(), ['audio', 'video']); assert.equal(j.streams.find((s) => s.codec_type === 'video').width, 192); assert.ok(Math.abs(+j.format.duration - 5) < 0.6, 'duration ' + j.format.duration); assert.ok(o.info.shots.length >= 2); });

test('feedback and your own writing change what it leans toward', async () => { const o = await S.make({ type: 'text', kind: 'slogan', topic: 'Lumen', seed: 1 }); const f = S.feedback({ id: o.id, rating: 1 }); assert.ok(f.learned.includes('text @slogan #life ~plain')); const l = S.learn({ text: 'Stay locked in. New heat Friday.', kind: 'caption', field: 'music', tone: 'loud' }); assert.ok(l.words > 4); const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'learned.json'), 'utf8')); assert.ok(saved['text @caption #music ~loud'].locked > 0); assert.throws(() => S.feedback({ id: 'nope', rating: 1 }), /No result/); S.forget(); assert.deepEqual(S.learnedState(), {}); });

test('bad requests get clear errors', async () => { await assert.rejects(S.make({ type: 'image', scene: 'volcano' }), /scene must be one of/); await assert.rejects(S.make({}), /Send a prompt/); await assert.rejects(S.make({ type: 'sculpture' }), /type must be one of/); await assert.rejects(S.make({ type: 'audio', bpm: 'fast' }), /bpm must be a number/); });

test('the HTTP server: keys, every endpoint, files and jobs', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000), files = path.join(tmp, 'files'), srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env: { ...process.env, PORT: String(port), STUDIO_KEYS: 'k1', STUDIO_WORKERS: '2', STUDIO_FILES: files, STUDIO_LEARNED: path.join(tmp, 'l2.json') }, stdio: 'pipe' });
  try {
    await new Promise((ok, no) => { srv.stdout.on('data', (d) => /listening/.test(d) && ok()); srv.on('exit', () => no(new Error('server stopped'))); setTimeout(() => no(new Error('server did not start')), 20000); });
    const u = (p) => `http://127.0.0.1:${port}${p}`, H = { authorization: 'Bearer k1', 'content-type': 'application/json' }, post = (p, b, h = H) => fetch(u(p), { method: 'POST', headers: h, body: JSON.stringify(b) });
    assert.equal((await (await fetch(u('/v1/health'))).json()).ok, true); assert.equal((await post('/v1/text', { prompt: 'hi' }, {})).status, 401);
    const t = await (await post('/v1/text', { prompt: 'a funny tweet about coffee', seed: 1 })).json(); assert.equal(t.type, 'text'); assert.ok(t.text);
    const a = await (await post('/v1/audio', { style: 'pop', seconds: 8 })).json(); assert.equal(a.file.mime, 'audio/wav'); const fr = await fetch(u(a.file.url), { headers: H }); assert.equal(fr.status, 200); assert.equal((await fr.arrayBuffer()).byteLength, a.file.bytes);
    const part = await fetch(u(a.file.url), { headers: { ...H, range: 'bytes=0-99' } }); assert.equal(part.status, 206); assert.equal((await part.arrayBuffer()).byteLength, 100);
    const raw = await post('/v1/image?raw=1', { scene: 'clouds', width: 128, height: 128 }); assert.equal(raw.headers.get('content-type'), 'image/png'); assert.ok(raw.headers.get('x-studio-id'));
    const inl = await (await post('/v1/image', { scene: 'rays', width: 64, height: 64, inline: true })).json(); assert.equal(Buffer.from(inl.file.base64, 'base64').toString('hex', 1, 4), '504e47');
    const j = await (await post('/v1/generate', { prompt: 'a sunny field picture', width: 96, height: 96, async: true })).json(); assert.ok(j.job); let st; for (let i = 0; i < 50; i++) { st = await (await fetch(u('/v1/jobs/' + j.job), { headers: H })).json(); if (st.status === 'done') break; await new Promise((r) => setTimeout(r, 200)); } assert.equal(st.status, 'done'); assert.equal(st.result.type, 'image');
    const fb = await (await post('/v1/feedback', { id: t.id, rating: 1 })).json(); assert.equal(fb.ok, true); assert.equal((await post('/v1/image', { scene: 'volcano' })).status, 400); assert.equal((await fetch(u('/v1/nothing'), { headers: H })).status, 404);
    const opts = await (await fetch(u('/v1/options'), { headers: H })).json(); assert.ok(opts.audio.styles.includes('trap'));
  } finally { srv.kill(); }
});
