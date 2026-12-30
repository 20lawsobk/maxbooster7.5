// What MaxCore asks of the new model: finished copy, song words, pictures, moving scenes and music.
// The model writes; this file only sorts out what may not go to a customer (made-up dates, numbers and promises).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { open } from "../core/src/studio.js";
import { compose as writeText, KINDS } from "../core/src/text.js";
import { compose as writeSong, STYLES } from "../core/src/music.js";
import { render as playSong, RATE } from "../core/src/sound.js";
import { design, paint, weather, title, SCENES } from "../core/src/picture.js";
import { flatten, mix, toBytes } from "../core/src/paint.js";
import { storyboard, camera, NEAR } from "../core/src/video.js";
import { understand } from "../core/src/understand.js";
import { dice } from "../core/src/rand.js";
import { brief, NotCopy } from "./brief.mjs";

export { NotCopy };
const TONES = { loud: /hype|loud|bold|excit|energ|punch|urgent|edgy|aggress|confident|upbeat|promotional/, calm: /calm|chill|soft|gentle|warm|mellow|relax|intimate|romantic|emotional|sad|melanch|inspir|dream/, funny: /fun|play|witty|humor|humour|cheek|quirk/, formal: /formal|profession|corporate|serious|elegant|informative/ };
export const toneOf = (t) => { const s = String(t || "").toLowerCase(); for (const [k, re] of Object.entries(TONES)) if (re.test(s)) return k; return "plain"; };
const MAKERS = /\b(?:beats?|instrumentals?|lease|leases|leasing|license|drum kit|sample pack|loops?|mixing|mastering|producers?|studio time|studio session|vocal tips|presets?)\b/i;
const SHOWS = /\b(?:tours?|concerts?|gigs?|festivals?|live (?:show|set|performance|session)|on stage|tickets?|venue|show at|shows?)\b/i;
const OTHER = { food: /\b(?:recipe|restaurant|food|cooking)\b/i, fitness: /\b(?:gym|workout|fitness)\b/i, fashion: /\b(?:merch|hoodie|t-?shirts?|clothing|streetwear|sneakers?)\b/i, business: /\b(?:agency|consulting|course|webinar)\b/i };

/** Songs speak to listeners, beats and studio work to artists; anything else to its own field. */
export function fieldOf(M, text, asked) {
  if (asked && M.has("#" + asked)) return asked;
  const known = (field, other) => (M.has("#" + field) ? field : other);
  if (SHOWS.test(text)) return known("event", "music");
  if (MAKERS.test(text)) return known("beats", "music");
  for (const [k, re] of Object.entries(OTHER)) if (re.test(text) && M.has("#" + k)) return k;
  return known("release", "music");
}

