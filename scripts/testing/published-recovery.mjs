#!/usr/bin/env node
/**
 * Starts the built app the way it is published, then breaks one part after
 * another and checks that it heals by itself while visitors keep getting answers.
 *
 *   npm run build && node scripts/testing/published-recovery.mjs
 *
 * This is the only check that runs dist/cluster.mjs with its workers, MaxCore and
 * every background job. It uses a throwaway database and folder, free ports and an
 * environment without a single key, so nothing can reach a real account.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { cleanEnv } from "../launch/lib.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "published-recovery-"));
const env = cleanEnv(process.env, { HOME: path.join(temp, "home"), LANG: "C", TZ: "UTC" });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (text) => console.log(text);
const logFile = path.join(temp, "app.log");
const only = process.argv.find((arg) => arg.startsWith("--only="))?.slice(7).split(",");
const withMaxcore = !process.argv.includes("--without-maxcore");

const freePorts = async (count) => {
  const servers = await Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {
    const server = net.createServer().once("error", reject).listen(0, "127.0.0.1", () => resolve(server));
  })));
  const ports = servers.map((server) => server.address().port);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
};
const run = (command, args, options = {}) => {
  const done = spawnSync(command, args, { cwd: root, env, encoding: "utf8", maxBuffer: 2 ** 27, ...options });
  if (done.status !== 0) throw new Error(`${command} ${args[0]} failed:\n${`${done.stdout ?? ""}${done.stderr ?? ""}`.slice(-3000)}`);
  return done.stdout;
};

/** Every process below the app: { pid, parent, command, folder, state }. */
function family(ancestor) {
  const all = fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((pid) => {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const [state, parent] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const command = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
      const folder = fs.readlinkSync(`/proc/${pid}/cwd`);
      return state === "Z" ? [] : [{ pid: Number(pid), parent: Number(parent), command, folder, state }];
    } catch { return []; }
  });
  const found = [];
  for (let level = [ancestor]; level.length;) {
    const next = all.filter((item) => level.includes(item.parent));
    found.push(...next);
    level = next.map((item) => item.pid);
  }
  return found;
}

