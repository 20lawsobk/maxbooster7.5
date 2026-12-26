// Runs the real evolution engine, registry, canary and industry classifier
// through whole cycles. Only the network, storage, database and logger are fakes.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after, beforeEach } from "node:test";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = await mkdtemp(path.join(tmpdir(), "autonomous-updates-"));
const world = (globalThis.__evolutionWorld = { files: new Map(), audits: [], failUploads: false });

const stubs = {
  logger: "const f=()=>{};export const logger={info:f,warn:f,error:f,debug:f};",
  storage: "const w=globalThis.__evolutionWorld;export const storage={createOptimizationTask:async t=>{w.audits.push(t);return{id:1}}};",
  "custom-ai-engine": "export const customAI={recordPerformance(){}};",
  storageService: `const w=globalThis.__evolutionWorld;export const storageService={
    async downloadFile(k){if(!w.files.has(k))throw Object.assign(new Error("File not found: "+k),{code:"ENOENT"});return w.files.get(k)},
    async uploadFile(d,k){if(w.failUploads)throw new Error("storage down");w.files.set(k,Buffer.from(d))}};`,
  "fast-xml-parser": "export class XMLParser{parse(x){return JSON.parse(x)}}",
};
const outfile = path.join(dir, "bundle.mjs");
await build({
  absWorkingDir: root,
  stdin: {
    resolveDir: root,
    loader: "ts",
    contents: `
      export { autonomousUpdates } from "./server/autonomous-updates.ts";
      export { selfEvolution, SelfEvolutionEngine } from "./server/self-evolution-engine.ts";
      export { evolutionRegistry } from "./server/services/evolutionRegistry.ts";
      export { evolutionConsumers } from "./server/services/evolutionConsumers.ts";
      export { industryMonitor } from "./server/services/industryMonitorService.ts";
      export { dspPolicyChecker } from "./server/services/dspPolicyChecker.ts";
      export { extractLoudness, extractPostingHours } from "./server/services/evolutionEvidence.ts";
      export { killSwitch } from "./server/safety/killSwitch.ts";`,
  },
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  external: ["sharp"],
  logLevel: "silent",
  plugins: [{
    name: "stubs",
    setup(ctx) {
      ctx.onResolve({ filter: /.*/ }, (args) => {
        const spec = args.path.replace(/\.js$/, "");
        const key = Object.keys(stubs).find((k) => spec === k || spec.endsWith(`/${k}`));
        return key ? { path: key, namespace: "stub" } : undefined;
      });
      ctx.onLoad({ filter: /.*/, namespace: "stub" }, ({ path: key }) => ({ contents: stubs[key], loader: "js" }));
    },
  }],
});

let healthStatus = 200;
const server = http.createServer((_req, res) => { res.statusCode = healthStatus; res.end(); });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
process.env.PORT = String(server.address().port);
delete process.env.REPLIT_DEPLOYMENT;
process.env.NODE_ENV = "test";

const app = await import(pathToFileURL(outfile).href);
const { selfEvolution: engine, SelfEvolutionEngine, evolutionRegistry: registry, evolutionConsumers, industryMonitor, killSwitch } = app;
app.dspPolicyChecker.useLoudnessTargets((p, fallback) => evolutionConsumers.loudnessTarget(registry, p, fallback));

const realFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = realFetch;
  server.close();
  await rm(dir, { recursive: true, force: true });
});

let feeds;
function article(title, description, link, n = title) {
  return { title, description, link, guid: n, pubDate: "2026-12-26T00:00:00Z" };
}
beforeEach(() => {
  delete process.env.MAXCORE_ADMIN_KEY; delete process.env.ADMIN_KEY; delete process.env.AI_SERVER_KEY;
  delete process.env.PDIM_LOCAL_CHANNEL_TOKEN; delete process.env.EXA_API_KEY; delete process.env.ENABLE_SELF_EVOLUTION;
  process.env.NODE_ENV = "test";
  healthStatus = 200;
  world.files.clear(); world.audits.length = 0; world.failUploads = false;
  registry.enhancements = []; registry.lastLoadedAt = Date.now();
  resetEngine(engine);
  industryMonitor.clearCache(); industryMonitor.seenIds.clear();
  feeds = {};
  globalThis.fetch = async (url) => {
    const entry = Object.entries(feeds).find(([host]) => String(url).includes(host));
    if (feeds.down) throw new Error("network down");
    return new Response(JSON.stringify({ rss: { channel: { item: entry?.[1] ?? [] } } }));
  };
});
function resetEngine(e) {
  Object.assign(e, { upgradeQueue: [], industryChanges: [], seenChangeIds: new Set(), pendingChanges: [], backlog: [],
    loudnessEvidence: {}, lastCycleAt: null, lastCycleError: null, lastSourceError: null, stateSavedAt: 0, ownerRunning: false, paused: false });
}

