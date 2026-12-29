#!/usr/bin/env node
/**
 * Starts the built app the way it is published, then breaks one part after
 * another and checks that it heals by itself while visitors keep getting answers.
 *
 *   npm run build && node scripts/testing/published-recovery.mjs [--workers=2]
 *
 * See scripts/lib/published-app.mjs for what is started.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { family, pause, startPublishedApp } from "../lib/published-app.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const say = (text) => console.log(text);
const only = process.argv.find((arg) => arg.startsWith("--only="))?.slice(7).split(",");
const withMaxcore = !process.argv.includes("--without-maxcore");
/** Copies of the app side by side. Two is what the smallest machine runs. */
const appWorkers = Number(process.argv.find((arg) => arg.startsWith("--workers="))?.slice(10)) || 2;

const caption = "New single out Friday. Which line hits you hardest? Tell me below!";
const content = { caption, hashtags: ["#newmusic"], platform: "instagram", contentType: "video", hasAudio: true };
const rising = [900, 1000, 1150, 1300, 1500, 1700, 1900, 2100];
const number = (value) => typeof value === "number" && Number.isFinite(value);
/** Features that once refused to answer: [name, method, address, body, is this a real answer?]. */
const FEATURES = [
  ["Career Coach", "GET", "/api/career-coach/recommendations", null, ({ data }) => data?.recommendations?.length > 0],
  ["Songwriting ideas for an unusual mood", "POST", "/api/songwriting/ai-assist", { prompt: "leaving the city at night", genre: "afrobeats", mood: "bittersweet nostalgia" }, ({ suggestions, notice }) => suggestions?.length > 0 && !notice],
  ["Rhymes", "GET", "/api/songwriting/rhyme/city", null, ({ rhymes }) => rhymes?.length > 0],
  ["Viral score", "POST", "/api/growth/score-viral", { content }, ({ score }) => number(score?.overall)],
  ["Viral potential", "POST", "/api/growth/predict-potential", { content }, ({ potential }) => number(potential)],
  ["Account health", "POST", "/api/growth/algorithm-health", { platform: "instagram", recentMetrics: { impressions: rising, engagement: rising.map((n) => n / 20), followers: rising, hashtagReach: rising.map((n) => n / 4) } }, ({ health }) => number(health?.overallScore)],
  ["Account health without history", "POST", "/api/growth/algorithm-health", { platform: "tiktok" }, ({ health }) => health?.overallScore === null],
  ["Reach check", "POST", "/api/growth/shadowban-check", { platform: "instagram", recentMetrics: { hashtagReach: 400, exploreReach: 300, nonFollowerReach: 500, newEngagement: 60, searchVisibility: 200 } }, ({ result }) => typeof result?.isShadowbanned === "boolean"],
  ["Mood of a text", "POST", "/api/ai/sentiment/analyze", { text: "I love this song, it makes my whole week better" }, ({ success }) => success === true],
  ["Post text", "POST", "/api/social/generate-content", { platforms: ["instagram"], topic: "my new single comes out Friday", tone: "energetic" }, (answer) => JSON.stringify(answer).length > 200],
  ["Ad safety check", "POST", "/api/safety/screen", { text: caption }, ({ allowed, severity }) => allowed === true && Boolean(severity)],
  ["Voice narration", "POST", "/api/social/synthesize-voice", { text: "My new single is out on Friday. Turn it up." }, ({ publicUrl, durationSeconds }) => Boolean(publicUrl) && durationSeconds > 0.5],
];

let published, watching = true;
const visits = [];