const DATES = /\b(?:mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|january|february|march|april|june|july|august|september|october|november|december)\b/gi;
const STATUS = [[/\b(?:out now|is out|finally here|is here|is ready|are ready|now available|is available|just finished|today is the day)\b/i, /\b(?:out|available|live|dropped|released|ready|here)\b/i], [/\blinks?\b|\bwebsite\b|\bprofile\b|\bbio\b/i, /\blink|https?:|website|bio\b/i], [/\bfree\b|\bdiscount\b|%|\$/i, /\bfree\b|discount|sale|%|\$/i]];
const NEVER = /\btherapy\b|\bguarantee|\baward|\bnumber one\b|#1\b|\bviral\b|\bsaves you\b|\{|\}|<|\bthe team\b|\bthis (?:this|these|my|our)\b/i;
// The same choice offered twice, or one sentence said twice, tells the reader that nobody read the text before it was posted. So does a place where a moment belongs.
const ECHO = /\b((?:the|a|an|my|your)\s[\w' ]{2,40}?)\s+or\s+\1\b|\bfrom\s+(\S[\w' ]{2,40}?)\s+to\s+\2\b|\bwhen the (?:back yard|living room|kitchen|car|bus|train|shower|gym|studio|dance floor|back seat|front row)[.!?]/i;
const words = (t) => t.split(" ").length;
const twice = (t) => { const all = sentences(t).map((x) => x.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").trim()).filter((x) => words(x) > 2); return new Set(all).size < all.length; };
/** Nothing invented may reach a customer: no date, number, offer or promise that the customer did not write. */
export function honest(text, facts) {
  if (NEVER.test(text) || /\b(\w+) \1\b/i.test(text) || ECHO.test(text) || twice(text)) return false;
  for (const d of text.match(DATES) || []) if (!facts.includes(d.toLowerCase().replace(/s$/, ""))) return false;
  for (const n of text.match(/\d+/g) || []) if (!facts.includes(n)) return false;
  if (/\b(?:zero|more|less|enough with|was no) an? /i.test(text)) return false;
  return STATUS.every(([claim, ground]) => !claim.test(text) || ground.test(facts));
}
/** Small slips of the pen that the lessons left in the model. */
export const polish = (t) => t.replace(/\bNo an? (?=[a-z])/g, "No ").replace(/\bno an? (?=[a-z])/g, "no ").replace(/([ap]\.m\.)\./g, "$1").replace(/([.!?])\s*\.(?!\.)/g, "$1").replace(/\s+([.,!?])/g, "$1").replace(/[ \t]{2,}/g, " ").trim().replace(/(^|[.!?]["']?\s+)([a-z])/g, (_, a, c) => a + c.toUpperCase());
const ASKS = /^(?:(?:listen|look|read) closer|tag |save (?:this|it)|tell (?:us|me)|which one|see you|go get it|link|take your time|it will be here|your group chat|find out more|follow|comment|share|who are you sending|where will you|get yours|try it|start with one|have a look|now is the time|go!|whenever you|learn more|press play|add it|listen (?:today|now)|sound on)/i;
const sentences = (t) => t.replace(/\s*\n+\s*/g, " ").match(/[^.!?]+(?:[.!?]+(?=\s|$)|\.(?=\S)[^.!?]*)+|[^.!?]+$/g)?.map((s) => s.trim()).filter(Boolean) || [];
const shared = (a, b) => { const g = (t) => { const w = t.toLowerCase().match(/[\p{L}\p{N}']+/gu) || [], s = new Set(); for (let i = 0; i + 3 < w.length; i++) s.add(w.slice(i, i + 4).join(" ")); return s; }, x = g(a), y = g(b); for (const k of x) if (y.has(k)) return true; return false; };

const SELL = /sale|sell|purchas|buy|convers|ad\b|ads\b|advert|stream|pre-?save|merch|ticket/i, TALK = /engag|communit|convers(?:e|ation)|question|educat|teach|tip|behind|story/i;

// Without a name there is only "this", which must not stand where a name belongs ("Press play: this.").
const NAMELESS = /(?:^|[:.!?]\s*)this[.!:]/i;
/** One finished piece of copy: an opening line, a body that keeps the customer's facts, and a request to the reader. */
export function script(S, q = {}) {
  const M = S.model, b = brief(q.idea, { goal: q.goal }), tone = toneOf(q.tone), seed = String(q.seed ?? "0") + "/" + (q.variant || 0);
  const field = fieldOf(M, `${b.said} ${q.goal || ""}`, q.field), topic = b.subject, facts = `${b.facts} ${String(q.known || "").toLowerCase()}`;
  const say = (kind, i, t = tone) => polish(writeText(M, `${seed}:${kind}:${i}`, { kind, field, tone: t, topic: topic || undefined }).text);
  const names = (t) => !topic || t.toLowerCase().includes(topic.toLowerCase());
  // The first honest try that is also the better kind; an honest one without that if there is none.
  const find = (kind, tries, fits, better = () => true) => { let spare = ""; for (let i = 0; i < tries; i++) { const t = say(kind, i, i > tries / 2 ? "plain" : tone); if (!honest(t, facts) || !fits(t)) continue; if (better(t)) return t; spare = spare || t; } return spare; };

  const hook = find("hook", 14, (t) => t.length >= 12 && t.length <= 140 && (topic || !NAMELESS.test(t)), names);
  if (!hook) throw new Error("The model found no opening line that keeps to the facts.");
  const kind = SELL.test(q.goal || "") ? "ad" : TALK.test(q.goal || "") ? "post" : "caption", long = q.length === "long", short = q.length === "short";
  // The body: without a second request to the reader, and without saying the opening line again.
  const bodyOf = (k, not = "") => { let best = ""; for (let i = 0; i < 10; i++) { const t = say(k, i, i > 6 ? "plain" : tone); if (!honest(t, facts)) continue; const text = sentences(t).filter((x) => !ASKS.test(x) && !shared(x, hook) && !(not && shared(x, not))).join(" "); if (text.length < 16) continue; if (long || short || text.length >= 45) return text; best = best || text; } return best; };
  let body = bodyOf(kind) || bodyOf("caption") || bodyOf("post"), lead = b.fact && !hook.toLowerCase().includes(b.core.toLowerCase()) ? b.fact : "";
  if (!body) throw new Error("The model found no body that keeps to the facts.");
  if (short) body = sentences(body).slice(0, 1).join(" ");
  if (long) { const more = bodyOf(kind === "caption" ? "post" : "caption", body); if (more) body += "\n\n" + more; }
  if (!lead && topic && !names(hook) && !names(body)) lead = `${topic[0].toUpperCase()}${topic.slice(1)}.`;
  if (lead) body = `${lead}${long ? "\n\n" : " "}${body}`;
  // Asking the reader to do something is a skill of its own; an older version of the model may not have learned it yet.
  const cta = KINDS.includes("cta") && M.has("@cta") ? find("cta", 6, (t) => t.length >= 10 && t.length <= 120 && !shared(t, `${hook} ${body}`)) : "";
  return { hook, body, cta, field, tone, kind, topic };
}

/** Words for a song: the hook, or hook and two verses. */
export function songWords(S, q = {}) {
  const M = S.model, mood = String(q.mood || "").toLowerCase(), tone = /sad|calm|love|roman|soft|chill|dream|mellow/.test(mood) ? "calm" : /dark|hype|energ|aggress|hard|epic/.test(mood) ? "loud" : toneOf(mood);
  for (let i = 0; i < 6; i++) { const t = polishLines(writeText(M, `${q.seed ?? 0}:words:${i}`, { kind: q.part === "hook" ? "songhook" : "lyrics", field: "music", tone }).text); if (!NEVER.test(t)) return { text: t, tone }; }
  throw new Error("The model found no usable song words.");
}
const polishLines = (t) => t.split("\n").map((l) => polish(l)).join("\n").trim();

// ── Pictures ────────────────────────────────────────────────────────────────
const MOOD_WORDS = { dark: "dark", hard: "dark", trap: "dark", drill: "dark", sad: "sad", melancholic: "sad", calm: "calm", chill: "calm", lofi: "calm", soft: "calm", happy: "happy", fun: "happy", playful: "happy", upbeat: "happy", energetic: "energetic", hype: "energetic", bold: "energetic", dreamy: "dreamy", ambient: "dreamy", romantic: "romantic", love: "romantic", rnb: "romantic", soul: "romantic", epic: "epic", cinematic: "epic", inspirational: "epic", professional: "calm" };
const moodOf = (...texts) => { for (const t of texts) for (const w of String(t || "").toLowerCase().split(/[^a-z]+/)) if (MOOD_WORDS[w]) return MOOD_WORDS[w]; return undefined; };
// Words that paint a place without naming it.
const PLACES = [["ocean", /\b(?:tides?|harbou?r|bay|sail(?:ing|or)?|island|port|river|swim|mermaid|surf|lake)\b/i], ["city", /\b(?:detroit|new york|brooklyn|chicago|atlanta|l\.?a\.?|london|downtown|uptown|block|neighbou?rhood|skyline|rooftop|penthouse|metro)\b/i], ["road", /\b(?:drive|driving|highway|journey|miles|cruis(?:e|in|ing)|ride|route|motor|wheels)\b/i], ["space", /\b(?:galaxy|cosmic|astro\w*|orbit|stars?|planet|universe|moon|mars|rocket)\b/i], ["clouds", /\b(?:heaven|sky|skies|fly(?:ing)?|angel\w*|wings|cloud)\b/i], ["field", /\b(?:summer|spring|garden|flowers?|roses?|bloom|home|harvest)\b/i], ["forest", /\b(?:wild|wolf|jungle|woods|trees?)\b/i], ["mountains", /\b(?:climb|higher|top|summit|winter|cold)\b/i], ["rays", /\b(?:gold(?:en)?|glory|shine|sun|light|victory|king|queen|crown)\b/i], ["street", /\b(?:street|corner|hood|midnight|after hours|late nights?)\b/i]];
/** What to paint: the scene the request names, or one that suits its mood. `matched` says which of the two it was. */
export function planPicture(S, q = {}) {
  const said = [q.idea, q.style].filter(Boolean).join(". "), u = understand(said, { media: "image" }), r = dice("scene" + (q.seed ?? said));
  const mood = moodOf(q.mood, q.tone, q.idea, q.genre, q.style) || u.mood || r.any(["calm", "dreamy", "epic", "dark", "energetic"]);
  const hint = PLACES.find(([, re]) => re.test(String(q.idea || "")))?.[0];
  const fits = { dark: ["city", "street", "road", "space"], sad: ["ocean", "street", "clouds"], calm: ["ocean", "mountains", "field", "clouds"], happy: ["field", "ocean", "rays", "shapes"], energetic: ["city", "waves", "rays", "road"], dreamy: ["clouds", "space", "flow", "waves"], romantic: ["ocean", "field", "city"], epic: ["mountains", "desert", "space", "road"] }[mood];
  const scene = u.scene && !(u.scene === "object" && !u.object) ? u.scene : hint || r.any(fits);
  return { scene, object: u.object, time: u.time, add: u.add || [], mood, matched: Boolean(u.scene || hint || u.object || (u.add || []).length) };
}
/** Raw RGB pixels for MaxCore's own layout to put its words on. */
export function picture(S, q = {}) {
  const plan = planPicture(S, q), W = q.width, H = q.height, seed = String(q.seed ?? q.idea ?? "0"), r = dice("picture" + seed), d = design(S.model, r, plan), p = paint(d, W, H, Math.floor(r() * 1e9));
  if (q.title) title(p.layers[4], String(q.title), W, H, d.titleAt, mix(p.lite, [1, 1, 1], 0.6));
  const rgb = toBytes(weather(flatten(p.layers, W, H), W, H, p.moving, 0, p.lite, p.seed), W, H, { vignette: d.mood === "happy" ? 0.12 : 0.3 });
  fs.writeFileSync(q.out, rgb);
  return { width: W, height: H, scene: d.scene, mood: d.mood, time: d.time, adds: d.adds, object: d.object || null, colors: p.colors, matched: plan.matched, titleAt: d.titleAt };
}

/** One shot of a film without sound: the same world for every shot of that film, seen from another place. */
export async function shot(S, q = {}) {
  const plan = planPicture(S, q), seed = String(q.seed ?? q.idea ?? "0"), count = Math.max(1, q.count || 1), at = Math.max(0, q.index || 0) % count, W = q.width & ~1, H = q.height & ~1, fps = q.fps || 24, frames = Math.max(1, Math.round(q.seconds * fps));
  const r = dice("film" + seed), base = design(S.model, r, plan), shots = storyboard(S.model, dice("shots" + seed), base.mood, Math.max(2, Math.min(6, count))), s = shots[at % shots.length], first = at === 0;
  const d = first || s.frame === "wide" ? base : { ...design(S.model, dice(`film${seed}:${at}`), { ...plan, time: base.time, mood: base.mood, scene: s.frame === "other" ? NEAR[base.scene] || base.scene : base.scene, object: s.frame === "close" ? base.object : undefined }), pal: base.pal };
  const PW = Math.round(W * 1.25), PH = Math.round(H * 1.25), p = paint(d, PW, PH, 1000 + at * 17), calm = ["calm", "dreamy", "sad", "romantic"].includes(base.mood);
  const args = ["-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${W}x${H}`, "-r", String(fps), "-i", "-", "-frames:v", String(frames), "-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "-pix_fmt", "yuv420p", q.out];
  const ff = spawn(q.ffmpeg || "ffmpeg", args, { stdio: ["pipe", "ignore", "pipe"] }); let err = "";
  ff.stderr.on("data", (x) => { err = (err + x).slice(-2000); });
  const done = new Promise((ok, no) => { ff.on("error", no); ff.on("close", (c) => (c === 0 ? ok() : no(new Error("ffmpeg: " + err.trim())))); }); ff.stdin.on("error", () => {});
  try {
    for (let f = 0; f < frames; f++) {
      const t = f / fps, cam = camera(s, t / Math.max(q.seconds, 0.5)); if (s.frame === "close" && !first) cam.zoom *= 1.35;
      const buf = toBytes(weather(flatten(p.layers, W, H, cam), W, H, p.moving, t, p.lite, p.seed), W, H, { gain: calm ? 1 + 0.03 * Math.sin(t * 1.3) : 1, vignette: 0.3 });
      if (!ff.stdin.write(buf)) await Promise.race([new Promise((ok) => ff.stdin.once("drain", ok)), done]);
    }
    ff.stdin.end(); await done;
  } catch (e) { ff.kill("SIGKILL"); throw e; }
  return { width: W, height: H, frames, scene: d.scene, mood: base.mood, shot: `${s.frame} ${s.cam}`, matched: plan.matched, colors: p.colors };
}

// ── Music ───────────────────────────────────────────────────────────────────
const GENRES = { trap: /\btrap\b|\brage\b/, drill: /\bdrill\b/, boombap: /boom ?bap|\bhip[ -]?hop\b|\brap\b|old school/, lofi: /lo-?fi|chill ?hop/, rnb: /r&b|\brnb\b|\bsoul\b|neo[ -]soul/, house: /\bhouse\b/, techno: /\btechno\b/, afrobeat: /afro/, pop: /\bpop\b/, ambient: /ambient|meditat/, cinematic: /cinematic|\bepic\b|\bscore\b|orchestr/, reggaeton: /reggaeton|dembow/, synthwave: /synth ?wave|retro ?wave|\b80s\b/ };
const UNLEARNED = /\b(?:jazz|country|rock|metal|gospel|classical|blues|folk|amapiano|phonk|latin|salsa|bachata|funk|punk|reggae|disco|dubstep|grime|k-?pop|opera)\b/;
const BY_MOOD = { dark: "trap", energetic: "trap", happy: "pop", calm: "lofi", dreamy: "ambient", romantic: "rnb", sad: "rnb", epic: "cinematic" };
/** The style the request names. Undefined when it names a genre that the model has not learned (country, rock, jazz …). */
export function styleOf(genre, text) {
  const g = String(genre || "").toLowerCase().replace(/[_]/g, " "), t = String(text || "").toLowerCase();
  if (g.trim()) { for (const [k, re] of Object.entries(GENRES)) if (re.test(g)) return k; return STYLES.includes(g.trim()) ? g.trim() : undefined; }
  for (const [k, re] of Object.entries(GENRES)) if (re.test(t)) return k;
  if (UNLEARNED.test(t)) return undefined;
  return BY_MOOD[moodOf(t)] || "trap";
}
const KEYS = { C: 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, F: 5, "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11 };
const PARTS = { drums: { pad: 0, keys: 0, bass: 0, lead: 0, rise: 0 }, bass: { pad: 0, keys: 0, lead: 0, drums: null, crash: 0, rise: 0, fill: 0 }, synth: { bass: 0, drums: null, crash: 0, rise: 0, fill: 0, lead: 1, keys: 1 }, melody: { pad: 0, keys: 0, bass: 0, drums: null, crash: 0, rise: 0, fill: 0, lead: 1, double: 0 }, chords: { bass: 0, drums: null, crash: 0, rise: 0, fill: 0, lead: 0, pad: 1, keys: 1 } };
/** A whole song of exactly the length asked for, as 32-bit samples (left, right, left …) at 44.1 kHz. */
export function song(S, q = {}) {
  const style = styleOf(q.genre, `${q.mood || ""} ${q.prompt || ""}`); if (!style) throw new Error(`The model has not learned the genre "${q.genre || "in this request"}".`);
  const seconds = q.seconds, r = dice("song" + (q.seed ?? 0)), [note, mode] = String(q.key || "").split(/\s+/), ask = { style, mood: moodOf(q.mood, q.prompt), seconds: seconds + 6, bpm: q.bpm || undefined };
  if (KEYS[note] !== undefined) { ask.key = KEYS[note]; ask.mode = /^maj/i.test(mode || "") ? "major" : "minor"; }
  const made = writeSong(S.model, r, ask); if (q.bpm) made.bpm = q.bpm;
  const bar = 240 / made.bpm, need = Math.ceil(seconds / bar), n = Math.floor(seconds * RATE + 1e-6), full = { pad: 1, keys: 1, bass: 1, lead: 1, drums: made.drums.full, crash: 1 };
  if (q.arrangement === "loop") made.sections = [{ name: "loop", bars: need, ...full, crash: 0 }];
  let have = made.sections.reduce((a, x) => a + x.bars, 0);
  while (have > need) { const l = made.sections, i = l.length > 2 ? l.length - 2 : l.length - 1; have--; if (--l[i].bars <= 0) l.splice(i, 1); }
  while (have < need) { made.sections[Math.max(0, made.sections.length - 2)].bars++; have++; }
  if (PARTS[q.part]) for (const s of made.sections) { Object.assign(s, PARTS[q.part], { soft: 0 }); if (q.part === "drums") s.drums = s.drums || made.drums.soft; if (q.part === "bass") s.bass = 1; }
  const out = playSong(made), pcm = new Float32Array(n * 2), edge = Math.min(Math.round(RATE * 1.5), Math.floor(n * 0.2)), start = Math.min(Math.round(RATE * 0.005), Math.floor(n * 0.05)); let peak = 1e-9;
  for (let i = 0; i < n; i++) { const g = Math.min(1, start ? i / start : 1, edge ? (n - 1 - i) / edge : 1); pcm[2 * i] = (out.L[i] || 0) * g; pcm[2 * i + 1] = (out.R[i] || 0) * g; peak = Math.max(peak, Math.abs(pcm[2 * i]), Math.abs(pcm[2 * i + 1])); }
  if (peak < 1e-4) throw new Error("The song came out silent.");
  fs.writeFileSync(q.out, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  return { style, bpm: made.bpm, key: made.keyName, chords: made.chords.map((c) => c.name), form: made.sections.map((x) => ({ section: x.name, bars: x.bars })), samples: n, sampleRate: RATE, peak };
}

/** A new version must be able to do its whole job before anybody gets it. */
export async function exam(S, { ffmpeg, texts = 18 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-exam-")), result = { texts: 0, tried: 0 };
  try {
    const ideas = ["Midnight Sleeve", "my new single Night Drive", "beat pack for rappers", "Announce my album \"Low Tide\""], tones = ["hype", "calm", "funny", "professional", ""], goals = ["awareness", "sales", "engagement"];
    for (let i = 0; i < texts; i++) { result.tried++; try { const s = script(S, { idea: ideas[i % 4], tone: tones[i % 5], goal: goals[i % 3], seed: i }); if (s.hook && s.body) result.texts++; } catch (e) { result.last = e.message; } }
    result.words = songWords(S, { mood: "dark", seed: 1 }).text.split("\n").length;
    const p = picture(S, { idea: "rainy city at night", width: 160, height: 160, seed: 1, out: path.join(dir, "p") }); result.picture = p.scene;
    const m = song(S, { genre: "trap", seconds: 6, bpm: 140, key: "C minor", seed: 1, out: path.join(dir, "m") }); result.song = m.style;
    if (ffmpeg !== false) { const v = await shot(S, { idea: "ocean at dusk", seconds: 0.5, width: 96, height: 64, fps: 8, seed: 1, out: path.join(dir, "v.mp4"), ffmpeg }); result.shot = v.scene; }
    return { ...result, passed: result.texts >= result.tried * 0.95 && result.words > 6 && SCENES.includes(p.scene) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Opens a version of the model. Customers' texts never teach it, so nothing of theirs can surface elsewhere. */
export function load(file) { const S = open({ model: file, learned: false }); return S; }