const TIKTOK = article("TikTok algorithm change shifts reach for music", "Creators gain engagement by posting Reels and carousels at 7pm; the best time to post moved.", "https://musically.com/a");
const SPOTIFY = article("Spotify updates loudness normalization", "Spotify is changing its target from -14 LUFS to -16 LUFS.", "https://newsroom.spotify.com/b");
const nextHour = () => { industryMonitor.clearCache(); };

test("a full cycle finishes: unassessed competitor features no longer crash it", async () => {
  await engine.forceEvolutionCycle();
  const { lastCycleError, competitiveLeadership, upgradesGenerated } = engine.getStatus();
  assert.equal(lastCycleError, null);
  assert.ok(competitiveLeadership.unassessed > 0);
  assert.equal(competitiveLeadership.missing, 0, "never assessed is not the same as missing");
  assert.equal(upgradesGenerated, 0, "the static comparison table is not a detected change");
});

test("a real article upgrades the live posting behaviour with what it says", async () => {
  feeds["musically.com"] = [TIKTOK];
  await engine.forceEvolutionCycle();
  assert.deepEqual(registry.getOptimalHoursOverride("tiktok"), [19]);
  assert.deepEqual(registry.getPostingOptimization("tiktok").contentFormatPriority, ["reel", "carousel"]);
  assert.equal(engine.getStatus().upgradesApplied, 1);
  assert.equal(engine.getStatus().modules.social.applied, 1);
});

test("a platform's own loudness change reaches release checks", async () => {
  assert.equal(app.dspPolicyChecker.getPolicy("spotify").audio.loudnessTargetLUFS, -14);
  feeds["newsroom.spotify.com"] = [SPOTIFY];
  await engine.forceEvolutionCycle();
  assert.equal(app.dspPolicyChecker.getPolicy("spotify").audio.loudnessTargetLUFS, -16);
  assert.equal(app.dspPolicyChecker.getAllPolicies().find((p) => p.id === "spotify").audio.loudnessTargetLUFS, -16);
  assert.equal(app.dspPolicyChecker.getPolicy("tidal").audio.loudnessTargetLUFS, -14, "other platforms are untouched");
  await engine.triggerRollback();
  assert.equal(app.dspPolicyChecker.getPolicy("spotify").audio.loudnessTargetLUFS, -14);
});

test("third-party loudness news waits for a second publication", async () => {
  feeds["musically.com"] = [article("Tidal loudness change", "Tidal will normalize to -16 LUFS now.", "https://musically.com/t")];
  await engine.forceEvolutionCycle();
  assert.equal(registry.getLoudnessTarget("tidal"), null);
  assert.match(engine.getEngineeringBacklog()[0].reason, /second publication/);
  nextHour();
  feeds = { "musicradar.com": [article("Tidal update", "Tidal is moving its loudness target to -16 LUFS.", "https://www.musicradar.com/t")] };
  await engine.forceEvolutionCycle();
  assert.equal(registry.getLoudnessTarget("tidal"), -16);
  assert.equal(engine.getStatus().engineeringBacklog, 0, "the earlier report is settled");
});

test("work the engine cannot do goes to the backlog and is never called applied", async () => {
  feeds["musically.com"] = [article("Spotify API deprecates audio features", "Developers must migrate.", "https://musically.com/api")];
  await engine.forceEvolutionCycle();
  const status = engine.getStatus();
  assert.equal(status.upgradesApplied, 0);
  assert.equal(status.engineeringBacklog, 1);
  assert.equal(engine.getEngineeringBacklog()[0].sourceUrl, "https://musically.com/api");
});

test("changes past the per-cycle limit carry over instead of being lost", async () => {
  feeds["musically.com"] = Array.from({ length: 7 }, (_, i) => article(`Instagram algorithm reach update ${i}`, "Engagement for music creators.", `https://musically.com/${i}`));
  await engine.forceEvolutionCycle();
  assert.equal(engine.getStatus().upgradesApplied, 5);
  assert.equal(engine.getStatus().pendingChanges, 2);
  await engine.forceEvolutionCycle();
  assert.equal(engine.getStatus().upgradesApplied, 7);
  assert.equal(engine.getStatus().pendingChanges, 0);
});

