// Runs the launch autopilot against a real throwaway PostgreSQL, real Git
// repositories and a real local web server. Only the long checks are stand-ins.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, before, beforeEach } from "node:test";
import { autopilot, withoutNeonMarkers } from "../scripts/launch/autopilot.mjs";
import {
  autopilotRunning, cleanEnv, namedHosts, postgresEnv, redactor, reviewResend, reviewSettings, reviewStoreAddresses, reviewStoreDomainSettings, reviewStoreNameservers, reviewStripeWebhook, run, storeDomain,
  storeDomainSetting,
  ARTIST_EVENTS, STRIPE_EVENTS, STORE_ADDRESS_CHECK,
} from "../scripts/launch/lib.mjs";
import { unlockTypes } from "../scripts/launch/unlock-types.mjs";

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SECRET = "npg_verySecretPassword1";
let base, socket, server, origin, app;
const quiet = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }; // no personal Git settings
const sh = (command, args, options = {}) => execFileSync(command, args, { encoding: "utf8", env: quiet, stdio: ["ignore", "pipe", "pipe"], ...options });
const psql = (db, text) => sh("psql", ["-XAt", "-v", "ON_ERROR_STOP=1", "-h", socket, "-U", "postgres", "-d", db, "-c", text]).trim();

before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-"));
  socket = path.join(base, "s"); fs.mkdirSync(socket);
  sh("initdb", ["-D", `${base}/data`, "-U", "postgres", "--auth=trust", "--encoding=UTF8", "--no-locale"]);
  execFileSync("pg_ctl", ["-D", `${base}/data`, "-w", "-l", `${base}/log`, "-o", `-c listen_addresses='' -c unix_socket_directories='${socket}'`, "start"], { stdio: "ignore" });
  server = http.createServer((req, res) => {
    const reply = app.routes[req.url] ?? { status: 401, body: { error: "Authentication required" } };
    res.writeHead(reply.status ?? 200, { "content-type": reply.type ?? "application/json", ...app.headers });
    res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {}));
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server?.close();
  try { execFileSync("pg_ctl", ["-D", `${base}/data`, "-m", "immediate", "stop"], { stdio: "ignore" }); } catch { /* not started */ }
  fs.rmSync(base, { recursive: true, force: true });
});
beforeEach(() => {
  app = {
    headers: { "strict-transport-security": "max-age=31536000", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'self'" },
    routes: {
      "/": { type: "text/html", body: "<div id=\"root\"></div>" },
      "/api/health": { body: { status: "ok" } },
      "/api/ready": { body: { status: "ok", subsystems: [] } },
      "/api/health/awareness/ready": { body: { ready: true } },
      "/api/version": { body: { buildId: "x", buildTimestamp: "2020-01-01T00:00:00Z" } },
      "/api/scim/v2/launch-check/Users": { status: 401, type: "application/scim+json", body: {} },
    },
  };
});

let number = 0;
/** A small project with its own GitHub stand-in, database and settings. */
function project({ drift = [] } = {}) {
  const id = `p${++number}`, root = path.join(base, id, "app"), remote = path.join(base, id, "github.git");
  fs.mkdirSync(root, { recursive: true });
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
  write("package.json", JSON.stringify({ name: "max-booster-fixture" }));
  write(".nvmrc", process.versions.node.split(".")[0]);
  write(".gitignore", ".local/\nnode_modules/\n");
  write("scripts/source-debt.json", JSON.stringify({ unchecked: [] }));
  for (const file of ["0105_platform_settings_key_value", "0106_workspace_status_columns", "0107_workspace_identity_approvals_imports"])
    fs.mkdirSync(path.join(root, "migrations"), { recursive: true }), fs.copyFileSync(path.join(source, `migrations/${file}.sql`), path.join(root, `migrations/${file}.sql`));
  const git = (...args) => sh("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root }).trim();
  sh("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git("init", "-q", "-b", "main"); git("add", "."); git("commit", "-qm", "one");
  git("remote", "add", "origin", remote); git("push", "-q", "origin", "main");
  fs.mkdirSync(path.join(root, "node_modules"));
  write("feature.txt", "two"); git("add", "."); git("commit", "-qm", "two");
  psql("postgres", `CREATE DATABASE ${id}`);
  psql(id, `
    CREATE TABLE users (id varchar PRIMARY KEY, email text UNIQUE NOT NULL, role text, first_name text);
    INSERT INTO users SELECT g, g || '@example.com' FROM generate_series(1, 500) g;
    CREATE TABLE workspaces (id varchar PRIMARY KEY, owner_id varchar NOT NULL);
    CREATE TABLE workspace_members (id varchar PRIMARY KEY, workspace_id varchar NOT NULL, user_id varchar NOT NULL, role text, role_id varchar);
    CREATE TABLE workspace_roles (id varchar PRIMARY KEY, workspace_id varchar NOT NULL);
    CREATE TABLE workspace_invitations (id varchar PRIMARY KEY, workspace_id varchar NOT NULL, email text);
    CREATE TABLE workspace_audit_log (id varchar PRIMARY KEY, workspace_id varchar NOT NULL);
    CREATE TABLE sso_configs (id varchar PRIMARY KEY, workspace_id varchar NOT NULL, provider text NOT NULL, is_active boolean, metadata jsonb, created_at timestamp);
    CREATE TABLE approval_workflows (id varchar PRIMARY KEY, workspace_id varchar NOT NULL, name text NOT NULL, resource_type text NOT NULL, steps jsonb, is_active boolean, created_at timestamp);
    CREATE TABLE approval_requests (id varchar PRIMARY KEY, workspace_id varchar NOT NULL, requester_id varchar NOT NULL, approver_id varchar, resource_type text NOT NULL, resource_id varchar NOT NULL, status text, notes text, created_at timestamp);
    CREATE TABLE approval_steps (id varchar PRIMARY KEY, request_id varchar NOT NULL, step_order integer, approver_id varchar NOT NULL, status text, comment text, action_taken_at timestamp, created_at timestamp);
    CREATE TABLE posts (id varchar PRIMARY KEY, user_id varchar NOT NULL, platform text NOT NULL, status text, scheduled_at timestamp, published_at timestamp);
    ${["services", "incidents", "incident_services", "incident_updates", "subscribers", "uptime_metrics"].map((name) => `CREATE TABLE status_page_${name} (id varchar PRIMARY KEY);`).join("\n")}
    CREATE TABLE system_logs (id serial PRIMARY KEY, level text, service text, message text, metadata jsonb, "timestamp" timestamp DEFAULT now());
    INSERT INTO system_logs (service, message, metadata) SELECT 'optimization', 'ok', '{"taskType":"autonomous_update_cycle","status":"completed"}' FROM generate_series(1, 3);`);
  psql("postgres", `CREATE DATABASE ${id}_practice TEMPLATE ${id}`);
  const address = (name) => `postgresql://postgres:${SECRET}@localhost/${name}?host=${encodeURIComponent(socket)}`;
  const env = {
    PATH: process.env.PATH, HOME: path.join(base, id), LAUNCH_SITE_URL: origin, LAUNCH_MIN_FREE_GB: "0",
    NEON_PRIMARY_URL: address(id), NEON_DATABASE_URL: address(`${id}_practice`),
    SESSION_SECRET: "s".repeat(40), TOKEN_ENCRYPTION_KEY: "a".repeat(64), STRIPE_SECRET_KEY: `sk_live_51${"A".repeat(14)}secretpart`,
    STRIPE_PUBLISHABLE_KEY: `pk_live_51${"A".repeat(14)}x`, STRIPE_WEBHOOK_SECRET: "whsec_abcdefghijk", STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_lmnopqrstuv", TOOLOST_CLIENT_KEY: "clientkey1",
    TOOLOST_SECRET_KEY: "clientsecret1", TOOLOST_REDIRECT_URI: "https://app.example/callback", SENDGRID_API_KEY: "SG.abcdefghijklmnopqrstuvwxyz",
    RESEND_API_KEY: "re_abcdefghijk", SENDGRID_FROM_EMAIL: "a@example.com", ALERT_EMAIL_RECIPIENTS: "owner@example.com",
  };
  const context = { root, env, id, address, remote, git, drift, seen: [], calls: [], said: [], broken: new Set(), clock: 0, home: path.join(base, id, "home") };
  context.go = (args = [], answers = () => "y") => autopilot({
    root, env, args, home: context.home, say: (line) => context.said.push(line),
    ask: answers && (async (text) => { context.said.push(text); return answers(text); }),
    now: () => Date.now() + context.clock, wait: async (ms) => { context.clock += ms; },
    fetch: async (url, options) => {
      context.calls.push([options?.method ?? "GET", String(url)]);
      const json = (body) => new Response(JSON.stringify(body));
      if (url.startsWith("https://api.stripe.com/v1/account")) return json({ charges_enabled: true });
      if (url.startsWith("https://api.stripe.com/v1/webhook")) return json({ data: Array(2).fill({ url: `${origin}/api/webhooks/stripe`, status: "enabled", enabled_events: ["*"] }) });
      if (url.startsWith("https://api.sendgrid.com")) return json({ scopes: ["mail.send"] });
      if (url.startsWith("https://api.resend.com")) return json({ data: [{ name: "example.com", status: "verified" }] });
      if (url.startsWith("https://gone.example/")) throw new TypeError("fetch failed");
      if (url.startsWith("https://stores.example/")) return new Response("ok");
      // The app's own check route, asked through a name under the store domain.
      if (url.startsWith("https://address-check.stores.example/")) {
        if (!context.storeNames) throw new TypeError("fetch failed");
        return json({ app: "max-booster", host: context.storeNames === "proxied" ? "address-check.stores.example" : context.storeNames });
      }
      // A public resolver's answer to "which nameservers answer for this domain".
      if (url.startsWith("https://dns.google/resolve?")) {
        if (context.resolver === "down") throw new TypeError("fetch failed");
        const name = new URL(url).searchParams.get("name");
        const servers = context.nameservers?.[name];
        return json(servers ? { Status: 0, Answer: servers.map((data) => ({ name: `${name}.`, type: 2, TTL: 300, data })) }
          : { Status: 3, Authority: [{ name: "example.", type: 6, TTL: 600, data: "ns.example. hostmaster.example. 1 2 3 4 5" }] });
      }
      assert.ok(String(url).startsWith(origin) || String(url) === origin, `unexpected request to ${url}`);
      return fetch(url, options);
    },
    execute: async (command, args, options) => {
      const line = [path.basename(command), ...args].join(" ");
      context.busy = (context.busy ?? 0) + 1; context.most = Math.max(context.most ?? 0, context.busy);
      await new Promise((resolve) => setTimeout(resolve, 2)); context.busy--;
      if (/^(?:git|psql|pg_\w+|initdb) /.test(line)) {
        const result = await run(command, args, options);
        const definitions = args.find((arg) => arg.startsWith("--file=") && args.includes("--section=pre-data"));
        if (definitions) context.sabotage?.(definitions.slice(7));
        return result;
      }
      context.seen.push({ line, env: options.env, cwd: options.cwd });
      if (line.includes("check-neon-schema")) {
        const applied = psql(new URL(options.env.NEON_PRIMARY_URL).pathname.slice(1), "SELECT to_regclass('royalty_imports') IS NOT NULL") === "t";
        return { ok: applied, output: JSON.stringify({ drift: [...(applied ? [] : [{ table: "royalty_imports", missingTable: true, missingColumns: [] }]), ...drift] }), seconds: 0 };
      }
      const broken = [...context.broken].find((part) => line.includes(part));
      return { ok: !broken, output: broken ? `error: ${broken} broke, key ${env.STRIPE_SECRET_KEY}` : "ok", seconds: 1 };
    },
  });
  return context;
}
const jobs = (context) => JSON.parse(fs.readFileSync(path.join(context.root, ".local/launch/progress.json"), "utf8")).jobs;
/** Answers like a careful person, and makes the "new version" appear once they publish. */
const helpful = (text) => {
  if (/Type UPDATE/.test(text)) return "UPDATE";
  if (/Type SAVE/.test(text)) return "SAVE";
  if (/Type PUBLISHED/.test(text)) { app.routes["/api/version"].body.buildTimestamp = new Date(Date.now() + 1000).toISOString(); return "PUBLISHED"; }
  if (/Type REPLACED/.test(text)) return "KEEP";
  return "y";
};

test("a full run finishes everything, then needs 24 healthy hours before it says ready", async () => {
  const p = project();
  assert.equal(await p.go([], helpful), 2, p.said.join("\n"));
  assert.match(p.said.join("\n"), /Healthy for 0\.0 hours/);
  assert.equal(psql(p.id, "SELECT to_regclass('royalty_imports') IS NOT NULL"), "t");
  assert.equal(psql(p.id, "SELECT count(*) FROM users"), "500");
  assert.equal(psql(`${p.id}_practice`, "SELECT to_regclass('royalty_imports') IS NOT NULL"), "t", "the practice app gets the same updates");
  assert.equal(sh("git", ["rev-parse", "main"], { cwd: p.remote }).trim(), p.git("rev-parse", "HEAD"), "the checked version is on GitHub");
  const backup = path.join(p.root, JSON.parse(fs.readFileSync(path.join(p.root, ".local/launch/progress.json"))).backup.file);
  assert.equal(fs.statSync(backup).mode & 0o077, 0, "only this account can read the backup");

  p.clock += 25 * 60 * 60_000;
  const before = p.seen.length;
  assert.equal(await p.go([], helpful), 0, p.said.join("\n"));
  assert.ok(!p.seen.slice(before).some(({ line }) => /npm|--test/.test(line)), "finished checks are not repeated");
  assert.match(fs.readFileSync(path.join(p.root, ".local/launch/report.md"), "utf8"), /READY TO LAUNCH/);
  assert.ok(p.calls.every(([method]) => method === "GET"), "it only ever reads from outside services");
});

test("no password reaches the screen, the logs, the report or the separate copy", async () => {
  const p = project();
  p.broken.add("run check");
  assert.equal(await p.go([], helpful), 1);
  const files = fs.readdirSync(path.join(p.root, ".local/launch"), { recursive: true }).map((name) => path.join(p.root, ".local/launch", name)).filter((name) => fs.statSync(name).isFile());
  const everything = p.said.join("\n") + files.map((name) => fs.readFileSync(name, "utf8")).join("\n");
  for (const value of [SECRET, p.env.STRIPE_SECRET_KEY, p.env.SENDGRID_API_KEY]) assert.ok(!everything.includes(value));
  const inspected = p.seen.filter(({ line }) => /^(?:npm|npx) /.test(line));
  assert.ok(inspected.length > 5);
  for (const call of inspected) {
    assert.ok(!call.cwd.startsWith(p.root));
    assert.ok(!JSON.stringify(call.env).includes(SECRET) && !call.env.STRIPE_SECRET_KEY && !call.env.NEON_PRIMARY_URL);
  }
  // The whole-app tests refuse to start when a setting could belong to a real account.
  const whole = p.seen.filter(({ line }) => /page80-acceptance|integration-browser|run-commerce|test:browser|published-recovery|capacity/.test(line));
  assert.equal(whole.length, 7);
  for (const { env } of whole) assert.deepEqual(Object.keys(env).filter((name) => env[name] !== undefined && /DATABASE|PG|NEON|STRIPE|TOKEN|SECRET|KEY|NODE_OPTIONS/i.test(name)), []);
});

test("a failed inspection lists every failure, blocks what follows, and resumes where it broke", async () => {
  const p = project();
  p.broken.add("run check").add("--area all");
  assert.equal(await p.go([], helpful), 1);
  assert.match(jobs(p).inspection.details.join("\n"), /Type check:[\s\S]*Tests: everything else:/);
  assert.equal(jobs(p).database, undefined);
  assert.equal(psql(p.id, "SELECT to_regclass('royalty_imports') IS NULL"), "t");
  p.broken.clear();
  const before = p.seen.length;
  await p.go([], () => "");
  const again = p.seen.slice(before).map(({ line }) => line);
  assert.ok(again.some((line) => line.includes("run check")) && !again.some((line) => line.startsWith("npm ci")));
});

test("chosen steps run alone, again if asked, and never count as the full inspection", async () => {
  const p = project();
  const pick = async (...args) => { const before = p.seen.length; const code = await p.go(["--only", "inspection", ...args]); return [code, p.seen.slice(before).map(({ line }) => line)]; };
  let [code, lines] = await pick("--steps", "build,capacity", "--capacity", "--steps=1000 --profile");
  assert.equal(code, 2);
  assert.ok(lines.some((line) => /capacity\.mjs --steps=1000 --profile$/.test(line)));
  assert.ok(!lines.some((line) => /run check|--area all|page80|published-recovery/.test(line)));
  assert.equal(jobs(p).inspection.status, "waiting");
  [, lines] = await pick("--steps", "capacity", "--capacity", "--steps=1000 ; --ai");
  assert.ok(lines.some((line) => /capacity\.mjs --steps=1000$/.test(line)) && lines.some((line) => /capacity\.mjs --ai$/.test(line)));
  [, lines] = await pick("--steps", "capacity");
  assert.deepEqual(lines.filter((line) => /npm|scripts\/testing/.test(line)).length, 1, lines.join("\n"));
  [code] = await pick("--steps", "nonsense");
  assert.equal(code, 1);
  [, lines] = await pick();
  assert.ok(lines.some((line) => line.includes("--area all")), "the full inspection still runs everything else");
  assert.equal(jobs(p).inspection.status, "done");
});

test("a code change reuses installed packages; a dependency change does not", async () => {
  const p = project();
  await p.go(["--only", "inspection"]);
  assert.equal(jobs(p).inspection.status, "done");
  assert.ok(p.most > 1, "independent checks run side by side");
  const commit = (file, text) => { fs.writeFileSync(path.join(p.root, file), text); p.git("commit", "-qam", file); };
  const rerun = async () => { const before = p.seen.length; await p.go(["--only", "inspection"]); return p.seen.slice(before); };
  const copyOf = (calls) => calls.find(({ line }) => line.includes("--area all")).cwd;

  commit("feature.txt", "three");
  let calls = await rerun();
  assert.ok(!calls.some(({ line }) => /npm ci|reconcile/.test(line)));
  assert.ok(["run check", "eslint", "--area all", "run build", "page80-acceptance", "run-commerce"].every((part) => calls.some(({ line }) => line.includes(part))), "every check runs again");
  assert.equal(fs.readFileSync(path.join(copyOf(calls), "feature.txt"), "utf8"), "three", "on the new code");

  commit("package.json", JSON.stringify({ name: "max-booster-fixture", version: "2.0.0" }));
  calls = await rerun();
  assert.ok(calls.some(({ line }) => line.startsWith("npm ci")));
});

test("Neon's private column markers are left out of the trial restore, and nothing else is", () => {
  const kept = "CREATE TABLE public.a (\n    id text\n);\nALTER TABLE ONLY public.a ALTER COLUMN id SET DEFAULT 1;\nALTER TABLE ONLY public.a ALTER COLUMN id SET (n_distinct=5);\n";
  assert.equal(withoutNeonMarkers(kept + "ALTER TABLE ONLY public.a ALTER COLUMN id SET (pg_attver=2067612304);\n\n"), `${kept}\n`);
});

test("a backup that loses a table is refused", async () => {
  const p = project();
  p.sabotage = (file) => fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("CREATE TABLE public.posts (", "CREATE TABEL public.posts ("));
  assert.equal(await p.go(["--only", "backup"]), 1);
  assert.match(jobs(p).backup.note, /opened with 17 of 18 tables/);
  assert.equal(await p.go(["--only", "database"], helpful), 1, "so the database update stays blocked");
  assert.match(jobs(p).database.note, /no fresh backup/);
});

test("the database is untouched without the typed word, and a stale backup is refused", async () => {
  const p = project();
  assert.equal(await p.go([], (text) => (/UPDATE/.test(text) ? "yes" : helpful(text))), 2);
  assert.equal(psql(p.id, "SELECT to_regclass('royalty_imports') IS NULL"), "t");
  p.clock += 25 * 60 * 60_000;
  assert.equal(await p.go(["--only", "database"], helpful), 1);
  assert.match(jobs(p).database.note, /no fresh backup/);
});

test("a private GitHub that Replit cannot read does not stop publishing", async () => {
  const p = project();
  await p.go([], (text) => (/Type PUBLISHED/.test(text) ? "" : helpful(text)));
  p.git("remote", "set-url", "origin", path.join(p.remote, "not-here"));
  p.said.length = 0;
  await p.go(["--only", "publish"], helpful);
  assert.match(p.said.join("\n"), /cannot see GitHub/);
  assert.equal(jobs(p).publish.status, "done");
});

test("a failing update is undone completely", async () => {
  const p = project();
  await p.go(["--only", "backup"]);
  fs.appendFileSync(path.join(p.root, "migrations/0107_workspace_identity_approvals_imports.sql"), "\nSELECT nothing_like_this();\n");
  assert.equal(await p.go(["--only", "database"], helpful), 1);
  assert.match(jobs(p).database.note, /practice database update failed and was undone/);
  assert.equal(psql(p.id, "SELECT to_regclass('royalty_imports') IS NULL AND to_regclass('platform_settings') IS NULL"), "t");
});

test("older missing updates stop publishing and name the file", async () => {
  const p = project({ drift: [{ table: "platform_settings", missingTable: false, missingColumns: ["value"] }] });
  assert.equal(await p.go([], helpful), 1);
  assert.match(jobs(p).database.details.join(), /platform_settings: value \(see 010\d_/);
  assert.equal(jobs(p).publish, undefined);
});

test("an unready live app is described in plain words and restarts the 24 hours", async () => {
  const p = project();
  await p.go([], helpful);
  app.routes["/api/ready"] = { status: 503, body: { subsystems: [{ name: "pdim", status: "down" }, { name: "maxcore", status: "unknown" }] } };
  app.routes["/api/storage/quota"] = { status: 200, body: { used: 1 } };
  delete app.headers["content-security-policy"];
  p.clock += 30 * 60 * 60_000;
  assert.equal(await p.go([], helpful), 1);
  const text = jobs(p).live.details.join("\n");
  assert.match(text, /pdim is down/); assert.doesNotMatch(text, /maxcore/);
  assert.match(text, /storage\/quota should refuse/); assert.match(text, /content-security-policy is missing/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(p.root, ".local/launch/progress.json"))).firstHealthy, null);
});

test("publishing is not believed until the new version answers", async () => {
  const p = project();
  assert.equal(await p.go([], (text) => (/PUBLISHED/.test(text) ? "PUBLISHED" : helpful(text))), 1);
  assert.match(jobs(p).publish.note, /did not appear/);
});

test("new code must be inspected again before it can be published", async () => {
  const p = project();
  await p.go([], helpful);
  fs.writeFileSync(path.join(p.root, "feature.txt"), "three"); p.git("commit", "-qam", "three");
  assert.equal(await p.go(["--only", "publish"], helpful), 1);
  assert.match(jobs(p).publish.note, /has not passed the inspection/);
});

test("a failed hand test is recorded with its note, and progress survives stopping", async () => {
  const p = project();
  let asked = 0;
  assert.equal(await p.go(["--only", "services"], () => (++asked <= 2 ? "y" : "")), 2);
  assert.match(jobs(p).services.note, /2 of 7 done/);
  assert.equal(await p.go(["--only", "services"], (text) => (/What happened/.test(text) ? "It said error 500" : /Too Lost/.test(text) ? "n" : "y")), 1);
  assert.deepEqual(jobs(p).services.details, ["Song: It said error 500"]);
});

test("without a person to answer it stops instead of guessing", async () => {
  const p = project();
  assert.equal(await p.go([], null), 2);
  assert.equal(jobs(p).database.status, "waiting");
  assert.equal(psql(p.id, "SELECT to_regclass('royalty_imports') IS NULL"), "t");
});

test("hand tests are refused while other posts are waiting, or without a separate practice database", async () => {
  const p = project();
  psql(`${p.id}_practice`, "INSERT INTO posts (id, user_id, platform, status) VALUES ('1','1','x','pending'),('2','1','x','completed')");
  for (const job of ["services", "screens"]) {
    assert.equal(await p.go(["--only", job], helpful), 1);
    assert.match(jobs(p)[job].note, /1 post\(s\) are waiting/);
  }
  p.env.NEON_DATABASE_URL = p.env.NEON_PRIMARY_URL;
  assert.equal(await p.go(["--only", "services"], helpful), 1);
  assert.equal(await p.go(["--only", "settings"], helpful), 1);
  assert.match(jobs(p).settings.details.join(), /real customer data/);
  // A linked Neon branch counts as the practice database, whatever the setting says.
  fs.writeFileSync(path.join(p.root, ".env.local"), `# linked branch\nNEON_BRANCH=practice\nDATABASE_URL="${p.address(`${p.id}_practice`)}"\n`);
  await p.go(["--only", "settings"], helpful);
  assert.doesNotMatch(JSON.stringify(jobs(p).settings), /real customer data/);
  assert.equal(await p.go(["--only", "services"], helpful), 1);
  assert.match(jobs(p).services.note, /1 post\(s\) are waiting/);
});

test("settings that name an address that does not answer are reported by name", async () => {
  const p = project();
  Object.assign(p.env, { BASE_DOMAIN: "gone.example", CORS_ORIGIN: "https://gone.example" });
  assert.equal(await p.go(["--only", "settings"], helpful), 1);
  assert.deepEqual(jobs(p).settings.details, ["BASE_DOMAIN, CORS_ORIGIN name gone.example, which does not answer. Remove them until that address works."]);
});

test("a store domain whose own nameservers do not answer is said while private and stops a public launch", async () => {
  const p = project();
  p.env.BASE_DOMAIN = "stores.example";
  const notes = () => p.said.filter((line) => /nameservers/.test(line)).join("\n");

  // No machine address: the app sends no domain to those nameservers, so they are not asked about.
  await p.go(["--only", "settings"], helpful);
  assert.equal(jobs(p).settings.status, "done");
  assert.ok(p.said.some((line) => /Connecting an artist's own domain is off: DNS_SERVER_IP .*Publishing → Domains.* is not set\. Store links still work\./.test(line)));
  assert.equal(notes(), "");
  assert.equal(p.calls.some(([, url]) => String(url).startsWith("https://dns.google/")), false);
  p.env.DNS_SERVER_IP = "203.0.113.10";
  p.said.length = 0;

  // Private: the administrator is the only one who could follow the steps. Said, not a stop.
  await p.go(["--only", "settings"], helpful);
  assert.equal(jobs(p).settings.status, "done");
  assert.match(notes(), /stores\.example is not handed to Max Booster's nameservers \(ns1\.stores\.example and ns2\.stores\.example\)/);
  assert.match(notes(), /takes their own site offline.*Do this before you open the app to the public\./s);
  assert.ok(p.calls.some(([, url]) => url === "https://dns.google/resolve?name=stores.example&type=NS"));

  // Open to the public: customers would be sent to nameservers that do not exist.
  Object.assign(p.env, { MAXBOOSTER_ADMIN_ONLY_MODE: "false", MAXBOOSTER_PUBLIC_LAUNCH_ENABLED: "true" });
  assert.equal(await p.go(["--only", "settings"], helpful), 1);
  assert.equal(jobs(p).settings.details.length, 1);
  assert.match(jobs(p).settings.details[0], /^BASE_DOMAIN names stores\.example, but .* Until then, remove DNS_SERVER_IP\.$/);

  // Handed to them (as the world sees it): nothing to say, in either mode.
  p.nameservers = { "stores.example": ["ns1.stores.example.", "NS2.Stores.Example."] };
  p.said.length = 0;
  await p.go(["--only", "settings"], helpful);
  assert.equal(jobs(p).settings.status, "done");
  assert.equal(notes().includes("not handed"), false);
  assert.ok(p.said.some((line) => line.includes("✓ Store domain nameservers")));

  // Somebody else's nameservers answer for it: still not ours.
  p.nameservers = { "stores.example": ["ns1.dns-host.example.", "ns2.dns-host.example."] };
  assert.equal(await p.go(["--only", "settings"], helpful), 1);

  // The resolver cannot be reached: nothing is claimed either way.
  p.resolver = "down";
  await p.go(["--only", "settings"], helpful);
  assert.equal(jobs(p).settings.status, "done");

  // The rule itself.
  const handed = { status: 200, json: { Status: 0, Answer: [{ name: "stores.example.", type: 2, data: "ns-a.example." }] } };
  assert.equal(reviewStoreNameservers("stores.example", handed, { NS1: "ns-a.example" }), null);
  assert.match(reviewStoreNameservers("stores.example", handed), /not handed/);
  assert.match(reviewStoreNameservers("stores.example", { status: 200, json: { Status: 0 } }), /not handed/);
  assert.equal(reviewStoreNameservers("stores.example", { status: 0 }), null);
  assert.equal(reviewStoreNameservers("stores.example", { status: 200, json: { error: "busy" } }), null);
  assert.equal(storeDomain({ BASE_DOMAIN: " https://Stores.Example/ " }), "stores.example");
  for (const value of [undefined, "", "stores", "app.replit.app", "stores.invalid", "not a domain"]) assert.equal(storeDomain({ BASE_DOMAIN: value }), null);
  // STOREFRONT_SUBDOMAIN is the shape of a store's address ("*.domain") and is read first, as in the app.
  for (const value of ["*.stores.example", "stores.example", " https://*.Stores.Example/ "]) assert.equal(storeDomain({ STOREFRONT_SUBDOMAIN: value }), "stores.example");
  assert.equal(storeDomain({ STOREFRONT_SUBDOMAIN: "*.shop.example", BASE_DOMAIN: "stores.example" }), "shop.example");
  assert.equal(storeDomainSetting({ STOREFRONT_SUBDOMAIN: "*.shop.example", BASE_DOMAIN: "stores.example" }), "STOREFRONT_SUBDOMAIN");
  for (const value of ["artist-store", "*", "*.*.stores.example", "store-*.stores.example", "*.app.replit.app"]) {
    assert.equal(storeDomain({ STOREFRONT_SUBDOMAIN: value }), null, value);
    assert.equal(storeDomain({ STOREFRONT_SUBDOMAIN: value, BASE_DOMAIN: "stores.example" }), "stores.example", value);
    assert.equal(storeDomainSetting({ STOREFRONT_SUBDOMAIN: value, BASE_DOMAIN: "stores.example" }), "BASE_DOMAIN", value);
  }
  assert.equal(storeDomainSetting({}), null);
  // What the owner is told about the two settings.
  assert.deepEqual(reviewStoreDomainSettings({}), []);
  assert.deepEqual(reviewStoreDomainSettings({ BASE_DOMAIN: "stores.example" }), []);
  assert.deepEqual(reviewStoreDomainSettings({ STOREFRONT_SUBDOMAIN: "*.stores.example", BASE_DOMAIN: "stores.example" }), []);
  assert.deepEqual(reviewStoreDomainSettings({ STOREFRONT_SUBDOMAIN: "*.stores.example" }), []);
  assert.deepEqual(reviewStoreDomainSettings({ STOREFRONT_SUBDOMAIN: "artist-store", BASE_DOMAIN: "stores.example" }),
    ["STOREFRONT_SUBDOMAIN is set, but it is not a store address pattern such as *.example.com, so it is not used. Store addresses are name.stores.example, from BASE_DOMAIN."]);
  assert.deepEqual(reviewStoreDomainSettings({ STOREFRONT_SUBDOMAIN: "artist-store" }),
    ["STOREFRONT_SUBDOMAIN is set, but it is not a store address pattern such as *.example.com, so it is not used. Store addresses are off."]);
  assert.deepEqual(reviewStoreDomainSettings({ STOREFRONT_SUBDOMAIN: "*.shop.example", BASE_DOMAIN: "stores.example" }),
    ["STOREFRONT_SUBDOMAIN (name.shop.example) and BASE_DOMAIN (stores.example) name different domains. Store addresses use STOREFRONT_SUBDOMAIN."]);
});

test("whether store addresses reach the app is said, and never stops a launch", async () => {
  const p = project();
  Object.assign(p.env, { BASE_DOMAIN: "stores.example", DNS_SERVER_IP: "203.0.113.10", MAXBOOSTER_ADMIN_ONLY_MODE: "false", MAXBOOSTER_PUBLIC_LAUNCH_ENABLED: "true" });
  p.nameservers = { "stores.example": ["ns1.stores.example.", "ns2.stores.example."] };
  const said = () => p.said.filter((line) => /Store addresses/.test(line)).join("\n");

  // No name under the domain answers: links stay on the app. Said, even for a public launch; not a stop.
  await p.go(["--only", "settings"], helpful);
  assert.equal(jobs(p).settings.status, "done");
  assert.match(said(), /Store addresses \(name\.stores\.example\) do not reach the app yet: nothing answers there\. Store links stay on the app's own address/);
  assert.ok(p.calls.some(([, url]) => url === "https://address-check.stores.example/api/health/store-address"));

  // Something in front of the app drops the store's name: the app says which host it saw.
  p.storeNames = "maxbooster.replit.app";
  p.said.length = 0;
  await p.go(["--only", "settings"], helpful);
  assert.match(said(), /the app sees them as maxbooster\.replit\.app, so whatever stands in front of it does not pass the store's name on/);

  // Every name reaches the app and the app sees the store's name.
  p.storeNames = "proxied";
  p.said.length = 0;
  await p.go(["--only", "settings"], helpful);
  assert.equal(jobs(p).settings.status, "done");
  assert.ok(p.said.some((line) => line.includes("✓ Store addresses (name.stores.example) reach the app")));
  assert.equal(said().includes("do not reach"), false);

  // The rule itself, and that it asks the route the app serves.
  const host = `${STORE_ADDRESS_CHECK.label}.stores.example`;
  assert.equal(reviewStoreAddresses("stores.example", { status: 200, json: { app: "max-booster", host } }), null);
  assert.match(reviewStoreAddresses("stores.example", { status: 200, json: { app: "another", host } }), /not this app's \(status 200\)/);
  assert.match(reviewStoreAddresses("stores.example", { status: 404 }), /not this app's \(status 404\)/);
  assert.match(reviewStoreAddresses("stores.example", { status: 0 }), /nothing answers there/);
  const rule = fs.readFileSync(path.join(source, "server/services/storeAddress.ts"), "utf8");
  assert.ok(rule.includes(`export const STORE_ADDRESS_CHECK_PATH = "${STORE_ADDRESS_CHECK.path}";`));
  assert.ok(rule.includes(`export const WHOLE_DOMAIN_LABEL = "${STORE_ADDRESS_CHECK.label}";`));

  // The domain named by STOREFRONT_SUBDOMAIN ("*.domain") is the one that is asked.
  const q = project();
  q.env.STOREFRONT_SUBDOMAIN = "*.stores.example";
  await q.go(["--only", "settings"], helpful);
  assert.equal(jobs(q).settings.status, "done");
  assert.ok(q.calls.some(([, url]) => url === "https://address-check.stores.example/api/health/store-address"));
  assert.ok(q.said.some((line) => /Store addresses \(name\.stores\.example\)/.test(line)));
  // A value that is not such a pattern is not used, and the owner is told.
  const r = project();
  r.env.STOREFRONT_SUBDOMAIN = "artist-store";
  await r.go(["--only", "settings"], helpful);
  assert.equal(jobs(r).settings.status, "done");
  assert.ok(r.said.some((line) => /STOREFRONT_SUBDOMAIN is set, but it is not a store address pattern such as \*\.example\.com, so it is not used\. Store addresses are off\./.test(line)));
  assert.equal(r.calls.some(([, url]) => String(url).includes("address-check")), false);
});

test("settings rules catch the mistakes that matter", () => {
  const good = project().env;
  assert.deepEqual(reviewSettings(good).problems, []);
  assert.match(reviewSettings({ ...good, STRIPE_PUBLISHABLE_KEY: `pk_live_51${"B".repeat(14)}x` }).problems.join(), /different Stripe accounts/);
  assert.match(reviewSettings({ ...good, STRIPE_SECRET_KEY: "sk_test_x" }).problems.join(), /not a live key/);
  assert.match(reviewSettings({}).problems.join(), /No database address/);
  assert.match(reviewSettings(good).notes.join(), /DMCA_AGENT_CONTACT is not set/);
  assert.match(reviewSettings({ ...good, RESEND_API_KEY: "" }).problems.join(), /customers get no emails/);
  assert.match(reviewSettings({ ...good, PDIM_PERSISTENCE: "disk" }).problems.join(), /every publish erases/);
  assert.deepEqual(reviewSettings({ ...good, PDIM_PERSISTENCE: "app-storage" }).problems, []);
  assert.deepEqual([...namedHosts({ BASE_DOMAIN: "gone.example", CORS_ORIGIN: "https://gone.example, https://a.example", APP_URL: "https://a.example" }, "https://a.example")],
    [["gone.example", ["BASE_DOMAIN", "CORS_ORIGIN"]]]);
  for (const value of ["hthttps://a.example", "https://https://a.example", "https://b.example, htps://a.example"]) {
    assert.match(reviewSettings({ ...good, CORS_ORIGIN: value }).problems.join(), /CORS_ORIGIN has a typing mistake/);
  }
  assert.equal(reviewSettings({ ...good, CORS_ORIGIN: "https://a.example, http://localhost:5000" }).problems.join().includes("typing mistake"), false);
  assert.equal(namedHosts({ CORS_ORIGIN: "hthttps://a.example" }, "https://a.example").size, 0);
  assert.match(reviewStripeWebhook([], "https://a.example"), /no live webhooks at all/);
  assert.match(reviewSettings(good).notes.join(), /Private mode is on/);
  assert.doesNotMatch(reviewSettings({ ...good, MAXBOOSTER_PUBLIC_LAUNCH_ENABLED: "true" }).notes.join(), /Private mode/);
  const domains = { status: 200, json: { data: [{ name: "a.example", status: "verified" }, { name: "b.example", status: "pending" }] } };
  assert.equal(reviewResend(domains, "Max <hi@a.example>"), null);
  assert.match(reviewResend(domains, "hi@b.example"), /not verified/);
  assert.match(reviewResend(domains, "owner@mail.example"), /web domain you can manage/);
  assert.equal(reviewResend({ status: 401, json: { name: "restricted_api_key" } }, "hi@a.example"), null);
  assert.match(reviewResend({ status: 401, json: { name: "validation_error" } }, "hi@a.example"), /refused the saved key/);
  assert.match(reviewStripeWebhook([{ url: "https://old.example/hook?x=1", status: "enabled" }], "https://a.example"), /It has: https:\/\/old\.example\/hook\./);
  const artists = { url: "https://a.example/api/webhooks/stripe", status: "enabled", enabled_events: ARTIST_EVENTS };
  const hook = (extra, more = [artists]) => reviewStripeWebhook([{ ...artists, enabled_events: STRIPE_EVENTS, ...extra }, ...more], "https://a.example");
  assert.match(hook({}, []), /second webhook .* "Connected accounts"/);
  assert.match(hook({ enabled_events: ["*"] }, []), /second webhook/);
  assert.equal(hook({}), null);
  assert.match(hook({ url: "https://b.example/api/webhooks/stripe" }, []), /no live webhook/);
  assert.match(hook({ status: "disabled" }, []), /switched off/);
  assert.match(hook({ enabled_events: STRIPE_EVENTS.slice(1) }), /missing these events: charge\.dispute\.closed\./);
});

test("a run the machine cut off does not lock the next one out", () => {
  // After a restart process numbers start over: the number in the leftover note soon belongs to something else.
  const unrelated = { alive: () => true, commandLine: () => "/usr/bin/some-system-service --flag" };
  assert.equal(autopilotRunning(138, unrelated), false);
  assert.equal(autopilotRunning(138, { alive: () => false, commandLine: () => "node scripts/launch/autopilot.mjs" }), false);
  // A real second copy is still refused, however it was started.
  for (const line of ["node scripts/launch/autopilot.mjs --checks", "/nix/store/x/bin/node /home/runner/app/scripts/launch/autopilot.mjs"]) {
    assert.equal(autopilotRunning(4242, { alive: () => true, commandLine: () => line }), true, line);
  }
  // Where a process cannot be looked at, being alive is all there is to go on.
  assert.equal(autopilotRunning(4242, { alive: () => true, commandLine: () => null }), true);
  for (const bad of [0, -1, NaN, 1.5, undefined]) assert.equal(autopilotRunning(bad, unrelated), false);
  // This very test process is alive and is not the autopilot.
  assert.equal(autopilotRunning(process.pid), false);
  const script = fs.readFileSync(path.join(source, "scripts/launch/autopilot.mjs"), "utf8");
  assert.match(script, /if \(autopilotRunning\(other\)\) throw new Error\("The autopilot is already running in another Shell\."\);/);
  assert.doesNotMatch(script, /process\.kill\(other, 0\)/);
});

test("connection details stay off the command line and skip Neon's pooler", () => {
  const parts = postgresEnv("postgresql://u:p%40ss@ep-a-b-pooler.us-east-2.aws.neon.tech/db?sslmode=require");
  assert.equal(parts.PGHOST, "ep-a-b.us-east-2.aws.neon.tech");
  assert.equal(parts.PGPASSWORD, "p@ss"); assert.equal(parts.PGSSLMODE, "require");
  const hide = redactor({ NEON_PRIMARY_URL: "postgresql://u:p%40ssword@h/db", APP_URL: "https://maxbooster.example" });
  assert.equal(hide("p@ssword p%40ssword https://maxbooster.example"), "[hidden] [hidden] https://maxbooster.example");
  assert.equal(redactor({ DATABASE_URL: "postgresql://postgres:password@helium/db" })("it holds no passwords"), "it holds no passwords");
  assert.deepEqual(cleanEnv({ PATH: "/bin", GITHUB_TOKEN: "x", npm_config_userconfig: "y" }), { PATH: "/bin" });
});

test("type checking returns only where it passes, and any surprise restores every file", async () => {
  const root = fs.mkdtempSync(path.join(base, "types-"));
  const text = { "a.ts": "// @ts-nocheck\nexport const a = 1;\n", "b.ts": "/* note */\n// @ts-nocheck\nbad\n", "c.ts": "export {};\n" };
  const reset = () => { for (const [name, body] of Object.entries(text)) fs.writeFileSync(path.join(root, name), body); };
  const read = (name) => fs.readFileSync(path.join(root, name), "utf8");
  reset();
  const result = await unlockTypes({ root, files: Object.keys(text), compile: async () => (read("b.ts").includes("nocheck") ? "" : "b.ts(2,1): error TS1: no") });
  assert.deepEqual(result, { unlocked: ["a.ts"], stillOff: ["b.ts"] });
  assert.equal(read("a.ts"), "export const a = 1;\n"); assert.equal(read("b.ts"), text["b.ts"]);
  reset();
  await assert.rejects(unlockTypes({ root, files: Object.keys(text), compile: async () => "c.ts(1,1): error TS1: old" }), /already checked/);
  for (const name of Object.keys(text)) assert.equal(read(name), text[name]);
});

test("the type-check patch holds the switched files and the ledger, and nothing the inspection built", async () => {
  const p = project();
  const put = (file, text) => { fs.mkdirSync(path.dirname(path.join(p.root, file)), { recursive: true }); fs.writeFileSync(path.join(p.root, file), text); };
  put("server/a.ts", "// @ts-nocheck\nexport const a = 1;\n");
  put("client/b.ts", "// @ts-nocheck\nexport const b = 1;\n");
  put("dist/app.js", "built once\n"); // build output that is kept in Git
  put("scripts/source-debt.json", JSON.stringify({ unchecked: ["client/b.ts", "server/a.ts"] }));
  p.git("add", "."); p.git("commit", "-qm", "unchecked files");
  await p.go(["--only", "inspection"]);
  assert.equal(jobs(p).inspection.status, "done");
  const copy = fs.readdirSync(p.home).map((name) => path.join(p.home, name)).find((folder) => fs.existsSync(path.join(folder, "scripts/source-debt.json")));
  // what an inspection leaves in the copy: megabytes of rebuilt output and reports, none of it part of this change
  fs.writeFileSync(path.join(copy, "dist/app.js"), "rebuilt\n".repeat(50_000));
  const go = p.go;
  p.go = (args, answers) => autopilot({ root: p.root, env: p.env, args, home: p.home, say: (line) => p.said.push(line), ask: answers,
    execute: async (command, parts, options) => {
      const line = [path.basename(command), ...parts].join(" ");
      if (line.startsWith("git ")) return run(command, parts, options);
      // the ledger is rewritten by the real tool; here by hand, as it would be
      if (line.includes("check-source-debt.mjs --update")) fs.writeFileSync(path.join(options.cwd, "scripts/source-debt.json"), JSON.stringify({ unchecked: [] }));
      return { ok: true, output: "", seconds: 0 };
    } });
  await p.go(["--only", "types"]);
  p.go = go;
  assert.equal(jobs(p).types.status, "done", JSON.stringify(jobs(p).types));
  assert.match(jobs(p).types.note, /^2 files can be checked again and 0 need fixes/);
  const patch = fs.readFileSync(path.join(p.root, ".local/launch/type-checks.patch"), "utf8");
  const named = [...patch.matchAll(/^diff --git a\/(.+?) b\//gm)].map((match) => match[1]).sort();
  assert.deepEqual(named, ["client/b.ts", "scripts/source-debt.json", "server/a.ts"]);
  assert.ok(patch.length < 2000, "only the switch lines and the ledger");
  assert.equal(fs.readFileSync(path.join(p.root, ".local/launch/type-checks.files.txt"), "utf8"), "client/b.ts\nserver/a.ts\n");
  // the patch applies to the project as it is, and the copy is left as the inspection had it checked out
  p.git("apply", "--check", ".local/launch/type-checks.patch");
  assert.equal(fs.readFileSync(path.join(copy, "server/a.ts"), "utf8"), "// @ts-nocheck\nexport const a = 1;\n");
});