async function main() {
  published = await startPublishedApp({ root, name: "published-recovery", withMaxcore, appWorkers, say });
  const { app, ask, until, working, databaseWorks, maxcoreWorks, workers, serving, front, python, startDatabase, stopDatabase, exited } = published;
  const customer = withMaxcore ? await published.newCustomer("198.51.100.7") : null;
  const keptFiles = new Map(); // address → what the customer heard the first time
  const useFeatures = async (when) => {
    if (!withMaxcore) return;
    const refused = [];
    for (const [name, method, address, body, real] of FEATURES) {
      const { status, json, text } = await customer(method, address, body);
      let ok = false;
      try { ok = status === 200 && Boolean(real(json)); } catch { /* not the promised shape */ }
      if (!ok) refused.push(`${name}: ${status} ${(text ?? JSON.stringify(json)).slice(0, 300)}`);
      else if (json.publicUrl) keptFiles.set(json.publicUrl, undefined);
    }
    for (const [address, before] of keptFiles) {
      const { status, text } = await customer("GET", address);
      const part = await fetch(published.origin + address, { headers: { ...customer.headers("GET"), range: "bytes=100-199", connection: "close" } });
      const size = Number(part.headers.get("content-range")?.split("/")[1]);
      if (part.status !== 206 || !(size > 200) || (await part.arrayBuffer()).byteLength !== 100) refused.push(`Skipping ahead in a recording does not work: ${part.status}`);
      if (status !== 200 || !text || (before && before !== text)) refused.push(`A saved recording is no longer the same: ${status}, ${text?.length ?? 0} characters`);
      else keptFiles.set(address, text);
    }
    if (refused.length) throw new Error(`features that did not answer ${when}:\n  ${refused.join("\n  ")}`);
    say(`✓ all ${FEATURES.length} features that once refused give a real answer ${when}; ${keptFiles.size} saved recording(s) intact`);
  };
  await useFeatures("without a trained model or trend report");

  // What a customer does through one copy has to be there in every other, and after a restart.
  const artist = await published.newCustomer("198.51.100.8");
  const party = { name: "Test Artist", email: "artist@maxbooster-test.invalid", address: "1 Test Street" };
  const invoices = [];
  const copiesAgree = async (when) => {
    const made = await artist("POST", "/api/contracts/invoices/create", { from: party, to: party, lineItems: [{ description: `Beat ${invoices.length + 1}`, quantity: 1, unitPrice: 25 }] });
    if (made.status !== 201 || !made.json?.id) throw new Error(`no invoice ${when}: ${made.status}`);
    invoices.push(made.json.id);
    const step = await artist("POST", "/api/undo/action", { type: "update", category: "studio", module: "mixer", description: "Volume down", entityId: "track-1", entityType: "track", previousState: { volume: 1 }, newState: { volume: 0.5 } });
    if (step.status !== 200) throw new Error(`no step to undo ${when}: ${step.status} ${step.text ?? JSON.stringify(step.json)}`);
    const undone = await artist("POST", `/api/undo/undo/${step.json.actionId}`);
    if (undone.status !== 200) throw new Error(`a step could not be undone ${when}: ${undone.status}`);
    for (let visit = 0; visit < 8 * appWorkers; visit++) {
      for (const id of invoices) {
        const { status, json } = await artist("GET", `/api/contracts/invoices/${id}`);
        if (status !== 200 || json?.id !== id) throw new Error(`a copy of the app does not know invoice ${invoices.indexOf(id) + 1} ${when}: ${status}`);
      }
      const { json } = await artist("GET", "/api/undo/history");
      if (json?.actions?.find(({ id }) => id === step.json.actionId)?.isUndone !== true) throw new Error(`a copy of the app does not know what was undone ${when}`);
    }
    say(`✓ ${appWorkers === 1 ? "the app still knows" : `all ${appWorkers} copies know`} ${invoices.length} invoice(s) and the last undone step ${when}`);
  };
  await copiesAgree("from the start");

  // A visitor who never stops clicking.
  const visitor = (async () => {
    while (watching) {
      const at = Date.now();
      let ok = false;
      try { ok = (await ask("/", 10_000)).status === 200; } catch { /* counted below */ }
      visits.push({ at, ok });
      await pause(200);
    }
  })();
  /** The longest time without one good answer since `since`, in seconds. */
  const longestSilence = (since) => {
    let last = since, longest = 0;
    for (const { at, ok } of visits) if (at >= since && ok) { longest = Math.max(longest, at - last); last = at; }
    return Math.max(longest, Date.now() - last) / 1000;
  };
  const trial = async (id, title, silence, breakIt) => {
    if (only && !only.includes(id)) return;
    const since = Date.now();
    const seconds = await breakIt();
    await pause(1_500);
    const quiet = longestSilence(since);
    if (quiet > silence) throw new Error(`${title}: visitors got no answer for ${quiet.toFixed(1)} s (at most ${silence} s allowed)`);
    say(`✓ ${title}: healed after ${seconds} s, visitors waited at most ${quiet.toFixed(1)} s`);
  };
  /** Every copy answers: a new connection may end up at any of them. */
  const allWork = async () => {
    for (let visit = 0; visit < 8 * appWorkers; visit++) if (!(await working())) return false;
    return true;
  };
  const replaced = (old, seconds) => until("a new copy serves every page", seconds, async () =>
    serving().length === appWorkers && !workers().includes(old) && await allWork());
  const alone = appWorkers === 1;

  await trial("crash", "A copy of the app crashes", alone ? 6 : 2, async () => { const [old] = serving(); process.kill(old, "SIGKILL"); return replaced(old, 240); });
  await trial("freeze", "A copy of the app freezes", alone ? 110 : 45, async () => { const old = serving().at(-1); process.kill(old, "SIGSTOP"); return replaced(old, 360); });
  await copiesAgree("after both were replaced");
  await trial("database", "The database restarts", 6, async () => {
    const old = workers().join();
    stopDatabase();
    await pause(3_000);
    startDatabase();
    const seconds = await until("the database works again", 60, databaseWorks);
    if (workers().join() !== old) throw new Error("a copy of the app did not survive a database restart");
    return seconds;
  });
  if (withMaxcore) {
    await trial("model", "MaxCore's model server crashes", 6, async () => {
      const old = python();
      process.kill(old, "SIGKILL");
      return until("MaxCore works again", 420, async () => python() && python() !== old && await maxcoreWorks());
    });
    await trial("maxcore", "MaxCore crashes completely", 6, async () => {
      const old = front();
      process.kill(old, "SIGKILL");
      return until("MaxCore works again", 600, async () => front() && front() !== old && await maxcoreWorks());
    });
  }

  await useFeatures("after everything was broken once");
  await trial("calm", "Two quiet minutes with every background job on", 6, async () => {
    const old = workers().join();
    await pause(120_000);
    if (workers().join() !== old) throw new Error("the worker was replaced although nothing was broken");
    if (!(await allWork())) throw new Error("the app stopped working by itself");
    return 0;
  });

  watching = false;
  await visitor;
  const before = family(app.pid).filter(({ command }) => !/boosterstate/.test(command)); // detached on purpose
  const closing = Date.now();
  process.kill(app.pid, "SIGTERM");
  while (!exited() && Date.now() - closing < 30_000) await pause(200);
  const exit = exited();
  if (!exit) throw new Error("the app did not close within 30 s");
  if (exit.code !== 0) throw new Error(`the app closed with ${exit.code ?? exit.signal}`);
  await pause(3_000);
  const left = before.filter(({ pid, command }) => {
    try { return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim() === command; } catch { return false; }
  });
  if (left.length) throw new Error(`still running after closing: ${left.map(({ command }) => command.slice(0, 80)).join("; ")}`);
  say(`✓ closed in order after ${Math.round((Date.now() - closing - 3_000) / 1000)} s, nothing left running`);
  say(`Published mode heals itself (${visits.length} visits, ${visits.filter(({ ok }) => !ok).length} unanswered)`);
}

let failed = false;
const stopAll = () => { watching = false; published?.stop(failed); };
try {
  await main();
} catch (error) {
  failed = true;
  if (published) console.error(published.lastWords());
  console.error(`✗ ${error.message}`);
} finally {
  stopAll();
}
process.exit(failed ? 1 : 0);
