// What MaxCore asks of the new model: finished copy, ads, song words, pictures, moving scenes, voices and music.
// The model writes; this file only sorts out what may not go to a customer (made-up dates, numbers and promises).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { open } from "../core/src/studio.js";
import { compose as writeText, script as writeScript, paid } from "../core/src/text.js";
import { choose, SHOW } from "../core/src/ads.js";
import { narrate, resample, VOICES } from "../core/src/voice.js";
import { VIEWS } from "../core/src/photo.js";
import { named } from "../core/src/supply.js";
import { DESIGN_LOOKS, DESIGN_COLOURS, templateCount } from "../core/src/templates.js";
import { words as trendWords } from "../core/src/trends.js";
import { fit, goalOf, ROOM } from "../core/src/shell.js";
import { compose as writeSong, STYLES, ALL_STYLES, METRES, INSTRUMENTS } from "../core/src/music.js"; import { recordedIn, ownAsked, ownIn, OWN_NAMES } from "../core/src/sound.js"; import { bandCredits } from "../core/src/band.js"; import { MORE_WORDS, metreOfWords, instrumentsOfWords } from "../core/src/styles.js"; import { ledBy, finishLike, withPersona } from "../core/src/yours.js"; import { DESK_STEMS } from "../core/src/desk.js"; import { analyzeAudio } from "../core/src/analyze.js";
import { render as playSong, RATE, wav as wavOf } from "../core/src/sound.js"; import { songWithVoice } from "../core/src/sing.js";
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
  if (SHOWS.test(text)) return known("event", "sound");
  if (MAKERS.test(text)) return known("beats", "sound");
  for (const [k, re] of Object.entries(OTHER)) if (re.test(text) && M.has("#" + k)) return k;
  return known("sound", "music");
}