test("a failed health probe rolls the upgrade back", async () => {
  healthStatus = 503;
  feeds["newsroom.spotify.com"] = [SPOTIFY];
  await engine.forceEvolutionCycle();
  assert.equal(registry.getLoudnessTarget("spotify"), null);
  assert.equal(engine.getStatus().upgradesApplied, 0);
});

test("unreachable sources are reported, not counted as a healthy cycle", async () => {
  feeds.down = true;
  await engine.forceEvolutionCycle();
  assert.match(engine.getStatus().lastCycleError, /Industry sources unavailable/);
});

test("the kill switch blocks cycles and stops applies", async () => {
  killSwitch.killSystem("autonomous-updates", "test", "test");
  try {
    if (killSwitch.isOperationAllowed("autonomous-updates")) killSwitch.state.systemStates.set("autonomous-updates", true);
    await assert.rejects(engine.forceEvolutionCycle(), /kill switch/);
  } finally {
    killSwitch.state.systemStates.set("autonomous-updates", false);
  }
});

test("storage failure keeps the change for the next cycle", async () => {
  feeds["newsroom.spotify.com"] = [SPOTIFY];
  world.failUploads = true;
  await engine.forceEvolutionCycle();
  assert.equal(registry.getLoudnessTarget("spotify"), null);
  assert.equal(engine.getStatus().pendingChanges, 1);
  world.failUploads = false;
  await engine.forceEvolutionCycle();
  assert.equal(registry.getLoudnessTarget("spotify"), -16);
});

test("another worker sees the result, skips the covered hour, and honours a pause", async () => {
  feeds["newsroom.spotify.com"] = [SPOTIFY];
  engine.isRunning = true;
  assert.equal(await engine.runScheduledCycle(), true);
  engine.isRunning = false;
  const other = new SelfEvolutionEngine();
  await other.syncSharedState();
  assert.equal(other.getStatus().isRunning, true);
  assert.equal(other.getStatus().upgradesApplied, 1);
  assert.ok(other.getUpgradeHistory()[0].createdAt instanceof Date);
  other.isRunning = true;
  assert.equal(await other.runScheduledCycle(), false, "this hour is already covered");
  await engine.setPaused(true, "admin");
  other.lastCycleAt = new Date(0);
  assert.equal(await other.runScheduledCycle(), false);
  assert.equal(other.getStatus().paused, true);
  assert.equal(other.getStatus().isRunning, false);
});

test("boot starts the engine, audits the cycle, and respects the production gate", async () => {
  process.env.NODE_ENV = "production";
  const blocked = await app.autonomousUpdates.start();
  assert.equal(blocked.state, "disabled");
  assert.match(blocked.reason, /ENABLE_SELF_EVOLUTION/);
  process.env.ENABLE_SELF_EVOLUTION = "true";
  const done = new Promise((resolve) => engine.once("cycleCompleted", resolve));
  assert.equal((await app.autonomousUpdates.start()).state, "running");
  await done;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(world.audits.find((a) => a.taskType === "autonomous_update_cycle").status, "completed");
  await app.autonomousUpdates.stop();
  assert.equal(app.autonomousUpdates.getStatus().state, "stopped");
});

test("ambiguous loudness text is never turned into a target", () => {
  const read = (title, description) => app.extractLoudness({ title, description });
  assert.equal(read("Spotify and Tidal update loudness", "New target -16 LUFS"), null);
  assert.equal(read("Spotify loudness explained", "Target -14 LUFS, loud masters -9 LUFS, new tips"), null);
  assert.equal(read("Spotify loudness explained", "It plays at -14 LUFS"), null);
  assert.equal(read("Spotify new loudness", "Now -40 LUFS"), null);
  assert.deepEqual(app.extractPostingHours("Doors open at 7pm"), []);
});

test("ordinary words are not mistaken for APIs, formats or exploits", () => {
  const classify = (text) => industryMonitor.classifyArticle(text, "");
  assert.notEqual(classify("Spotify raises capital rapidly").category, "api_change");
  assert.equal(classify("Tour program summary and lineup"), null);
  assert.notEqual(classify("Label accused of exploiting artists")?.source, "security");
  assert.equal(classify("Spotify API endpoint retired").category, "api_change");
});

test("Atom feeds are read, and an unknown format is not silently empty", () => {
  const items = industryMonitor.feedItems({ feed: { entry: { title: { "#text": "T" }, link: [{ "@_rel": "self", "@_href": "s" }, { "@_rel": "alternate", "@_href": "a" }], updated: "2026-12-26" } } });
  assert.deepEqual([items[0].title, items[0].link], ["T", "a"]);
  assert.equal(industryMonitor.feedItems({ html: {} }), null);
});
