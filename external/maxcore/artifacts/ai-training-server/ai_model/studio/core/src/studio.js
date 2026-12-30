// THE STUDIO. One engine for text, music, pictures and video, run by the model in model/model.json.
// import { open } from './src/studio.js'; const studio = open(); const out = await studio.make({ prompt: 'a dark trap beat, 30 seconds' });
import fs from 'fs'; import path from 'path'; import crypto from 'crypto'; import { fileURLToPath } from 'url';
import { load } from './model.js';
import { understand, fieldOf } from './understand.js';
import { compose as writeText, script as writeScript, KINDS } from './text.js';
import { topicOf, toneOf } from './shell.js'; import { score, sentiment, screen, analyzeAudio, timeline, advise, decode } from './analyze.js'; import { midi } from './midi.js';
import { compose as writeSong, play, describe, stem, PARTS, STYLES } from './music.js'; import { wav as toWav } from './sound.js';
import { picture, SCENES, OBJECTS, MOODS, TIMES } from './picture.js';
import { video } from './video.js';
import { toTokens } from './words.js';
import { dice } from './rand.js';
const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.join(HERE, '..');
const FIELDS = JSON.parse(fs.readFileSync(path.join(ROOT, 'model', 'fields.json'), 'utf8'));
export const TYPES = ['text', 'audio', 'image', 'video'];
export const LIMITS = { audioSeconds: 600, videoSeconds: 120, imageSide: 4096, videoSide: 1920, count: 10, promptChars: 4000 };
const MEDIA = { text: 'text', audio: 'audio', image: 'image', video: 'video', music: 'audio', song: 'audio', beat: 'audio', picture: 'image', photo: 'image', cover: 'image', clip: 'video' };
export class StudioError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
export function open(opt = {}) {
  const M = opt.model && typeof opt.model === 'object' ? opt.model : load(opt.model || path.join(ROOT, 'model', 'model.json')), learnedFile = opt.learned === false ? null : opt.learned || path.join(ROOT, 'model', 'learned.json'), limits = { ...LIMITS, ...(opt.limits || {}) };
  const setModel = (N) => { const l = M.learned; for (const k of Object.keys(N)) M[k] = N[k]; M.learned = l; M.trace = null; };
  M.learned = new Map(); const memory = new Map();
  const readLearned = (obj) => { M.learned = new Map(Object.entries(obj || {}).map(([k, v]) => [k, new Map(Object.entries(v).map(([t, b]) => [M.id.get(t), b]).filter(([i]) => i !== undefined))])); };
  if (learnedFile && fs.existsSync(learnedFile)) readLearned(JSON.parse(fs.readFileSync(learnedFile, 'utf8')));
  const learnedObj = () => Object.fromEntries([...M.learned].map(([k, m]) => [k, Object.fromEntries([...m].filter(([, b]) => Math.abs(b) > 0.01).map(([i, b]) => [M.vocab[i], +b.toFixed(3)]))]));
  const saveLearned = () => { if (learnedFile) { fs.mkdirSync(path.dirname(learnedFile), { recursive: true }); fs.writeFileSync(learnedFile, JSON.stringify(learnedObj())); } };
  const nudge = (key, ids, by) => { let m = M.learned.get(key); if (!m) M.learned.set(key, (m = new Map())); for (const i of new Set(ids)) { if (i === undefined || /^(?:<|[.,!?:;"¶|])/.test(M.vocab[i])) continue; m.set(i, Math.max(-3, Math.min(3, (m.get(i) || 0) + by))); } };
  const num = (v, lo, hi, name) => { if (v === undefined || v === null || v === '') return undefined; const n = Number(v); if (!Number.isFinite(n)) throw new StudioError(`${name} must be a number.`); return Math.max(lo, Math.min(hi, n)); };
  // Reads the request: a prompt in plain words, settings, or both. Settings given by name win over what the prompt says.
  function settings(req = {}) {
    if (typeof req === 'string') req = { prompt: req }; const prompt = String(req.prompt || '').slice(0, limits.promptChars), given = {};
    for (const k of ['kind', 'style', 'mood', 'tone', 'scene', 'object', 'time', 'mode', 'title', 'topic', 'name', 'link', 'keyword', 'greeting', 'field', 'platform', 'goal']) if (req[k] !== undefined && req[k] !== '') given[k] = String(req[k]).slice(0, 200);
    if (req.type) { const t = MEDIA[String(req.type).toLowerCase()]; if (!t) throw new StudioError(`type must be one of: ${TYPES.join(', ')}.`); given.media = t; }
    if (Array.isArray(req.add)) given.add = req.add.map(String);
    for (const [k, lo, hi] of [['bpm', 50, 190], ['seconds', 2, Math.max(limits.audioSeconds, limits.videoSeconds)], ['width', 64, limits.imageSide], ['height', 64, limits.imageSide], ['fps', 12, 60], ['count', 1, limits.count], ['key', 0, 11]]) { if (k === 'key' && typeof req.key === 'string' && !/^\d+$/.test(req.key)) continue; const v = num(req[k], lo, hi, k); if (v !== undefined) given[k] = k === 'seconds' ? v : Math.round(v); }
    if (typeof req.key === 'string' && !/^\d+$/.test(req.key)) { const m = understand('in ' + req.key); if (m.key !== undefined) { given.key = m.key; if (m.mode) given.mode = m.mode; } }
    // An idea in the shell's words: its subject becomes the topic, and a title stays letter for letter.
    if (req.idea && !given.topic) { const t = topicOf(req.idea); if (t.topic) { given.topic = t.topic.slice(0, 200); given.exact = t.exact; } } else if (given.topic || given.title) given.exact = req.exact !== false && !/^(?:a|an|the|my|our|your|this|new)\b[^A-Z]*$/.test(given.topic || '');
    // Names from elsewhere ("hip-hop", "energetic", "melancholic") are read like words in a prompt; with loose: true an unknown one is passed over.
    const known = { style: STYLES, mood: MOODS, scene: SCENES, object: OBJECTS, time: TIMES }; if (req.genre && !given.style) given.style = String(req.genre); for (const [k, l] of Object.entries(known)) if (given[k] && !l.includes(given[k])) { const m = understand(given[k].toLowerCase().replace(/[_-]+/g, ' ') + ' ' + given[k].toLowerCase())[k]; if (l.includes(m)) given[k] = m; else if (req.loose || (k === 'style' && !req.style)) delete given[k]; }
    if (!prompt && !given.media) throw new StudioError('Send a prompt, or a type with settings.');
    const s = understand(prompt, given); if (s.kind === 'lyrics' || s.kind === 'songverse' || s.kind === 'songhook') s.field = 'music'; else s.field = s.field && FIELDS.includes(s.field) ? s.field : fieldOf(prompt + ' ' + (s.topic || ''), Object.fromEntries(FIELDS.map((f) => [f, {}])));
    if (s.media === 'text' && !KINDS.includes(s.kind)) throw new StudioError(`kind must be one of: ${KINDS.join(', ')}.`);
    if (s.style && !STYLES.includes(s.style)) throw new StudioError(`style must be one of: ${STYLES.join(', ')}.`); if (s.mood && !MOODS.includes(s.mood)) throw new StudioError(`mood must be one of: ${MOODS.join(', ')}.`);
    if (s.scene && !SCENES.includes(s.scene)) throw new StudioError(`scene must be one of: ${SCENES.join(', ')}.`); if (s.object && !OBJECTS.includes(s.object)) throw new StudioError(`object must be one of: ${OBJECTS.join(', ')}.`); if (s.time && !TIMES.includes(s.time)) throw new StudioError(`time must be one of: ${TIMES.join(', ')}.`);
    if (s.tone && !['plain', 'loud', 'calm', 'funny', 'formal'].includes(s.tone)) throw new StudioError('tone must be one of: plain, loud, calm, funny, formal.');
    if (given.seconds) s.given_seconds = true; if (s.media === 'video') { s.width = Math.min(limits.videoSide, s.width || 1280); s.height = Math.min(limits.videoSide, s.height || 720); s.seconds = Math.min(limits.videoSeconds, s.seconds || 15); }
    if (s.media === 'audio') s.seconds = Math.min(limits.audioSeconds, s.seconds || 60);
    if (s.media === 'image') { s.width = s.width || 1024; s.height = s.height || 1024; }
    if (s.mood && !s.tone) s.tone = { energetic: 'loud', calm: 'calm', happy: 'plain' }[s.mood] || 'plain';
    return s;
  }
  const keep = (id, trace, type) => { memory.set(id, { trace, type, at: Date.now() }); if (memory.size > 5000) memory.delete(memory.keys().next().value); };
  // Makes one thing. Returns { id, type, seed, settings, text } or { ..., file: { data, mime, ext }, info }.
  async function make(req = {}, run = {}) {
    const s = settings(req), seed = req.seed !== undefined && req.seed !== null && req.seed !== '' ? String(req.seed).slice(0, 64) : crypto.randomBytes(6).toString('hex'), id = crypto.randomBytes(9).toString('base64url'), t0 = Date.now(); M.trace = [];
    try {
      let out, extra;
      if (s.media === 'text') { const n = s.count || 1, items = []; for (let i = 0; i < n; i++) { let x; for (let k = 0; k < 6; k++) { x = writeText(M, seed + ':' + i + (k ? '.' + k : ''), s); if (!items.some((y) => y.text === x.text)) break; } items.push(x); } out = { text: items.map((x) => x.text).join(n > 1 ? '\n\n---\n\n' : ''), items: n > 1 ? items.map((x) => x.text) : undefined, info: { kind: s.kind, field: s.field, tone: s.tone, topic: s.topic || null } }; }
      else if (s.media === 'audio') { const song = writeSong(M, dice('song' + seed), s), o = play(song); out = { extra: { song, gain: o.gain }, file: { data: o.wav, mime: 'audio/wav', ext: 'wav' }, info: { ...describe(song), seconds: +o.seconds.toFixed(2), sampleRate: 44100, channels: 2 } }; }
      else if (s.media === 'image') { const o = await picture(M, seed, s); out = { file: { data: o.png, mime: 'image/png', ext: 'png' }, info: { ...o.design, width: o.width, height: o.height } }; }
      else { const own = req.song_file ? ownSong(req.song_file, s) : null; const o = await video(M, seed, s, { maxSeconds: limits.videoSeconds, progress: run.progress, ffmpeg: opt.ffmpeg, audio: own, silent: req.audio === false, full: req.full === true, captions: lines(req.captions) }); out = { file: { data: o.mp4, mime: 'video/mp4', ext: 'mp4' }, info: { seconds: +o.seconds.toFixed(2), width: o.width, height: o.height, fps: o.fps, scene: o.scene, mood: o.mood, shots: o.shots, song: o.song, colors: o.colors } }; }
      if (out.extra) { extra = out.extra; delete out.extra; } keep(id, M.trace, s.media); const { media, ...rest } = s; return { id, type: media, seed, extra: run.extra ? extra : undefined, trace: run.trace ? M.trace : undefined, ms: Date.now() - t0, settings: Object.fromEntries(Object.entries(rest).filter(([k, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && !v.length) && (media === 'text' ? !['scene', 'object', 'time', 'add', 'width', 'height', 'style', 'bpm', 'seconds', 'mood', 'title'].includes(k) : !['kind', 'tone', 'field', 'count'].includes(k)))), ...out };
    } finally { M.trace = null; }
  }
  // Words on the picture, each with its time: [{ text, start, end }] in seconds.
  const lines = (l) => (Array.isArray(l) ? l : []).map((c) => ({ text: String(c?.text || '').replace(/\s+/g, ' ').trim().slice(0, 140), start: Math.max(0, Number(c?.start) || 0), end: Number(c?.end) || 0 })).filter((c) => c.text && c.end > c.start).slice(0, 40);
  // A song from outside: its beats and bars lead the pictures. Without a length asked for, up to 30 seconds of it.
  function ownSong(file, s) { const buf = fs.readFileSync(file), t = timeline(buf), a = decode(buf); if (!s.given_seconds) s.seconds = Math.min(30, t.duration, limits.videoSeconds); return { wav: toWav({ L: resample(a.ch[0], a.rate), R: resample(a.ch[1] || a.ch[0], a.rate) }), seconds: t.duration, kicks: t.kicks.length > 3 ? t.kicks : t.beats, bar: 240 / t.bpm, bpm: t.bpm, key: t.musical_key }; }
  const resample = (x, rate) => { if (rate === 44100) return x; const n = Math.floor((x.length * 44100) / rate), o = new Float32Array(n), k = rate / 44100; for (let i = 0; i < n; i++) { const p = i * k, j = Math.floor(p), f = p - j; o[i] = x[j] * (1 - f) + (x[j + 1] ?? x[j]) * f; } return o; };
  const pickField = (req, topic) => (req.field && FIELDS.includes(req.field) ? req.field : (() => { const f = fieldOf(`${topic} ${req.genre || ''} ${req.target_audience || ''}`, Object.fromEntries(FIELDS.map((x) => [x, {}]))); return f === 'life' || (f === 'music' && !/\b(?:beats?|producers?|studio|lease|licen[cs]e|instrumental)\b/i.test(topic + ' ' + (req.target_audience || ''))) ? 'sound' : f; })()), toks = (l) => [...new Set((Array.isArray(l) ? l : []).flatMap((w) => toTokens(String(w)).filter((t) => M.id.has(t) && /\w/.test(t))))].slice(0, 60), seedOf = (req) => (req.seed !== undefined && req.seed !== null && req.seed !== '' ? String(req.seed).slice(0, 64) : crypto.randomBytes(6).toString('hex'));
  // The base calls the shell uses. Each takes plain settings and returns plain data.
  const calls = {
    // { idea, platform, goal, tone, genre, target_audience, count, max_chars, avoid: [words], prefer: [words] } -> hook, body and call to action that belong together.
    script(req) { const t = req.topic ? { topic: String(req.topic).slice(0, 200), exact: req.exact !== false } : topicOf(req.idea || req.prompt), seed = seedOf(req), n = Math.max(1, Math.min(10, Number(req.count) || 1)), base = { ...t, platform: req.platform, goal: req.goal, tone: req.tone, field: pickField(req, t.topic), ban: toks(req.avoid), boost: toks(req.prefer), max: Number(req.max_chars) || undefined, heat: req.heat ? Math.max(0.2, Math.min(1.3, Number(req.heat))) : undefined, link: req.link, name: req.name }, scripts = [], id = crypto.randomBytes(9).toString('base64url'); M.trace = []; try { for (let i = 0; i < n; i++) { let x; for (let k = 0; k < 5; k++) { x = writeScript(M, `${seed}:${i}${k ? '.' + k : ''}`, base); if (!scripts.some((y) => y.hook === x.hook)) break; } scripts.push(x); } keep(id, M.trace, 'text'); return { id, ...scripts[0], topic: t.topic, seed, scripts: n > 1 ? scripts : undefined, source: 'model', trace: M.trace }; } finally { M.trace = null; } },
    // A picture idea in words, for a cover or a thumbnail.
    visual(req) { const t = topicOf(req.idea || req.prompt || req.topic), seed = seedOf(req), o = writeText(M, seed, { kind: 'visual', tone: toneOf(req.tone), field: pickField(req, t.topic), topic: t.topic, exact: t.exact }); return { text: o.text, topic: t.topic, seed, source: 'model' }; },
    // The model's own view of a text (how natural it reads to it), with checks on opening, length, reading and the request to the reader.
    judge(req) { const text = String(req.text || req.content || ''); if (!text.trim()) throw new StudioError('text is required.'); return { ...score(M, text, { platform: req.platform, kind: KINDS.includes(req.kind) ? req.kind : 'caption', field: pickField(req, text), tone: toneOf(req.tone) }), safety: screen(text), mood: sentiment(text) }; },
    // Listens to a sound file: tempo, key, beats, sections, loudness, balance, and advice for mixing and mastering.
    listen(req) { const buf = req.data ? Buffer.from(req.data) : fs.readFileSync(req.file), t = timeline(buf); return { ...t, advice: advise(analyzeAudio(buf), { platform: req.platform, style: req.style || req.genre }) }; },
    stems(req) { return { files: (req.parts || PARTS).filter((p) => PARTS.includes(p)).map((p) => ({ name: p, data: new Uint8Array(stem(req.song, p, req.gain)) })) }; },
    midi(req) { const m = midi(req.song); return { data: new Uint8Array(m.file), tracks: m.tracks }; },
  };
  // "More like this" (rating above 0) or "less like this" (below 0) for something made earlier: the model leans toward or away from what it chose there.
  const remember = (id, trace, type) => keep(id, trace, type);
  function feedback({ id, rating } = {}) { const m = memory.get(id); if (!m) throw new StudioError('No result with that id is remembered here (results are kept for the last 5000 made).', 404); const r = Math.max(-1, Math.min(1, Number(rating) || 0)); if (!r) throw new StudioError('rating must be a number from -1 to 1, not 0.'); for (const [key, ids] of m.trace) nudge(key, ids, 0.35 * r); saveLearned(); return { ok: true, id, rating: r, learned: [...new Set(m.trace.map(([k]) => k))] }; }
  // Your own writing, so the model leans toward your words in that kind of text. Words it has never seen need retraining (see the README).
  function learn({ text, kind = 'caption', field, tone = 'plain', strength = 1 } = {}) { if (!text || typeof text !== 'string') throw new StudioError('text is required.'); if (!KINDS.includes(kind) || kind === 'article' || kind === 'lyrics') throw new StudioError(`kind must be one of: ${KINDS.filter((k) => !['article', 'lyrics'].includes(k)).join(', ')}.`); const f = field && FIELDS.includes(field) ? field : kind.startsWith('song') ? 'music' : fieldOf(text, Object.fromEntries(FIELDS.map((x) => [x, {}])));
    const toks = toTokens(text.slice(0, 20000)), known = toks.map((t) => M.id.get(t)).filter((i) => i !== undefined), unknown = [...new Set(toks.filter((t) => !M.id.has(t) && /\w/.test(t)))]; for (const tn of tone === 'any' ? ['plain', 'loud', 'calm', 'funny', 'formal'] : [tone]) nudge(`text @${kind} #${f} ~${tn}`, known, 0.12 * Math.max(0.1, Math.min(5, Number(strength) || 1))); saveLearned(); return { ok: true, kind, field: f, tone, words: known.length, unknown: unknown.slice(0, 50) }; }
  function forget({ kind, field, tone } = {}) { if (!kind) { M.learned.clear(); saveLearned(); return { ok: true, cleared: 'all' }; } let n = 0; for (const k of [...M.learned.keys()]) if (k.includes('@' + kind) && (!field || k.includes('#' + field)) && (!tone || k.includes('~' + tone))) { M.learned.delete(k); n++; } saveLearned(); return { ok: true, cleared: n }; }
  const options = () => ({ types: TYPES, text: { kinds: KINDS, tones: ['plain', 'loud', 'calm', 'funny', 'formal'], fields: FIELDS }, audio: { styles: STYLES, moods: MOODS, keys: 'C, C#, D … B with major or minor', bpm: [50, 190] }, image: { scenes: SCENES, objects: OBJECTS, moods: MOODS, times: TIMES, adds: ['rain', 'snow', 'fog', 'birds', 'stars', 'boat', 'fireflies', 'palms', 'grid', 'grain', 'balloon', 'headphones'] }, video: { note: 'image and audio settings both apply, plus seconds, width, height, fps and title' }, limits });
  return { model: M, make, calls, remember, settings, feedback, learn, forget, options, learnedState: learnedObj, setLearned: readLearned, setModel, get info() { return { parameters: Object.values(M.w).reduce((a, w) => a + w.length, 0), vocabulary: M.vocab.length, layers: M.L, width: M.d, context: M.T }; }, limits };
}