const DATES = /\b(?:mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|january|february|march|april|june|july|august|september|october|november|december)\b/gi;
const STATUS = [[/\b(?:out now|is out|out in the world|finally here|is here|is live|is ready|are ready|now available|is available|available for you|just finished|today is the day|just dropped)\b/i, /\b(?:out|available|live|dropped|released|ready|here)\b/i], [/\blinks?\b|\bwebsite\b|\bour (?:store|shop|page)\b|\bprofile\b|\bbio\b/i, /\blink|https?:|website|store|shop|bio\b/i], [/\bfree\b|\bdiscount\b|%|\$/i, /\bfree\b|discount|sale|%|\$/i]];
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
export const polish = (t) => t.replace(/\bfor waiting for\b/g, "while you wait for").replace(/\bNo an? (?=[a-z])/g, "No ").replace(/\bno an? (?=[a-z])/g, "no ").replace(/([ap]\.m\.)\./g, "$1").replace(/\bin the (?=(?:front porch|dance floor|balcony|bridge|front steps)\b)/g, "on the ").replace(/\bin (?=your headphones\b)/g, "on ").replace(/([.!?])\s*\.(?!\.)/g, "$1").replace(/\s+([.,!?])/g, "$1").replace(/[ \t]{2,}/g, " ").trim().replace(/(^|[.!?]["']?\s+)([a-z])/g, (_, a, c) => a + c.toUpperCase());
const sentences = (t) => t.replace(/\s*\n+\s*/g, " ").match(/[^.!?]+(?:[.!?]+(?=\s|$)|\.(?=\S)[^.!?]*)+|[^.!?]+$/g)?.map((s) => s.trim()).filter(Boolean) || [];
const shared = (a, b) => { const g = (t) => { const w = t.toLowerCase().match(/[\p{L}\p{N}']+/gu) || [], s = new Set(); for (let i = 0; i + 3 < w.length; i++) s.add(w.slice(i, i + 4).join(" ")); return s; }, x = g(a), y = g(b); for (const k of x) if (y.has(k)) return true; return false; };

// "That is the feeling." means nothing once the sentence before it is gone.
const LEANS = /^(?:that|then|now|this time|until then|you will|more soon)\b/i;
// Without a name there is only "this", which must not stand where a name belongs ("Press play: this.").
const NAMELESS = /(?:^|[:.!?]\s*)this[.!:]/i;
// "Out Friday" is not out yet: nobody can play it today.
const UPCOMING = /\b(?:pre-?(?:save|order)|coming(?: soon| up)?|soon|tomorrow|next (?:week|month|year)|(?:out|drops?|dropping|releas\w+|arriv\w+|lands?|premier\w+)\s+(?:on\s+|this\s+|next\s+)?(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:out|drops?|dropping|releas\w+)\s+(?:on\s+|in\s+)?(?:january|february|march|april|may|june|july|august|september|october|november|december|\d))/i;
const TODAY = /\b(?:play|stream|listen|press play|hear|get|grab|take|add|out)\b[^.!?]*\b(?:now|today|tonight|wherever you listen)\b|\bright now\b|\bpress play\b/i;

// The stages of a campaign. Before release day nobody can play it yet; from release day on it is out.
const BEFORE = new Set(["announce", "tease", "story", "snippet", "lyric", "process", "follow", "countdown"]);
const AFTER = new Set(["release", "thanks", "react", "discuss", "discover"]);
const stageOf = (s) => (BEFORE.has(s) || AFTER.has(s) ? s : "");
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const COUNT = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen"];
/** What only the calendar knows: how long until release day, or which day it is. True on the day the post is planned for. */
function dated(stage, day, release) {
  if (!Number.isInteger(day) || day >= 0) return "";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(release || "")) ? new Date(`${release}T12:00:00Z`) : null;
  if (stage === "countdown") return day === -1 ? "Tomorrow." : day === -7 ? "One week to go." : day === -14 ? "Two weeks to go." : -day < COUNT.length ? `${COUNT[-day]} days to go.` : "";
  if ((stage === "announce" || stage === "follow") && date && !Number.isNaN(date.getTime())) return `Out ${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}.`;
  return "";
}

/** What many posts of the current report speak about makes the model's own words for it a little more likely. */
const leaning = (S, q) => (q.trends ? trendWords(q.trends, q.platform, (w) => S.model.has(w)) : []);
const leaned = (list, ...texts) => { const said = new Set(texts.join(" ").toLowerCase().match(/[a-z]+/g) || []), l = list.filter((w) => said.has(w)); return l.length ? { leaned: l } : {}; };

/** One finished piece of copy: an opening line, a body that keeps the customer's facts, and a request to the reader. */
export function script(S, q = {}) {
  const M = S.model, b = brief(q.idea, { goal: q.goal }), tone = toneOf(q.tone), seed = String(q.seed ?? "0") + "/" + (q.variant || 0);
  // In a campaign the stage decides what is true: before release day it is not out, from release day on it is.
  // The facts are then only the customer's own, never the planner's instructions around them.
  const stage = stageOf(q.stage), after = stage ? stageOf(q.after) || "none" : "", topicOf = b.subject;
  const field = stage ? (q.field === "beats" || /\bbeats?\b|\binstrumental/i.test(b.said) && !/\bsong\b/i.test(b.said) ? "beats" : "sound") : fieldOf(M, `${b.said} ${q.goal || ""}`, q.field), topic = topicOf;
  const facts = stage ? `${topic || ""} ${String(q.known || "").toLowerCase()}${AFTER.has(stage) ? " out today" : ""}` : `${b.facts} ${String(q.known || "").toLowerCase()}`, early = stage ? BEFORE.has(stage) : UPCOMING.test(b.facts);
  // Nothing said in an earlier post of the same campaign is said again; the name itself may come back.
  const unnamed = (t) => (topic ? t.split(topic).join("T").split(topic.toLowerCase()).join("T") : t), avoid = unnamed(String(q.avoid || ""));
  const long = q.length === "long", short = q.length === "short", platform = String(q.platform || "").toLowerCase();
  const fair = (t) => honest(t, facts) && !(early && (TODAY.test(t) || STATUS[0][0].test(t))) && (topic || !NAMELESS.test(t)) && !(avoid && shared(unnamed(t), avoid));
  // What is wrong with one sentence of the body leaves with that sentence. A wrong opening or request spoils the whole try.
  const mend = (hook, last = "", seen = "") => (p) => {
    for (const k of ["hook", "body", "cta"]) p[k] = polish(p[k]);
    if (hook) p.hook = hook;
    let gone = false; p.body = sentences(p.body).filter((x) => { const keep = fair(x) && !shared(x, `${p.hook} ${seen}`) && !(gone && LEANS.test(x)); gone = !keep; return keep; }).join(" ");
    return fair(p.hook) && p.hook.length >= 12 && p.hook.length <= 140 && p.body.length >= 24 && !twice(`${p.hook} ${p.body} ${seen}`)
      && (Boolean(last) || (fair(p.cta) && p.cta.length >= 10 && p.cta.length <= 120 && !shared(p.cta, `${p.hook} ${p.body}`)));
  };
  // Nobody can stream or buy it yet, so the reader is asked to stay close.
  const goal = early && ["streams", "sales"].includes(goalOf(q.goal)) ? "follow" : q.goal;
  const lean = leaning(S, q), ask = { boost: lean, topic: topic || undefined, exact: b.known, goal, platform, field, max: 1e6, stage: stage || undefined, after: after || undefined };
  const write = (part, judge) => { for (const [t, tries] of tone === "plain" ? [["plain", 24]] : [[tone, 16], ["plain", 12]]) try { return writeScript(M, `${seed}${part}${t}`, { ...ask, tone: t, tries, judge }); } catch { /* No try in this tone kept to the facts; the plain one is next. */ } return null; };
  const made = write("", mend());
  if (!made) throw new Error("The model found no text that keeps to the facts.");
  let { hook, body, cta } = made;
  const names = (t) => !topic || t.toLowerCase().includes(topic.toLowerCase());
  let lead = stage ? dated(stage, q.day, q.release) : b.fact && !hook.toLowerCase().includes(b.core.toLowerCase()) ? b.fact : "";
  if (short) body = sentences(body).slice(0, 1).join(" ");
  if (long) { const more = write(":more", mend(hook, cta, body)); if (more) body += `\n\n${more.body}`; }
  if (topic && !names(hook) && !names(body) && !names(lead)) lead = `${lead ? lead + " " : ""}${topic[0].toUpperCase()}${topic.slice(1)}.`;
  if (lead) body = `${lead}${long ? "\n\n" : " "}${body}`;
  // A platform with little room gets fewer sentences, never half of one. What the customer wrote goes last.
  const room = Math.min(ROOM[platform] || 1e6, Number(q.max) || 1e6) - hook.length - cta.length - 4;
  if (body.length > room) body = fit(body, Math.max(40, room));
  return { hook, body, cta, field, tone: made.tone, kind: stage ? "campaign" : "promo", group: made.platform_group, goal: made.goal, topic, ...(stage ? { stage, after } : {}), ...leaned(lean, hook, body, cta) };
}

/**
 * One ad of a set. Every ad of the set keeps to an angle of its own (a problem, a contrast, a doubt …), and the angles are
 * chosen from what this account's ads did before: `results` are its measured runs. Without results the set is a spread.
 */
export function ad(S, q = {}) {
  const M = S.model;
  if (!M.has("@paid")) throw new Error("This version of the model has not learned ads.");
  const b = brief(q.idea, { goal: q.goal }), field = fieldOf(M, `${b.said} ${q.goal || ""}`, q.field), seed = String(q.seed ?? "0"), nth = Math.max(0, q.variant || 0), count = Math.max(4, Math.min(10, q.count || 0), nth + 1);
  const say = (v) => String(v || "").replace(/\s+/g, " ").trim().slice(0, 120), given = { offer: say(q.offer), fact: say(q.fact), until: say(q.until) };
  const early = UPCOMING.test(b.facts), wanted = goalOf(q.goal), goal = early && ["streams", "sales"].includes(wanted) ? "follow" : wanted === "streams" && !["sound", "music"].includes(field) ? "aware" : wanted;
  const picked = choose(Array.isArray(q.results) ? q.results : [], { goal, platform: q.platform, angles: q.angles, ...given }, count, dice("ads" + seed)), known = picked.learned;
  const facts = `${b.facts} ${String(q.known || "").toLowerCase()} ${Object.values(given).join(" ").toLowerCase()}`, asked = toneOf(q.tone), lean = leaning(S, q);
  const fair = (t) => honest(t, facts) && !(early && (TODAY.test(t) || STATUS[0][0].test(t))) && (b.subject || !NAMELESS.test(t));
  const judge = (p) => {
    if (!["sound", "music", "beats", "event"].includes(field) && ["headline", "hook", "body", "cta"].some((k) => /\b(?:play|listen|loud(?:er)?|turn it up|hear)\b/i.test(p[k]))) return false;
    // Without a name the lessons say "this", and "this is this" says nothing.
    if (!b.subject && ["headline", "hook", "body", "cta"].some((k) => /\bthis\b[^.!?]*\bthis\b|\b(?:here is|is|of|on) this(?=[.,!?]|$)/i.test(p[k]))) return false;
    for (const k of ["headline", "hook", "body", "cta"]) p[k] = polish(p[k]);
    let gone = false; p.body = sentences(p.body).filter((x) => { const keep = fair(x) && !shared(x, p.hook) && !(gone && LEANS.test(x)); gone = !keep; return keep; }).join(" ");
    return ["headline", "hook", "cta"].every((k) => fair(p[k])) && p.headline.length >= 4 && p.hook.length >= 12 && p.hook.length <= 140 && p.body.length >= 24 && p.cta.length >= 10 && p.cta.length <= 120 && !twice(`${p.hook} ${p.body}`) && !shared(p.cta, `${p.hook} ${p.body}`);
  };
  // The angle first asked for; if nothing on it keeps to the facts, the next one of the set.
  for (const angle of [...picked.list.slice(nth % count), ...picked.list]) for (const tone of [...new Set([asked === "plain" ? SHOW[angle].tone : asked, SHOW[angle].tone, "plain"])]) {
    try {
      const made = paid(M, `${seed}:${nth}:${angle}:${tone}`, { angle, platform: String(q.platform || "").toLowerCase(), goal, tone, field, topic: b.subject || undefined, exact: b.known, ...given, boost: lean, tries: 12, judge });
      if (b.subject && ![made.headline, made.hook, made.body].some((t) => t.toLowerCase().includes(b.subject.toLowerCase()))) made.body = `${b.subject[0].toUpperCase()}${b.subject.slice(1)}. ${made.body}`;
      return { headline: made.headline.slice(0, 60), hook: made.hook, body: made.body, cta: made.cta, angle, tone: made.tone, goal: made.goal, field, topic: b.subject, group: made.platform_group, first_shot: SHOW[angle].first, voice_speed: SHOW[angle].speed, chosen: picked.why, ...(known && known.impressions ? { leading: known.leading, leader: known.leader, certainty: known.certainty, counted_as: known.counted_as } : {}), ...leaned(lean, made.headline, made.hook, made.body, made.cta) };
    } catch { /* Nothing on this angle in this tone kept to the facts. */ }
  }
  throw new Error("The model found no ad that keeps to the facts.");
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
// What a request must hold for the camera: a thing or a wide landscape it can take, or nothing in particular (then it takes
// a record, a phone, a turntable … with a cover that the model draws for the request). Streets, forests and weather are drawn.
const camera_can = (plan, q) => q.look === "photo" || (q.look === "auto" && !(plan.add || []).length && (!plan.matched || plan.object || VIEWS.includes(plan.scene) || named(q.idea)));
const shoot_ask = (plan, q) => ({ prompt: [q.idea, q.style].filter(Boolean).join(". ").slice(0, 3000) || "a new release", look: q.look, loose: true, mood: plan.mood, time: plan.time, object: plan.object, scene: plan.matched && !plan.object && VIEWS.includes(plan.scene) ? plan.scene : undefined,
  width: q.width, height: q.height, seed: String(q.seed ?? q.idea ?? "0"), platform: q.platform || undefined, ...(q.trends ? { trends: q.trends } : {}) });
/** A photograph by the model's own camera, or null when a drawing suits the request better. */
async function photograph(S, q, plan) {
  if (!camera_can(plan, q)) return null;
  // Light costs time by the pixel: a small server takes a smaller photograph, and MaxCore enlarges it.
  const k = Math.min(1, (q.side || 1080) / Math.min(q.width, q.height)), size = { width: Math.max(64, Math.round(q.width * k)), height: Math.max(64, Math.round(q.height * k)) };
  const made = await S.make({ type: "image", ...shoot_ask(plan, q), ...size, title: q.title || undefined, budget: q.budget || 12 }, { raw: true });
  if (made.info.look !== "photo") return null;
  fs.writeFileSync(q.out, made.file.data);
  const i = made.info;
  return { width: i.width, height: i.height, look: "photo", scene: i.scene || i.object, object: i.object || null, mood: i.mood, time: i.time, light: i.light, surface: i.on, angle: i.angle, place: i.place, samples: i.samples, from: i.from, matched: plan.matched, ...(made.settings.trends ? { trends: made.settings.trends } : {}) };
}
/** Raw RGB pixels for MaxCore's own layout to put its words on: a photograph (look "auto" or "photo") or a drawing. */
export async function picture(S, q = {}) {
  const plan = planPicture(S, q);
  if (q.look && q.look !== "art") { const made = await photograph(S, q, plan); if (made) return made; }
  return draw(S, q, plan);
}
function draw(S, q, plan) {
  const W = q.width, H = q.height, seed = String(q.seed ?? q.idea ?? "0"), r = dice("picture" + seed), d = design(S.model, r, plan), p = paint(d, W, H, Math.floor(r() * 1e9));
  // Light letters across a light moon cannot be read: the title moves to the lower edge.
  if (q.title && d.sun && d.titleAt < 0.5 && Math.abs(d.sun.x - 0.5) < 0.3) d.titleAt = 8 / 9;
  if (q.title) title(p.layers[4], String(q.title), W, H, d.titleAt, mix(p.lite, [1, 1, 1], 0.6));
  const rgb = toBytes(weather(flatten(p.layers, W, H), W, H, p.moving, 0, p.lite, p.seed), W, H, { vignette: d.mood === "happy" ? 0.12 : 0.3 });
  fs.writeFileSync(q.out, rgb);
  return { width: W, height: H, look: "art", scene: d.scene, mood: d.mood, time: d.time, adds: d.adds, object: d.object || null, colors: p.colors, matched: plan.matched, titleAt: d.titleAt };
}

/** A finished film from one sentence: words, voice, song, pictures, cuts on the beat, captions and a card at the end. */
export async function film(S, q = {}) {
  // An edited timeline makes the same film with those pieces changed; everything else is a film from the request itself (long ones in chapters).
  // A clip is one shot and its sound, nothing written on it: from a sentence, a picture, a first and a last picture, or an earlier clip made longer.
  // A first cut of footage in which somebody talks goes to the cutting room for that; a template is a film request like any other.
  const { out, timeline, edits, clip, talk, ...ask } = q, made = talk ? await S.calls.talk({ width: ask.width, height: ask.height, fps: ask.fps, seed: ask.seed, title: ask.topic || undefined, name: ask.name, ...(ask.brief ? { brief: ask.brief } : {}), ...(ask.finish ? { look: ask.finish } : {}), ...Object.fromEntries(['colour', 'mix', 'sfx', 'titles', 'layers', 'sharp'].filter((k) => ask[k] !== undefined && ask[k] !== null).map((k) => [k, ask[k]])), ...talk, out }) : clip ? await S.calls.clip({ width: ask.width, height: ask.height, fps: ask.fps, seed: ask.seed, ...(ask.mood ? { mood: ask.mood } : {}), ...(ask.finish ? { look: ask.finish } : {}), ...(ask.look === 'art' ? { art: true } : {}), ...(clip.say && ask.voice ? { voice: ask.voice } : {}), ...(!clip.prompt && !clip.extend && !clip.first_file && !clip.image_file && ask.brief ? { prompt: ask.brief } : {}), ...clip, out }) : timeline && Array.isArray(edits) ? await S.calls.edit({ timeline, ops: edits, out }) : await S.calls.film({ ...ask, ...(edits ? { edits } : {}), out }), p = made.plan;
  return { seconds: p.seconds, width: p.width, height: p.height, fps: p.fps, mood: p.mood, style: p.style ?? null, bpm: p.bpm, key: p.key ?? null, cuts: p.cuts, shots: p.shots, lines: p.lines, script: p.script ?? null, captions: p.captions.map((c) => ({ text: c.text, start: +c.start.toFixed(2), end: +c.end.toFixed(2) })), voice: Boolean(p.said?.length), took: p.took, timeline: p.timeline ?? null, ...(p.chapters ? { chapters: p.chapters } : {}), ...(p.presenter ? { presenter: p.presenter } : {}), ...(p.look ? { look: p.look } : {}), ...(p.reference ? { reference: p.reference } : {}), ...(p.clip ? { clip: p.clip } : {}), ...(p.room ? { room: p.room } : {}), ...(p.morph ? { morph: p.morph } : {}), ...(p.alive ? { alive: p.alive } : {}), ...(p.product ? { product: p.product } : {}), ...(p.presenters ? { presenters: p.presenters, voices: p.voices } : {}), ...(p.meters ? { meters: p.meters } : {}), ...(p.effects ? { effects: p.effects } : {}), ...(p.template ? { template: p.template } : {}), ...(p.talk ? { talk: p.talk } : {}), ...(p.left_out ? { left_out: p.left_out } : {}), ...(p.changed?.length ? { changed: p.changed } : {}), ...(p.painted ? { painted: p.painted } : {}), ...(p.trends ? { trends: p.trends } : {}), ...(p.notes ? { notes: p.notes } : {}), ...(p.voice_like ? { voice_like: p.voice_like } : {}) };
}

/** A mix film: new songs back to back, each with its own moving picture and its title. { brief, minutes, tracks, styles, name, artist, width, height, fps, seed, out } */
export async function tape(S, q = {}) { const made = await S.calls.tape(q), p = made.plan; return { tape: true, name: p.name, artist: p.artist, seconds: p.seconds, width: p.width, height: p.height, fps: p.fps, tracks: p.tracks, chapters: p.chapters, tracklist: p.tracklist, took: p.took }; }
/** A page of the templates in their designs (a look and a colour each): { count, page, pages, size, templates }. */
export const templatePage = (S, q = {}) => S.calls.templates({ template: q.template, look: q.look, colour: q.colour, find: q.find, page: q.page, size: q.size });
/** What can be named in a film request: templates, sound effects, looks, presenters, camera moves. */
export function lists(S) {
  return { templates: S.calls.templates(), template_designs: { looks: DESIGN_LOOKS, colours: Object.keys(DESIGN_COLOURS), count: templateCount() }, effects: S.calls.effects(), looks: S.calls.looks(), presenters: S.calls.presenters(), moves: ["push", "pull", "left", "right", "rise", "fall", "still", "orbit", "crane", "dolly", "reveal", "handheld"], turns: ["cut", "melt", "whip", "push", "flash", "wipe", "lift", "morph"], clip: S.options().clip };
}

/** Does a film carry the mark that says a machine made it? { file } -> { made_by_machine, picture, sound, says }. */
export function markOf(S, q = {}) { return S.calls.mark({ file: q.file }); }
/** A thing photographed on a plain background, taken off it: { file, out } -> { file, kept, plain }. */
export function cutoutOf(S, q = {}) { return S.calls.cutout({ file: q.file, out: q.out }); }
/** What a clip can be asked for: camera moves, sounds, what moves in a place, what can be put in and taken out. */
export function clipLists(S) { return S.options().clip; }
/** A finished film as a project for another editor: clips without words, the sound in its parts, subtitles, FCPXML, Final Cut 7 XML and EDL. */
export async function project(S, q = {}) {
  return S.calls.project({ timeline: q.timeline, dir: q.dir, zip: q.zip, name: q.name });
}

/** What a frame holds, for a colourist: levels, clipping and the three scopes as a picture. */
export function scopes(S, q = {}) {
  const s = S.calls.scopes({ video_file: q.video_file, image_file: q.image_file, at: q.at, picture: q.picture });
  return { width: s.width, height: s.height, at: s.at, levels: s.levels, clipped: s.clipped, histogram: s.histogram, picture: s.picture ?? null };
}

/** A voice of somebody's own, built from their recordings; the first one is the consent line. */
/** A built-in voice set towards somebody's own pitch, pace and brightness, from half a minute of them: { file, consent, name, out }. */
export function voiceLike(S, q = {}) { const { voice, ...made } = S.calls.voiceLike({ file: q.file, consent: q.consent, name: q.name, out: q.out }); return made; }
export function voiceFrom(S, q = {}) {
  return S.calls.voiceFrom({ name: q.name, items: q.items, out: q.out, consent: q.consent, credit: q.credit });
}

/** One shot of a film without sound: the same world for every shot of that film, seen from another place. */
export async function shot(S, q = {}) {
  const plan = planPicture(S, q);
  // Water and clouds move, and the camera's do not: those films are drawn.
  if (q.look && q.look !== "art" && camera_can(plan, q) && !(plan.matched && !plan.object && ["ocean", "clouds"].includes(plan.scene))) {
    const made = await S.make({ type: "video", ...shoot_ask(plan, q), fps: Math.min(30, q.fps || 24), quality: q.quality || "draft", audio: false }, { only: { index: q.index || 0, count: q.count || 1, seconds: q.seconds }, out: q.out }), i = made.info;
    if (i.look === "photo") return { width: i.width, height: i.height, look: "photo", frames: Math.ceil(i.seconds * i.fps), scene: i.scene, mood: i.mood, shot: i.shots[0], matched: plan.matched, ...(made.settings.trends ? { trends: made.settings.trends } : {}) };
  }
  const seed = String(q.seed ?? q.idea ?? "0"), count = Math.max(1, q.count || 1), at = Math.max(0, q.index || 0) % count, W = q.width & ~1, H = q.height & ~1, fps = q.fps || 24, frames = Math.max(1, Math.round(q.seconds * fps));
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
  return { width: W, height: H, look: "art", frames, scene: d.scene, mood: base.mood, shot: `${s.frame} ${s.cam}`, matched: plan.matched, colors: p.colors };
}

// ── Voices ──────────────────────────────────────────────────────────────────
/** The text read aloud by a recorded person (CC0 recordings), as 32-bit samples of one channel at 44.1 kHz. */
export function voice(S, q = {}) {
  const all = VOICES(), name = all.includes(q.voice) ? q.voice : all[0];
  if (!name) throw new Error("No recorded voice is installed.");
  const said = narrate(String(q.text || "").slice(0, 6000), { voice: name, speed: Math.max(0.6, Math.min(1.7, q.speed || 1)), pitch: Math.max(-6, Math.min(6, q.pitch || 0)), ffmpeg: q.ffmpeg });
  const x = Float32Array.from(resample(said.samples, said.rate, RATE)); let peak = 1e-9; for (const v of x) peak = Math.max(peak, Math.abs(v));
  if (peak < 1e-3) throw new Error("The voice came out silent.");
  for (let i = 0; i < x.length; i++) x[i] *= 0.89 / peak;
  fs.writeFileSync(q.out, Buffer.from(x.buffer, x.byteOffset, x.byteLength));
  return { voice: name, voices: all, seconds: x.length / RATE, sampleRate: RATE, lines: said.lines };
}

// ── Music ───────────────────────────────────────────────────────────────────
const GENRES = { trap: /\btrap\b|\brage\b/, drill: /\bdrill\b/, boombap: /boom ?bap|\bhip[ -]?hop\b|\brap\b|old school/, lofi: /lo-?fi|chill ?hop/, rnb: /r&b|\brnb\b|\bsoul\b|neo[ -]soul/, house: /\bhouse\b/, techno: /\btechno\b/, afrobeat: /afro/, pop: /\bpop\b/, ambient: /ambient|meditat/, cinematic: /cinematic|\bepic\b|\bscore\b|orchestr/, reggaeton: /reggaeton|dembow/, synthwave: /synth ?wave|retro ?wave|\b80s\b/ };
const UNLEARNED = /\b(?:bachata|grime|opera|flamenco|polka)\b/;
// The styles that stand on a taught one (jazz, rock, country ...), by the words a request may use for them.
// A word that is also an instrument ("with a piano") names its style only when the request names no other.
const ALSO_AN_INSTRUMENT = ["piano", "cowbell", "wobble", "log drum"], reOf = (words) => new RegExp(words.map((w) => `(?<![a-z])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z])`).join("|"));
const MORE_RE = Object.entries(MORE_WORDS).map(([k, words]) => [k, words.filter((w) => !ALSO_AN_INSTRUMENT.includes(w))]).filter(([, words]) => words.length).map(([k, words]) => [k, reOf(words)]), MORE_LAST = Object.entries(MORE_WORDS).map(([k, words]) => [k, words.filter((w) => ALSO_AN_INSTRUMENT.includes(w))]).filter(([, words]) => words.length).map(([k, words]) => [k, reOf(words)]);
const wordStyle = (t) => { for (const [k, re] of MORE_RE) if (re.test(t)) return k; for (const [k, re] of Object.entries(GENRES)) if (re.test(t)) return k; for (const [k, re] of MORE_LAST) if (re.test(t)) return k; return undefined; };
const BY_MOOD = { dark: "trap", energetic: "trap", happy: "pop", calm: "lofi", dreamy: "ambient", romantic: "rnb", sad: "rnb", epic: "cinematic" };
// A genre given by the name a store has for it, where that name alone is too plain a word to look for in a sentence.
const GENRE_NAMED = { holiday: "christmas", holidays: "christmas", kids: "children", children: "children", "children music": "children", world: "worldmusic", international: "worldmusic" };
/** The style the request names. Undefined when it names a genre that the model has not learned (opera, polka …). */
export function styleOf(genre, text) {
  const g = String(genre || "").toLowerCase().replace(/[_]/g, " "), t = String(text || "").toLowerCase();
  if (g.trim()) return ALL_STYLES.includes(g.trim()) ? g.trim() : GENRE_NAMED[g.trim()] || wordStyle(g);
  const named = wordStyle(t); if (named) return named;
  if (UNLEARNED.test(t)) return undefined;
  return BY_MOOD[moodOf(t)] || "trap";
}
const KEYS = { C: 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, F: 5, "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11 };
const PARTS = { drums: { pad: 0, keys: 0, bass: 0, lead: 0, rise: 0 }, bass: { pad: 0, keys: 0, lead: 0, drums: null, crash: 0, rise: 0, fill: 0 }, synth: { bass: 0, drums: null, crash: 0, rise: 0, fill: 0, lead: 1, keys: 1 }, melody: { pad: 0, keys: 0, bass: 0, drums: null, crash: 0, rise: 0, fill: 0, lead: 1, double: 0 }, chords: { bass: 0, drums: null, crash: 0, rise: 0, fill: 0, lead: 0, pad: 1, keys: 1 } };
/** What the model composed, cut to the bars that the length needs. The same request always gives the same song. */
function composed(S, q) {
  const style = styleOf(q.genre, `${q.mood || ""} ${q.prompt || ""}`); if (!style) throw new Error(`The model has not learned the genre "${q.genre || "in this request"}".`);
  if (q.metre && !METRES[q.metre]) throw new Error(`A bar is one of: ${Object.keys(METRES).join(", ")}.`);
  const r = dice("song" + (q.seed ?? 0)), [note, mode] = String(q.key || "").split(/\s+/), ask = { style, mood: moodOf(q.mood, q.prompt), seconds: q.seconds + 6, bpm: q.bpm || undefined, metre: q.metre || metreOfWords(`${q.mood || ""} ${q.prompt || ""}`) || undefined, instruments: q.instruments || instrumentsOfWords(`${q.mood || ""} ${q.prompt || ""}`, INSTRUMENTS) || undefined, band: q.band === "synth" ? "synth" : undefined };
  if (KEYS[note] !== undefined) { ask.key = KEYS[note]; ask.mode = /^maj/i.test(mode || "") ? "major" : "minor"; }
  // Your sound: a profile leads what the request leaves open; `lean` only makes the model lean toward the chords you go round on.
  const led = q.profile ? ledBy(q.profile, ask, dice("led" + (q.seed ?? 0))) : null; let made;
  if (q.lean?.rounds?.length) { S.calls.learnSound({ rounds: q.lean.rounds, strength: q.lean.strength }); try { made = writeSong(S.model, r, led ? led.ask : ask); } finally { S.forget({ kind: "chords" }); } } else made = writeSong(S.model, r, led ? led.ask : ask);
  if (q.bpm) made.bpm = q.bpm;
  if (q.desk) made.desk = q.desk;
  // Sounds of the caller's own (one hit of a drum, one note of an instrument): read and checked here, played by the band in the place of its own.
  if (q.own) { const mine = ownAsked(q.own); if (mine) made.own = mine; }
  const need = Math.ceil(q.seconds / ((60 / made.bpm / 4) * METRES[made.metre || "4/4"].steps)), full = { pad: 1, keys: 1, bass: 1, lead: 1, drums: made.drums.full, crash: 1 };
  if (q.arrangement === "loop") made.sections = [{ name: "loop", bars: need, ...full, crash: 0 }];
  let have = made.sections.reduce((a, x) => a + x.bars, 0);
  while (have > need) { const l = made.sections, i = l.length > 2 ? l.length - 2 : l.length - 1; have--; if (--l[i].bars <= 0) l.splice(i, 1); }
  while (have < need) { made.sections[Math.max(0, made.sections.length - 2)].bars++; have++; }
  if (PARTS[q.part]) for (const s of made.sections) { Object.assign(s, PARTS[q.part], { soft: 0 }); if (q.part === "drums") s.drums = s.drums || made.drums.soft; if (q.part === "bass") s.bass = 1; }
  // Finished as loud and as bright as your own: the master of its desk, unless the request sets one itself.
  if (led) { const first = playSong(made), cut = Math.min(first.L.length, RATE * 60), b = analyzeAudio(wavOf({ L: first.L.subarray(0, cut), R: first.R.subarray(0, cut) })).balance, m = finishLike(q.profile, { low: b.sub + b.low, mid: b.lowMid, high: b.high + b.air }); if (Object.keys(m).length) made.desk = { ...(made.desk || {}), master: { ...m, ...(made.desk?.master || {}) } }; }
  return { made, style, led };
}
/** A persona is a voice kept the same from song to song: its voice, its flow and how it sits come before the song is written. */
const who = (q) => (q.persona ? { ...withPersona(q, q.persona).req, persona_name: String(q.persona.name || "") } : q);
/** A song on its desk (or with a voice set over the band by a persona): made ready by the studio, as its own songs are. */
function onDesk(S, q, made) { const text = q.lyrics || q.vocals ? String(q.lyrics || "").trim() || songWords(S, { mood: q.mood, seed: q.seed }).text : undefined; return { done: S.calls.finish({ song: made, desk: made.desk, lyrics: text, voice: q.voice, flow: q.flow, seed: q.seed ?? 0, above: q.above }), text }; }
const told = (made, led, q) => ({ ...(made.metre ? { metre: made.metre } : {}), ...(made.sounds ? { instruments: made.sounds } : {}), ...(made.band ? { band: made.band, recorded: recordedIn(made) } : {}), ...(made.own ? { own: ownIn(made) } : {}), ...(led ? { led: led.took } : {}), ...(q.persona_name ? { persona: q.persona_name } : {}), ...(made.desk ? { desk: true } : {}) });
/** Writes exactly the asked length as 32-bit samples (left, right, left …) at 44.1 kHz and returns the loudest point. */
function writeSamples(sound, seconds, file) {
  const n = Math.floor(seconds * RATE + 1e-6), pcm = new Float32Array(n * 2), edge = Math.min(Math.round(RATE * 1.5), Math.floor(n * 0.2)), start = Math.min(Math.round(RATE * 0.005), Math.floor(n * 0.05)); let peak = 1e-9;
  for (let i = 0; i < n; i++) { const g = Math.min(1, start ? i / start : 1, edge ? (n - 1 - i) / edge : 1); pcm[2 * i] = (sound.L[i] || 0) * g; pcm[2 * i + 1] = (sound.R[i] || 0) * g; peak = Math.max(peak, Math.abs(pcm[2 * i]), Math.abs(pcm[2 * i + 1])); }
  fs.writeFileSync(file, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  return { samples: n, peak };
}
/** A whole song of exactly the length asked for. */
export function song(S, q = {}) {
  q = who(q); const { made, style, led } = composed(S, q);
  if (made.desk || q.above !== undefined) { const { done, text } = onDesk(S, q, made), { samples, peak } = writeSamples(done.stereo, q.seconds, q.out); if (peak < 1e-4) throw new Error("The song came out silent.");
    return { style, bpm: made.bpm, key: made.keyName, chords: made.chords.map((c) => c.name), form: made.sections.map((x) => ({ section: x.name, bars: x.bars })), samples, sampleRate: RATE, peak, ...told(made, led, q), ...(text ? { voice: done.info.voice, lines: done.lines.filter((l) => l.start < q.seconds), lrc: done.lrc, lyrics: text } : {}) }; }
  const sung = voiced(S, q, made), out = sung ? sung.stereo : playSong(made), { samples, peak } = writeSamples(out, q.seconds, q.out);
  if (peak < 1e-4) throw new Error("The song came out silent.");
  return { style, bpm: made.bpm, key: made.keyName, chords: made.chords.map((c) => c.name), form: made.sections.map((x) => ({ section: x.name, bars: x.bars })), samples, sampleRate: RATE, peak, gain: out.gain, ...told(made, led, q), ...(sung ? { voice: sung.voice, lines: sung.lines.filter((l) => l.start < q.seconds), lrc: sung.lrc, lyrics: sung.text } : {}) };
}
/** The song with a voice on it, when words were sent or asked for: rapped or sung, the model's own words when none were given. */
function voiced(S, q, made) {
  if (!q.lyrics && !q.vocals) return null;
  const text = String(q.lyrics || "").trim() || songWords(S, { mood: q.mood, seed: q.seed }).text, r = songWithVoice(made, text, { voice: q.voice, flow: q.flow, seed: q.seed ?? 0 });
  return { ...r, text };
}
const STEMS = { drums: ["drums"], bass: ["bass"], melody: ["keys", "lead"] };
/** The parts of a song made earlier (the same request again), each played alone at its level in the mix. */
export function stems(S, q = {}) {
  q = who(q); const { made } = composed(S, q), out = {};
  // Every stem by itself (`fine`, into the folder `dir`, one file for each that sounds), or the parts of old as the desk has them.
  if (q.fine || made.desk || q.above !== undefined) { const { done } = onDesk(S, q, made), parts = done.stems({ fine: Boolean(q.fine), raw: true }), sum = (names) => { const have = names.filter((k) => parts[k]); if (!have.length) return null; const n = parts[have[0]].L.length, o = { L: new Float32Array(n), R: new Float32Array(n) }; for (const k of have) for (let i = 0; i < n; i++) { o.L[i] += parts[k].L[i]; o.R[i] += parts[k].R[i]; } return o; };
    if (q.fine && q.dir) for (const [name, b] of Object.entries(parts)) out[name] = writeSamples(b, q.seconds, path.join(q.dir, name)).peak;
    else for (const [name, file] of Object.entries(q.files || {})) { const b = name === "melody" ? sum(["keys", "lead"]) : parts[name]; if (b) out[name] = writeSamples(b, q.seconds, file).peak; }
    return { stems: out, sampleRate: RATE }; }
  for (const [name, file] of Object.entries(q.files || {})) if (STEMS[name]) out[name] = writeSamples(playSong(made, { only: STEMS[name], gain: q.gain }), q.seconds, file).peak;
  if (q.files?.vocals) { const sung = voiced(S, q, made); if (sung) out.vocals = writeSamples(sung.vocals, q.seconds, q.files.vocals).peak; }
  return { stems: out, sampleRate: RATE };
}

/** What can be named in a song request. */
export function songLists() { return { styles: ALL_STYLES, taught: STYLES, metres: Object.keys(METRES), instruments: INSTRUMENTS, stems: DESK_STEMS, parts: ["drums", "bass", "keys", "lead"], band: ["recorded", "synth"], recorded: bandCredits(), own: OWN_NAMES }; }
// ── A recording of yours ──────────────────────────────────────────────────────
const heardAs = (q) => ({ audio_file: q.audio_file, recording_bpm: q.recording_bpm, recording_key: q.recording_key, first_bar: q.first_bar });
/** The style a request names, or none (the tempo of the recording then picks one). A genre it has not is refused. */
const styleNamed = (q) => { if (q.genre) { const s = styleOf(q.genre, ""); if (!s) throw new Error(`The model has not learned the genre "${q.genre}".`); return s; } return wordStyle(`${q.mood || ""} ${q.prompt || ""}`.toLowerCase()); };
const saved = (file, wav) => { fs.writeFileSync(file, Buffer.from(wav)); return file; };
/** The chords of a recording: tempo, where the bars begin, key, the chord of every bar. */
export function chords(S, q = {}) { return S.calls.chords(heardAs(q)); }
/** A cover: its chords, form, key and tempo in another style, as a WAV at `out`. */
export function cover(S, q = {}) { q = who(q); const text = q.lyrics || q.vocals ? String(q.lyrics || "").trim() || songWords(S, { mood: q.mood, seed: q.seed }).text : undefined, r = S.calls.cover({ ...heardAs(q), style: styleNamed(q), mood: q.mood ? moodOf(q.mood, q.prompt) : undefined, bpm: q.bpm, metre: q.metre || metreOfWords(`${q.mood || ""} ${q.prompt || ""}`) || undefined, instruments: q.instruments, desk: q.desk, lyrics: text, voice: q.voice, flow: q.flow, seed: q.seed ?? 0 }); saved(q.out, r.wav);
  return { ...r.info, form: r.song.sections.map((x) => ({ section: x.name, bars: x.bars })), timeline: r.timeline, ...(text ? { lines: r.lines, lrc: r.lrc, lyrics: text } : {}) }; }
/** A band under a recording, as a WAV at `out`; the band alone at `band_out` when that is given. */
export function band(S, q = {}) { const r = S.calls.band({ ...heardAs(q), style: styleNamed(q), mood: q.mood ? moodOf(q.mood, q.prompt) : undefined, parts: q.parts, instruments: q.instruments, below: q.below, loud: q.loud, seed: q.seed ?? 0 }); saved(q.out, r.wav); if (q.band_out) saved(q.band_out, r.stems().band); return r.info; }
/** The model plays on after a recording, as a WAV at `out`. */
export function playOn(S, q = {}) { const r = S.calls.playOn({ ...heardAs(q), style: styleNamed(q), mood: q.mood ? moodOf(q.mood, q.prompt) : undefined, seconds: q.seconds, instruments: q.instruments, seed: q.seed ?? 0 }); saved(q.out, r.wav); return r.info; }
/** A recording taken apart roughly: four WAV files in the folder `dir`. */
export function apart(S, q = {}) { const r = S.calls.apart({ audio_file: q.audio_file }); fs.mkdirSync(q.dir, { recursive: true }); return { seconds: r.seconds, files: r.files.map((f) => saved(path.join(q.dir, f.name + ".wav"), f.data)) }; }
/** Your sound: the profile of recordings (and of the traits kept from earlier ones). */
export function profile(S, q = {}) { return S.calls.profile({ files: q.files, traits: q.traits }); }

/** A new version must be able to do its whole job before anybody gets it. */
export async function exam(S, { ffmpeg, texts = 18 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-exam-")), result = { texts: 0, tried: 0 };
  try {
    const ideas = ["Midnight Sleeve", "my new single Night Drive", "beat pack for rappers", "Announce my album \"Low Tide\""], tones = ["hype", "calm", "funny", "professional", ""], goals = ["awareness", "sales", "engagement"];
    for (let i = 0; i < texts; i++) { result.tried++; try { const s = script(S, { idea: ideas[i % 4], tone: tones[i % 5], goal: goals[i % 3], seed: i }); if (s.hook && s.body) result.texts++; } catch (e) { result.last = e.message; } }
    result.words = songWords(S, { mood: "dark", seed: 1 }).text.split("\n").length;
    const p = await picture(S, { idea: "rainy city at night", width: 160, height: 160, seed: 1, out: path.join(dir, "p") }); result.picture = p.scene;
    const m = song(S, { genre: "trap", seconds: 6, bpm: 140, key: "C minor", seed: 1, out: path.join(dir, "m") }); result.song = m.style;
    if (ffmpeg !== false) { const v = await shot(S, { idea: "ocean at dusk", seconds: 0.5, width: 96, height: 64, fps: 8, seed: 1, out: path.join(dir, "v.mp4"), ffmpeg }); result.shot = v.scene; }
    return { ...result, passed: result.texts >= result.tried * 0.95 && result.words > 6 && SCENES.includes(p.scene) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Opens a version of the model. Customers' texts never teach it, so nothing of theirs can surface elsewhere. */
export function load(file) { const S = open({ model: file, learned: false }); return S; }