/** A signed-in customer, as a browser behaves behind the platform's secure address. */
function browser(origin) {
  const jar = new Map();
  return async (method, address, body) => {
    const reply = await fetch(origin + address, {
      method,
      signal: AbortSignal.timeout(120_000),
      headers: {
        "content-type": "application/json", "x-forwarded-proto": "https", "x-forwarded-for": "198.51.100.7",
        cookie: [...jar].map((pair) => pair.join("=")).join("; "),
        ...(method === "GET" ? {} : { "x-csrf-token": jar.get("csrf-token") ?? "" }),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    for (const line of reply.headers.getSetCookie()) {
      const [name, ...value] = line.split(";")[0].split("=");
      jar.set(name, value.join("="));
    }
    const text = await reply.text();
    try { return { status: reply.status, json: JSON.parse(text) }; } catch { return { status: reply.status, json: null, text }; }
  };
}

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

let app, database, watching = true;
const visits = [];
const pgdata = path.join(temp, "pg");
let pgPort;
const startDatabase = () => run("pg_ctl", ["-D", pgdata, "-l", path.join(temp, "postgres.log"), "-w", "-o",
  `-h 127.0.0.1 -p ${pgPort} -c unix_socket_directories= -c shared_buffers=64MB -c max_connections=100`, "start"], { stdio: "ignore" });

async function main() {
  for (const file of ["dist/cluster.mjs", "dist/index.mjs", "dist/public/index.html"]) {
    if (!fs.existsSync(path.join(root, file))) throw new Error(`${file} is missing. Run npm run build first.`);
  }
  fs.mkdirSync(env.HOME);
  const ports = await freePorts(9);
  const appPort = ports[0];
  pgPort = ports[8];

  say("… preparing a throwaway database");
  const schemaFolder = path.join(temp, "schema");
  fs.mkdirSync(schemaFolder);
  fs.symlinkSync(path.join(root, "node_modules"), path.join(temp, "node_modules"), "dir");
  fs.writeFileSync(path.join(schemaFolder, "schema.ts"),
    fs.readFileSync(path.join(root, "shared/schema.ts"), "utf8").replace('export * from "./readiness-schema";', ""));
  const drizzle = path.join(temp, "drizzle.json");
  fs.writeFileSync(drizzle, JSON.stringify({ dialect: "postgresql", schema: path.join(schemaFolder, "schema.ts"), out: path.join(temp, "generated") }));
  run(process.execPath, ["node_modules/drizzle-kit/bin.cjs", "generate", `--config=${drizzle}`]);
  run("initdb", ["-D", pgdata, "-U", "acceptance", "--auth=trust", "--no-locale", "--encoding=UTF8"]);
  startDatabase();
  database = true;
  const url = `postgresql://acceptance@127.0.0.1:${pgPort}/postgres`;
  const client = new pg.Client(url);
  await client.connect();
  const generated = path.join(temp, "generated");
  const migrations = path.join(root, "migrations");
  const files = [
    ...fs.readdirSync(generated).filter((name) => name.endsWith(".sql")).sort().map((name) => path.join(generated, name)),
    // Both are part of the generated baseline already (see page80-acceptance.mjs).
    ...fs.readdirSync(migrations).filter((name) => /^\d+.*\.sql$/.test(name) && Number(name.split("_")[0]) >= 20 &&
      !["0100_maxcore_cognitive_registry.sql", "0101_collaboration_rooms.sql"].includes(name)).sort().map((name) => path.join(migrations, name)),
  ];
  for (const file of files) await client.query(fs.readFileSync(file, "utf8"));
  await client.end();

  say("… starting the app as it is published");
  const origin = `http://127.0.0.1:${appPort}`;
  app = spawn(process.execPath, ["dist/cluster.mjs"], {
    cwd: root,
    detached: true,
    stdio: ["ignore", fs.openSync(logFile, "w"), fs.openSync(logFile, "a")],
    env: {
      ...env,
      NODE_ENV: "production", ENABLE_CLUSTER: "true", CLUSTER_WORKERS: "1",
      PORT: String(appPort), LOCAL_PDIM_PORT: String(ports[1]), MAXCORE_LOCAL_PORT: String(ports[2]),
      MODEL_API_PORT: String(ports[3]), MODEL_API_HEALTH_PORT: String(ports[4]), BOOSTERSTATE_SIDECAR_PORT: String(ports[5]),
      DNS_API_PORT: String(ports[6]), DNS_AUTHORITY_PORT: String(ports[7]), DNS_NODE_LOCAL: "0",
      DATABASE_URL: url, READINESS_ISOLATED_PG: "1", READINESS_EGRESS_GUARD: "1", DB_POOL_SIZE: "10",
      SESSION_SECRET: randomBytes(48).toString("hex"), TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
      ADMIN_KEY: randomBytes(24).toString("hex"), AI_SERVER_KEY: randomBytes(24).toString("hex"),
      MAXCORE_LOCAL: withMaxcore ? "1" : "0", MAXCORE_SERVING_RELEASE: "live-awareness", PDIM_FORCE_REMOTE: "0",
      PDIM_PERSISTENCE: "disk", LOCAL_PDIM_STORE_FILE: path.join(temp, "pdim.json"), MAXCORE_PRIVATE_STATE_DIR: path.join(temp, "maxcore"),
      PDIM_RECOVERY_JOB_STORE_PATH: path.join(temp, "recovery-jobs.json"),
      ENABLE_BACKUPS: "false", ACME_ENABLED: "false", STRIPE_ALLOW_CATALOG_PROVISIONING: "0",
      MAXBOOSTER_PUBLIC_LAUNCH_ENABLED: "true", MAXBOOSTER_ADMIN_ONLY_MODE: "false", APP_URL: origin, PUBLIC_APP_URL: origin,
    },
  });
  let exit = null;
  app.once("exit", (code, signal) => { exit = { code, signal }; });

  const ask = async (address, ms = 5_000) => {
    const reply = await fetch(`${origin}${address}`, { signal: AbortSignal.timeout(ms) });
    const text = await reply.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* a page */ }
    return { status: reply.status, text, json };
  };
  const until = async (what, seconds, test) => {
    const started = Date.now();
    for (let last; Date.now() - started < seconds * 1000; await pause(500)) {
      if (exit) throw new Error(`the app ended (${exit.code ?? exit.signal}) while waiting until ${what}`);
      try { if (await test()) return Math.round((Date.now() - started) / 1000); } catch (error) { last = error; void last; }
    }
    throw new Error(`gave up after ${seconds} s waiting until ${what}`);
  };
  const working = async () => typeof (await ask("/api/csrf-token")).json?.csrfToken === "string";
  // Reads the database through the pool that every feature uses.
  const databaseWorks = async () => (await ask("/api/ready", 10_000)).json?.subsystems?.find(({ name }) => name === "database")?.status === "ok";
  // The app may still remember an answer from before the break, so ask the model server too.
  const maxcoreWorks = async () =>
    (await fetch(`http://127.0.0.1:${ports[3]}/ready`, { signal: AbortSignal.timeout(10_000) })).status === 200 &&
    (await ask("/api/ready", 10_000)).json?.subsystems?.find(({ name }) => name === "maxcore")?.status === "ok";
  // MaxCore's front layer is an index.mjs as well; it runs in its own folder.
  const isFront = ({ folder }) => folder.endsWith("/api-server");
  const children = () => family(app.pid).filter(({ parent, command }) => parent === app.pid && /index\.mjs/.test(command));
  const workers = () => children().filter((item) => !isFront(item)).map(({ pid }) => pid);
  const worker = () => workers()[0];
  const front = () => children().find(isFront)?.pid;
  const python = () => family(app.pid).find(({ command }) => /python\S* .*server\.py/.test(command))?.pid;

  const ready = await until("every page works", 240, working);
  say(`✓ ready after ${ready} s, worker ${worker()}`);
  if (withMaxcore) say(`✓ MaxCore works after another ${await until("MaxCore works", 600, maxcoreWorks)} s`);
  if (workers().length !== 1) throw new Error(`expected exactly one worker, found ${workers().length}`);

  const customer = browser(origin);
  if (withMaxcore) {
    const sql = async (text, values) => {
      const connection = new pg.Client(url);
      await connection.connect();
      try { return await connection.query(text, values); } finally { await connection.end(); }
    };
    await sql("INSERT INTO system_settings (key, value, description) VALUES ('platform.userRegistrationEnabled', 'true'::jsonb, 'Recovery test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
    const person = { email: `artist_${Date.now()}@maxbooster-test.invalid`, password: `Aa1!${randomBytes(12).toString("hex")}`,
      username: `artist_${Date.now()}`, firstName: "Test", lastName: "Artist", birthdate: "1990-01-01" };
    await until("a customer can sign up", 90, async () => {
      await customer("GET", "/api/csrf-token");
      return (await customer("POST", "/api/auth/register", person)).status === 200;
    });
    await sql("UPDATE users SET subscription_tier='pro', subscription_status='active', onboarding_completed=true WHERE email=$1", [person.email]);
    const signedIn = await customer("POST", "/api/auth/login", { email: person.email, password: person.password });
    if (signedIn.status !== 200) throw new Error(`the customer could not sign in (${signedIn.status})`);
  }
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
      if (status !== 200 || !text || (before && before !== text)) refused.push(`A saved recording is no longer the same: ${status}, ${text?.length ?? 0} characters`);
      else keptFiles.set(address, text);
    }
    if (refused.length) throw new Error(`features that did not answer ${when}:\n  ${refused.join("\n  ")}`);
    say(`✓ all ${FEATURES.length} features that once refused give a real answer ${when}; ${keptFiles.size} saved recording(s) intact`);
  };
  await useFeatures("without a trained model or trend report");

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
  const replaced = (old, seconds) => until("a new worker serves every page", seconds, async () => worker() && worker() !== old && await working());

  await trial("crash", "The app's worker crashes", 6, async () => { const old = worker(); process.kill(old, "SIGKILL"); return replaced(old, 240); });
  await trial("freeze", "The app's worker freezes", 110, async () => { const old = worker(); process.kill(old, "SIGSTOP"); return replaced(old, 360); });
  await trial("database", "The database restarts", 6, async () => {
    const old = worker();
    run("pg_ctl", ["-D", pgdata, "-m", "immediate", "-w", "stop"]);
    await pause(3_000);
    startDatabase();
    const seconds = await until("the database works again", 60, databaseWorks);
    if (worker() !== old) throw new Error("the worker did not survive a database restart");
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
    const old = worker();
    await pause(120_000);
    if (worker() !== old) throw new Error("the worker was replaced although nothing was broken");
    if (!(await working())) throw new Error("the app stopped working by itself");
    return 0;
  });

  watching = false;
  await visitor;
  const before = family(app.pid).filter(({ command }) => !/boosterstate/.test(command)); // detached on purpose
  const closing = Date.now();
  process.kill(app.pid, "SIGTERM");
  while (!exit && Date.now() - closing < 30_000) await pause(200);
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
const stopAll = () => {
  watching = false;
  if (app?.pid) {
    const members = family(app.pid);
    for (const { pid } of [{ pid: app.pid }, ...members]) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  }
  spawnSync("pkill", ["-9", "-f", path.join(root, "bin/boosterstate")]);
  if (database) spawnSync("pg_ctl", ["-D", pgdata, "-m", "immediate", "stop"], { stdio: "ignore", env });
  const report = path.join(root, "reports/published-recovery.log");
  if (failed && fs.existsSync(logFile)) { fs.mkdirSync(path.dirname(report), { recursive: true }); fs.copyFileSync(logFile, report); }
  fs.rmSync(temp, { recursive: true, force: true });
};
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { stopAll(); process.exit(130); });
try {
  await main();
} catch (error) {
  failed = true;
  if (fs.existsSync(logFile)) {
    const lines = fs.readFileSync(logFile, "utf8").split("\n").filter((line) => /error|fatal|warn|\[Cluster\]|exit/i.test(line));
    console.error(lines.slice(-25).map((line) => line.slice(0, 240)).join("\n"));
  }
  console.error(`✗ ${error.message}`);
} finally {
  stopAll();
}
process.exit(failed ? 1 : 0);
