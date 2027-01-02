#!/usr/bin/env node
/**
 * Max Booster launch autopilot.
 *
 *   node scripts/launch/autopilot.mjs            do everything that is left, in order
 *   node scripts/launch/autopilot.mjs --status   show progress and change nothing
 *   node scripts/launch/autopilot.mjs --only X   run one job (names are in --status)
 *   node scripts/launch/autopilot.mjs --redo X   forget a finished job, then carry on
 *   … --only inspection --steps build,capacity   run just these steps of the inspection
 *
 * It follows the helper guide's jobs, saves progress after each one, and stops
 * at the first job that fails. The checks run on a separate copy with no live
 * settings. It writes to the database only after a tested backup and a typed
 * word. It never takes a payment, sends a message, posts, deletes a branch or
 * changes a password: those steps are yours, and it asks what happened.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  autopilotRunning, cleanEnv, databaseUrl, machineAddress, namedHosts, openState, postgresEnv, practiceUrl, privateMode, redactor, reviewResend, reviewSettings, reviewStoreAddresses,
  reviewStoreDomainSettings, reviewStoreNameservers, reviewStripeWebhook, run, stop, storeDomain, tail, STORE_ADDRESS_CHECK,
} from "./lib.mjs";
import { readyPublishPackages } from "./publish-packages.mjs";
import { unlockTypes } from "./unlock-types.mjs";

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATIONS = ["0105_platform_settings_key_value", "0106_workspace_status_columns", "0107_workspace_identity_approvals_imports"]
  .map((name) => `migrations/${name}.sql`);
const FIX_TESTS = [
  "storage-scan-fail-closed", "storage-mutation-honesty", "files-transcode-fail-closed", "files-preview-fail-closed",
  "storage-file-cache-contract", "files-bulk-mutation-guards", "avatar-delete-isolation", "storage-upload-auth-errors",
  "hidden-runtime-regressions",
].map((name) => `tests/${name}.test.mjs`);
// The real MaxCore engine with no trained weights and no trend report: the
// hardest state in which every feature still has to answer.
const ENGINE_TESTS = [
  "tests/test_answers_without_trained_model.py", "tests/test_measured_insights.py", "tests/test_content_policy.py",
  "tests/test_audio_rights.py", "tests/test_machine_sized_limits.py", "tests/test_trend_report_renewal.py", "tests/test_dedicated_handler_routing.py",
  "tests/test_dedicated_media_http.py", "tests/test_generation_capability_version.py",
  "tests/test_live_awareness_planner_http.py", "ai_model/awareness/test_engine.py",
  "ai_model/awareness/test_platform_discovery.py",
  // Film projects: what a page or review link may see, in the store and over HTTP.
  "tests/test_studio_projects.py", "tests/test_studio_project_links_http.py",
].map((name) => `external/maxcore/artifacts/ai-training-server/${name}`);
const DAY = 24 * 60 * 60_000;

/** The person must act or choose; not a fault. */
class Waiting extends Error {}
/** Something is wrong and must be fixed. */
class Problem extends Error {
  constructor(message, details = []) { super(message); this.details = details; }
}

export async function autopilot({
  root = HERE, env = process.env, args = [], say = console.log, ask, fetch: request = globalThis.fetch,
  execute = run, now = Date.now, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  home: chosenHome,
} = {}) {
  const work = path.join(root, ".local/launch");
  const freeGb = (folder) => { const disk = fs.statfsSync(folder); return (disk.bavail * disk.bsize) / 2 ** 30; };
  const needGb = Number(env.LAUNCH_MIN_FREE_GB ?? 8);
  // Outside the project is cleaner, but Replit gives the home folder only a few GB.
  const home = chosenHome ?? (freeGb(os.homedir()) >= needGb ? path.join(os.homedir(), ".maxbooster-launch") : path.join(work, "copy"));
  const practiceAddress = practiceUrl(root, env);
  const redact = redactor({ ...env, PRACTICE_DATABASE_URL: practiceAddress });
  const tell = (text = "") => say(redact(text));
  const { data: state, save } = openState(path.join(work, "progress.json"));
  const site = (env.LAUNCH_SITE_URL || env.PUBLIC_APP_URL || env.BASE_URL || env.APP_URL || "https://maxbooster.replit.app").replace(/\/+$/, "");
  const git = (...parts) => execute("git", parts, { cwd: root, env, redact, timeoutMs: 120_000 });
  const logFile = (name) => path.join(work, "logs", `${name}.log`);
  const minutes = (count) => tell(`     still working (${count} min)`);

  const question = async (text) => {
    if (!ask) throw new Waiting("This step needs your answer. Run the script yourself in the Replit Shell.");
    return (await ask(`\n${redact(text)}\n> `)).trim();
  };
  const typed = async (text, word) => {
    if ((await question(`${text}\nType ${word} to go ahead, or press Enter to stop.`)) !== word)
      throw new Waiting("You chose to stop here. Nothing was changed by this step.");
  };
  /** Walks through a list by hand; every answer is kept, so stopping midway loses nothing. */
  const walk = async (job, items) => {
    const answers = (state.answers[job] ??= {});
    for (const [id, text] of items) {
      if (answers[id]?.result === "pass") continue;
      const reply = (await question(`${text}\nDid it work? Type y (yes), n (no), or press Enter to do it later.`)).toLowerCase();
      if (/^y(es)?$/.test(reply)) answers[id] = { result: "pass", at: new Date(now()).toISOString() };
      else if (/^no?$/.test(reply)) answers[id] = { result: "fail", at: new Date(now()).toISOString(),
        note: redact((await question("What happened instead? One sentence is enough.")).slice(0, 500)) };
      else { save(); throw new Waiting(`${items.filter(([key]) => answers[key]?.result === "pass").length} of ${items.length} done. Run the script again to continue.`); }
      save();
    }
    const failed = items.filter(([id]) => answers[id]?.result === "fail");
    if (failed.length) throw new Problem(`${failed.length} test(s) did not work.`, failed.map(([id]) => `${id}: ${answers[id].note}`));
    return `${items.length} of ${items.length} passed`;
  };
  const get = async (url, options = {}) => {
    const began = now();
    try {
      const response = await request(url, { redirect: "manual", signal: AbortSignal.timeout(30_000), ...options });
      const text = await response.text();
      let json; try { json = JSON.parse(text); } catch { /* a page, not data */ }
      return { status: response.status, headers: response.headers, text, json, ms: now() - began };
    } catch (error) {
      return { status: 0, headers: new Headers(), text: "", error: error.name === "TimeoutError" ? "no answer in 30 seconds" : "could not connect", ms: now() - began };
    }
  };
  const commit = async () => {
    const result = await git("rev-parse", "HEAD");
    if (!result.ok) throw new Problem("This folder is not the Max Booster project.");
    return result.output.trim();
  };
  const postgres = () => ({ ...cleanEnv(env), ...postgresEnv(databaseUrl(env)) });
  const sql = async (text, connection = postgres()) => {
    const result = await execute("psql", ["-X", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", text], { cwd: root, env: connection, redact, timeoutMs: 120_000 });
    if (!result.ok) throw new Problem("The database did not answer.", tail(result.output, 4));
    return result.output.trim();
  };
  /** The practice app has its own database (scripts/start-dev.sh), which needs the same updates. */
  const databases = () => {
    const live = databaseUrl(env), practice = practiceAddress;
    return [["live", live], ...(practice && practice !== live ? [["practice", practice]] : [])];
  };
  const needDatabase = () => {
    if (!databaseUrl(env)) throw new Problem("No database address is set. Add NEON_PRIMARY_URL in Replit Secrets.");
  };

  /** Posting once wakes the practice app's queue, which sends every waiting post to real accounts. */
  const noWaitingPosts = async () => {
    const practice = databases().find(([name]) => name === "practice");
    if (!practice) throw new Problem("The practice app has no database of its own. Do not test in it yet.");
    const waiting = Number(await sql("SELECT count(*) FROM posts WHERE status IN ('pending', 'scheduled')", { ...cleanEnv(env), ...postgresEnv(practice[1]) }));
    if (waiting) throw new Problem(`${waiting} post(s) are waiting in the practice app. Testing one post would send all of them to real accounts. Delete or cancel them first.`);
  };

  /** Publishing installs the Python packages before it builds, and a .pythonlibs folder that is not a Python environment stops
   * it there ("Package installation failed"). Found here and put right: the folder is moved aside and uv builds the real one. */
  const publishPackages = async () => {
    try {
      const result = await readyPublishPackages({ root, env, repair: true, tell,
        execute: (command, parts, options) => execute(command, parts, { ...options, redact }) });
      tell(result.moved ? "   ✓ Replit's Python package folder was put right, so publishing can install its packages"
        : "   ✓ Replit can install the Python packages when publishing");
    } catch (error) {
      throw new Problem(error.message, error.details ?? []);
    }
  };

  // ── Jobs ──────────────────────────────────────────────────────────────────
  const jobs = [
    { id: "workspace", title: "Check this is the right project", async do() {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
      const revision = await commit();
      const changed = (await git("status", "--porcelain", "--untracked-files=no")).output.split("\n").filter(Boolean)
        .map((line) => line.slice(3)).filter((file) => file !== ".replit");
      if (changed.length) throw new Problem("Some project files were edited here and not saved to GitHub.", changed.slice(0, 10));
      const wanted = fs.readFileSync(path.join(root, ".nvmrc"), "utf8").trim().split(".")[0];
      if (process.versions.node.split(".")[0] !== wanted) throw new Problem(`Node ${wanted} is needed; this is Node ${process.versions.node}.`);
      if (!fs.existsSync(path.join(root, "node_modules"))) throw new Problem("The project's packages are missing. Run: npm ci --legacy-peer-deps");
      return `${pkg.name}, version ${revision.slice(0, 8)}`;
    } },

    { id: "fixes", title: "Confirm the file and approval fixes are in the code", key: commit, async do() {
      const result = await execute(process.execPath, ["--test", "--test-concurrency=2", ...FIX_TESTS], { cwd: root, env: cleanEnv(env, { HOME: env.HOME ?? home }), log: logFile("fixes"), redact, timeoutMs: 20 * 60_000 });
      if (!result.ok) throw new Problem("A fix is missing or broken.", tail(result.output));
      return `${FIX_TESTS.length} test files passed`;
    } },

    { id: "inspection", title: "Run the full inspection on a separate copy", key: commit, async do(key) {
      fs.mkdirSync(home, { recursive: true });
      const space = freeGb(home);
      if (space < needGb) throw new Problem(`The inspection needs about ${needGb} GB of free space; ${space.toFixed(1)} GB is left.`);
      const copy = path.join(home, `copy-${crypto.createHash("sha256").update(root).digest("hex").slice(0, 8)}`);
      const safe = cleanEnv(env, { HOME: path.join(home, "home"), CI: "1", NODE_OPTIONS: "--max-old-space-size=6144" });
      fs.mkdirSync(safe.HOME, { recursive: true });
      const before = fs.existsSync(copy) ? state.jobs.inspection?.steps : undefined;
      // Installed packages depend only on these files, so a code change can keep them.
      const listing = await git("ls-tree", "-r", key);
      const installs = crypto.createHash("sha256").update(process.version + listing.output.split("\n").filter((line) =>
        /(?:^|[\t/])(?:package\.json|package-lock\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc)$|\tscripts\/(?:postinstall|patch-|reconcile-nested)/.test(line)).join("\n")).digest("hex");
      const INSTALLS = ["packages", "subsystems", "dns", "tls"];
      const steps = { key, installs, passed: before?.key === key ? [...before.passed] : [] };
      const keep = () => { state.jobs.inspection = { ...state.jobs.inspection, steps }; save(); };
      if (!steps.passed.includes("copy")) {
        const reuse = before?.installs === installs && INSTALLS.every((id) => before.passed.includes(id));
        if (!reuse) {
          fs.rmSync(copy, { recursive: true, force: true });
          const cloned = await git("clone", "--quiet", "--shared", "--no-checkout", root, copy);
          if (!cloned.ok) throw new Problem("Could not make the separate copy.", tail(cloned.output, 4));
        }
        for (const parts of [...(reuse ? [["fetch", "--quiet", root, "HEAD"]] : []), ["checkout", "--quiet", "--force", "--detach", key], ["clean", "-fdq"]]) {
          const placed = await execute("git", parts, { cwd: copy, env: safe, redact });
          if (!placed.ok) throw new Problem("Could not prepare the separate copy.", tail(placed.output, 4));
        }
        steps.passed = ["copy", ...(reuse ? INSTALLS : [])];
        keep();
      }
      const test = { NODE_ENV: "test", SESSION_SECRET: crypto.randomBytes(32).toString("hex"), DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/maxbooster_test" };
      const npm = (id, title, script, extra = {}) => [id, title, "npm", ["run", script], extra];
      const install = (id, title, folder) => [id, title, "npm", ["ci", ...(folder ? ["--prefix", folder, "--ignore-scripts"] : ["--legacy-peer-deps"]), "--no-audit", "--no-fund"], {}];
      // The whole app, on throwaway databases with no way out to the internet. These
      // refuse to start if any setting could belong to a real account.
      const sealed = { NODE_OPTIONS: undefined };
      const python = path.join(root, "python_runtime"); // prepared packages, not kept in Git
      if (fs.existsSync(python) && !fs.existsSync(path.join(copy, "python_runtime"))) fs.symlinkSync(python, path.join(copy, "python_runtime"));
      // Lanes in one stage run side by side. Each heavy compiler has a lane to
      // itself in turn, so an 8 GB machine is not asked for two at once.
      const stages = [
        [[install("packages", "Install packages")]],
        [[["subsystems", "Install MaxCore and storage packages", process.execPath, ["scripts/reconcile-nested-dependencies.mjs", "--apply", "--online"], {}]],
          [install("dns", "Install address-service packages", "dns-os"), install("tls", "Install certificate-service packages", "tls-proxy")]],
        [[npm("types", "Type check", "check"), npm("names", "Missing-name check", "check:undefined-names")],
          [["style", "Code rules", process.execPath, ["node_modules/eslint/bin/eslint.js", "server/**/*.ts", "shared/**/*.ts", "client/src/**/*.ts", "client/src/**/*.tsx", "--quiet"], {}],
            npm("debt", "Unused and unchecked file check", "check:source-debt"),
            npm("callers", "Every feature asks MaxCore for something it can do", "check:maxcore-callers"),
            ["engine", "MaxCore answers with nothing trained and no trend report", "python3", ["scripts/testing/run-python-suites.py", "--prepare", "--timeout", "600", ...ENGINE_TESTS.flatMap((file) => ["--file", file])], test],
            ["security", "Known security problems in packages", "npm", ["audit", "--omit=dev", "--audit-level=high"], {}],
            npm("tests-contracts", "Tests: core rules", "test:runtime-contracts", test),
            npm("tests-images", "Tests: image safety", "test:sharp-security", test),
            npm("tests-payments", "Tests: payment details", "test:payment-preferences", test),
            npm("tests-recovery", "Tests: storage recovery", "test:storage-recovery", test)]],
        // The largest group gets the whole machine.
        [[["tests-runner", "Tests: the test runner itself", "python3", ["scripts/testing/run-vitest-services.py", "--self-test"], test],
          ["tests-all", "Tests: everything else", "python3", ["scripts/testing/run-vitest-services.py", "--area", "all"], test],
          npm("build", "Production build", "build", { NODE_ENV: "production" })]],
        [[ ["pages", "Every page in a real browser", process.execPath, ["scripts/testing/page80-acceptance.mjs"], sealed],
          ["journeys", "Sign-up, uploads, selling and other customer journeys", process.execPath, ["scripts/testing/integration-browser.mjs"], sealed],
          ["commerce", "Payments, refunds and payouts", "python3", ["scripts/testing/run-commerce.py"], sealed],
          npm("browser", "Studio and media in a real browser", "test:browser", sealed),
          ["load", "Twenty signed-in visitors and the rules for their projects", process.execPath, ["scripts/testing/page80-acceptance.mjs", "--http-load"], sealed],
          // "--steps=1000 ; --ai" are two runs after each other. Without a choice: half of what was measured on 4 cores.
          ...(option("--capacity") ?? "--steps=10000,50000 --must-hold=50000").split(";").map((run, index) => [`capacity${index ? index + 1 : ""}`, `More and more visitors until the machine is full${run.trim() ? ` (${run.trim()})` : ""}`,
            process.execPath, ["scripts/testing/capacity.mjs", ...run.split(" ").filter(Boolean)], sealed]),
          // Last, on its own: the built app with its workers, MaxCore and every background job.
          ["recovery", "The published version heals itself after each part is broken", process.execPath, ["scripts/testing/published-recovery.mjs"], sealed]]],
      ];
      // Chosen steps run again even when they passed, and never count as the full inspection.
      const chosen = option("--steps")?.split(",").flatMap((id) => id === "capacity" ? stages.flat(2).map(([name]) => name).filter((name) => /^capacity\d*$/.test(name)) : [id]);
      if (chosen) {
        const unknown = chosen.filter((id) => !stages.flat(2).some(([name]) => name === id));
        if (unknown.length) throw new Problem(`There is no step called ${unknown.join(", ")}.`);
        steps.passed = steps.passed.filter((id) => !chosen.includes(id));
      }
      const mine = ([id]) => !chosen || INSTALLS.includes(id) || chosen.includes(id);
      const total = stages.flat(2).length;
      const failed = [];
      for (const [stage, lanes] of stages.entries()) {
        await Promise.all(lanes.map(async (lane) => {
          for (const [id, title, command, parts, extra] of lane.filter(mine)) {
            if (steps.passed.includes(id)) { tell(`   ✓ ${title} (done earlier)`); continue; }
            tell(`   … ${title}`);
            const result = await execute(command, parts, { cwd: copy, env: { ...safe, ...extra }, log: logFile(id), redact, timeoutMs: 90 * 60_000 });
            if (result.ok) { steps.passed.push(id); tell(`   ✓ ${title} (${result.seconds}s)`); }
            else {
              tell(`   ✗ ${title}`);
              // The package audit names one advisory per line; six lines once hid three of five.
              failed.push(`${title}:`, ...tail(result.output, id === "security" ? 40 : 6).map((line) => `  ${line}`));
            }
            keep();
            if (stop.requested) return;
          }
        }));
        // Nothing works without its packages, and the last stage opens the built app.
        if (stop.requested || (failed.length && stage < 2) || (stage === 3 && !steps.passed.includes("build"))) break;
      }
      if (failed.length) throw new Problem("The inspection found problems. Claude needs to fix these.", failed);
      if (chosen) throw new Waiting(`${chosen.join(", ")} passed. The full inspection is still to do.`);
      return `${total} checks passed`;
    } },

    { id: "backup", title: "Back up the live database and prove the backup opens", async do() {
      needDatabase();
      const [bytes, tables] = (await sql(`SELECT pg_database_size(current_database()) || '|' || (SELECT count(*) FROM pg_stat_user_tables)`)).split("|").map(Number);
      const folder = path.join(work, "backups");
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      const disk = fs.statfsSync(folder);
      if (disk.bavail * disk.bsize < bytes * 1.5) throw new Problem(`The database is ${(bytes / 2 ** 30).toFixed(1)} GB and there is not enough free space for a backup here. Make a branch in Neon instead and tell Claude.`);
      const file = path.join(folder, `before-update-${new Date(now()).toISOString().replace(/[:.]/g, "-")}.dump`);
      fs.closeSync(fs.openSync(file, "wx", 0o600));
      tell(`   … Copying ${tables} tables (this only reads)`);
      const dumped = await execute("pg_dump", ["--format=custom", "--no-owner", "--no-privileges", "--file", file], { cwd: root, env: postgres(), redact, timeoutMs: 60 * 60_000, onTick: minutes });
      if (!dumped.ok) { fs.rmSync(file, { force: true }); throw new Problem("The backup could not be made.", tail(dumped.output, 5)); }
      const listed = await execute("pg_restore", ["--list", file], { cwd: root, env: cleanEnv(env), redact });
      const expected = listed.output.split("\n").filter((line) => /^\d+; \d+ \d+ TABLE (?!DATA |ATTACH )\S+ \S+/.test(line)).length;
      if (!listed.ok || expected < 1) throw new Problem("The backup file cannot be read.");

      // Practise the rescue: open the backup in a private, throwaway database.
      tell("   … Opening the backup in a throwaway database");
      const trial = fs.mkdtempSync(path.join(os.tmpdir(), "mb-restore-")); // short path for the socket
      const files = fs.mkdtempSync(path.join(work, "restore-")); // the data goes where there is room
      const local = cleanEnv(env, { HOME: trial });
      const server = { ...local, PGHOST: trial, PGUSER: "postgres", PGDATABASE: "postgres" };
      let started = false;
      try {
        for (const [command, parts] of [
          ["initdb", ["-D", path.join(files, "data"), "-U", "postgres", "--auth-local=trust", "--auth-host=reject", "--encoding=UTF8", "--no-locale"]],
          ["pg_ctl", ["-D", path.join(files, "data"), "-w", "-l", path.join(files, "log"), "-o", `-c listen_addresses='' -c unix_socket_directories='${trial}' -c fsync=off`, "start"]],
        ]) {
          const result = await execute(command, parts, { cwd: trial, env: local, redact, timeoutMs: 120_000 });
          if (!result.ok) throw new Problem("Could not start a throwaway database to test the backup.", tail(result.output, 4));
        }
        started = true;
        // Table definitions go through a file so that Neon's private column marker, which
        // ordinary PostgreSQL refuses, can be left out. The data itself is never touched.
        const definitions = path.join(files, "definitions.sql"), plain = ["--no-owner", "--no-privileges"];
        const written = await execute("pg_restore", [...plain, "--section=pre-data", `--file=${definitions}`, file], { cwd: trial, env: local, redact, timeoutMs: 10 * 60_000 });
        if (!written.ok) throw new Problem("The backup's table definitions cannot be read.", tail(written.output, 4));
        fs.writeFileSync(definitions, withoutNeonMarkers(fs.readFileSync(definitions, "utf8")));
        const restored = { output: "" };
        for (const [command, parts] of [
          ["psql", ["-X", "-q", "-f", definitions]],
          ["pg_restore", [...plain, "--section=data", "--dbname=postgres", file]],
          ["pg_restore", [...plain, "--section=post-data", "--dbname=postgres", file]],
        ]) restored.output += (await execute(command, parts, { cwd: trial, env: server, redact, timeoutMs: 60 * 60_000, onTick: minutes })).output;
        fs.mkdirSync(path.dirname(logFile("restore")), { recursive: true });
        fs.writeFileSync(logFile("restore"), restored.output, { mode: 0o600 });
        const opened = Number(await sql("SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')", server));
        // Hosting add-ons can be absent here, so judge by the tables and their data, not the exit code.
        const lost = restored.output.split("\n").filter((line) => /COPY failed|error:.*TABLE DATA/i.test(line));
        if (opened < expected || lost.length) throw new Problem(`The backup opened with ${opened} of ${expected} tables.`, tail(restored.output, 6));
      } finally {
        if (started) await execute("pg_ctl", ["-D", path.join(files, "data"), "-m", "immediate", "stop"], { cwd: trial, env: local });
        for (const folder of [trial, files]) fs.rmSync(folder, { recursive: true, force: true });
      }
      state.backup = { file: path.relative(root, file), at: now(), tables: expected, sha256: await hashFile(file) };
      tell("   This file holds customer data. Download it somewhere safe and never share it.");
      return `${expected} tables saved and opened again: ${state.backup.file}`;
    } },

    { id: "database", title: "Update the database", always: true, async do() {
      needDatabase();
      const drift = async (url) => {
        const result = await execute(process.execPath, ["--import", "tsx", "scripts/check-neon-schema.mjs"], { cwd: root, env: { ...env, NEON_PRIMARY_URL: url }, redact, timeoutMs: 120_000 });
        try { return JSON.parse(result.output.slice(result.output.indexOf("{"))).drift; }
        catch { throw new Problem("The database check could not run.", tail(result.output, 4)); }
      };
      const describe = (list) => list.slice(0, 25).map((item) => {
        const wanted = item.missingTable ? item.table : item.missingColumns[0];
        const files = fs.readdirSync(path.join(root, "migrations")).filter((name) => name.endsWith(".sql")
          && new RegExp(`\\b${wanted}\\b`).test(fs.readFileSync(path.join(root, "migrations", name), "utf8")));
        return `${item.table}: ${item.missingTable ? "whole table" : item.missingColumns.join(", ")} (see ${files.at(-1) ?? "no update file"})`;
      });
      const behind = [];
      for (const [name, url] of databases()) if ((await drift(url)).length) behind.push([name, url]);
      if (behind.length) {
        if (!state.backup || now() - state.backup.at > DAY || !fs.existsSync(path.join(root, state.backup.file))
          || await hashFile(path.join(root, state.backup.file)) !== state.backup.sha256)
          throw new Problem("There is no fresh backup. Run the script with: --redo backup");
        await typed(`These databases need updates: ${behind.map(([name]) => name).join(" and ")}. Next step: apply three tested updates.\nThey only add things, and if any part fails, all of it is undone.`, "UPDATE");
        // Practice first: a surprise there leaves the live database alone.
        for (const [name, url] of behind.toReversed()) {
          const result = await execute("psql", ["-X", "-v", "ON_ERROR_STOP=1", "-1", "-c", "SET LOCAL lock_timeout = '15s'", ...MIGRATIONS.flatMap((file) => ["-f", file])],
            { cwd: root, env: { ...cleanEnv(env), ...postgresEnv(url) }, redact, log: logFile(`database-${name}`), timeoutMs: 15 * 60_000 });
          if (!result.ok) throw new Problem(`The ${name} database update failed and was undone. That database is as it was.`, tail(result.output, 5));
          const missing = await drift(url);
          if (missing.length) throw new Problem(`The three updates worked, but older ones were never applied to the ${name} database. Do not publish yet; send this list to Claude.`, describe(missing));
          tell(`   ✓ ${name} database`);
        }
        return "Updates applied; nothing is missing";
      }
      return "Nothing is missing";
    } },

    { id: "settings", title: "Check the settings and connected services", always: true, async do() {
      await publishPackages();
      const { problems, notes } = reviewSettings(env);
      if (databases().length < 2) problems.push(`NEON_DATABASE_URL ${practiceAddress ? "is the same as NEON_PRIMARY_URL" : "is missing"}, so the practice app would use real customer data. Point it at a separate Neon branch.`);
      // Read-only questions to each service: "is this key valid?" Nothing is created or sent.
      const basic = (user, password) => ({ authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}` });
      const verify = async (name, url, headers, review = () => null) => {
        const reply = await get(url, { headers });
        if (reply.status === 401 || reply.status === 403) problems.push(`${name} refused the saved key${reply.status === 401 ? " (it is wrong, expired or deleted)" : " (it is not allowed to do this)"}.`);
        else if (reply.status !== 200) notes.push(`${name} could not be checked just now (${reply.error ?? `answer ${reply.status}`}).`);
        else { const issue = review(reply.json ?? {}); if (issue) problems.push(issue); else tell(`   ✓ ${name}`); }
      };
      if (env.STRIPE_SECRET_KEY) {
        const headers = basic(env.STRIPE_SECRET_KEY, "");
        await verify("Stripe account", "https://api.stripe.com/v1/account", headers, (account) =>
          account.charges_enabled === false ? "Stripe says this account cannot take payments yet. Finish Stripe's setup steps." : null);
        await verify("Stripe webhook", "https://api.stripe.com/v1/webhook_endpoints?limit=100", headers, (list) => reviewStripeWebhook(list.data ?? [], site));
      }
      if (env.SENDGRID_API_KEY && !env.RESEND_API_KEY) await verify("SendGrid (alerts to you)", "https://api.sendgrid.com/v3/scopes", { authorization: `Bearer ${env.SENDGRID_API_KEY}` },
        (reply) => reply.scopes?.includes("mail.send") ? null : "SendGrid's key is not allowed to send email.");
      if (env.RESEND_API_KEY) {
        const reply = await get("https://api.resend.com/domains", { headers: { authorization: `Bearer ${env.RESEND_API_KEY}` } });
        const issue = reviewResend(reply, env.RESEND_FROM_EMAIL || env.SENDGRID_FROM_EMAIL);
        if (issue) problems.push(issue); else tell("   ✓ Resend email");
      }
      for (const [host, names] of namedHosts(env, site))
        if (!(await get(`https://${host}/`)).status) problems.push(`${names.join(", ")} ${names.length > 1 ? "name" : "names"} ${host}, which does not answer. Remove ${names.length > 1 ? "them" : "it"} until that address works.`);
      // The built-in DNS system: artists are sent to the store domain's own nameservers.
      const stores = storeDomain(env);
      notes.push(...reviewStoreDomainSettings(env));
      if (stores) {
        // The app sends an artist's own domain to those nameservers only when it has an address to point domains at.
        if (!machineAddress(env)) {
          notes.push("Connecting an artist's own domain is off: DNS_SERVER_IP (the address such a domain is pointed at: the one Replit shows under Publishing → Domains, or your own proxy machine) is not set. Store links still work.");
        } else {
          const issue = reviewStoreNameservers(stores, await get(`https://dns.google/resolve?name=${encodeURIComponent(stores)}&type=NS`), env);
          if (!issue) tell("   ✓ Store domain nameservers");
          // Nobody but the administrator can follow those steps yet; it must be right before customers can.
          else if (privateMode(env)) notes.push(`${issue} Do this before you open the app to the public.`);
          else problems.push(`${issue} Until then, remove DNS_SERVER_IP.`);
        }
        // Store addresses: said, never a stop. The app hands one out only while it answers.
        const unreached = reviewStoreAddresses(stores, await get(`https://${STORE_ADDRESS_CHECK.label}.${stores}${STORE_ADDRESS_CHECK.path}`));
        if (unreached) notes.push(unreached);
        else tell(`   ✓ Store addresses (name.${stores}) reach the app`);
      }
      if (env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN) await verify("Twilio text messages", `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(env.TWILIO_ACCOUNT_SID)}.json`,
        basic(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN), (account) => account.status === "active" ? null : "The Twilio account is not active.");
      notes.forEach((note) => tell(`   • ${note}`));
      if (problems.length) throw new Problem("Fix these in Replit Secrets, and in Publishing → Adjust settings → Production app secrets.", problems);
      return "Settings here look right. The published app keeps its own copy, so make sure they match";
    } },

    { id: "publish", title: "Publish the checked version", key: commit, async do(key) {
      if (state.jobs.inspection?.key !== key || state.jobs.inspection.status !== "done") throw new Problem("This exact version has not passed the inspection yet.");
      const saved = await git("ls-remote", "origin", "refs/heads/main");
      // Replit cannot read a private repository unless the two accounts are linked. That is
      // no reason to stop: what goes live is this checked copy, not the one on GitHub.
      if (!saved.ok) tell("   • Replit cannot see GitHub, so make sure this version is saved there too.");
      else if (saved.output.split(/\s/)[0] !== key) {
        await typed("This checked version is not on GitHub's main branch yet. Next step: send it there.", "SAVE");
        const pushed = await git("push", "origin", `${key}:refs/heads/main`);
        if (!pushed.ok) throw new Problem("GitHub did not accept it. Nothing was overwritten.", tail(pushed.output, 4));
      }
      await publishPackages();
      const began = now();
      const answer = (await question("Now put it live:\n  1. Open Publishing in Replit.\n  2. Choose Reserved VM and web server, and check the price.\n  3. Click Publish.\nType PUBLISHED once you have clicked it, or press Enter to do it later."));
      if (answer !== "PUBLISHED") throw new Waiting("Publish when you are ready, then run the script again.");
      tell("   … Waiting for the new version to appear (up to 90 minutes)");
      for (let tries = 0; now() - began < 90 * 60_000; tries++) {
        const version = await get(`${site}/api/version`);
        const marker = await get(`${site}/api/scim/v2/launch-check/Users`);
        const started = Date.parse(version.json?.buildTimestamp ?? "");
        // The restart time shows it is a new start; the marker exists only in this version's code.
        if (started > began - 5 * 60_000 && marker.status === 401 && /scim\+json/.test(marker.headers.get("content-type") ?? "")) {
          state.firstHealthy = null;
          return `Live since ${new Date(started).toISOString()}`;
        }
        if (tries % 10 === 9) minutes(Math.round((now() - began) / 60_000));
        await wait(30_000);
      }
      throw new Problem("The new version did not appear. Look at the red lines in Replit's Publishing log and send them to Claude.");
    } },

    { id: "live", title: "Check the live app", always: true, async do() {
      const problems = [];
      const page = await get(`${site}/`);
      if (page.status !== 200 || !/<div id="root"/.test(page.text)) problems.push(`The home page did not load (${page.error ?? page.status}).`);
      for (const [name, wanted] of [["strict-transport-security", /max-age=\d{7,}/], ["x-content-type-options", /nosniff/], ["content-security-policy", /./]])
        if (!wanted.test(page.headers.get(name) ?? "")) problems.push(`The safety header ${name} is missing.`);
      const plain = site.startsWith("https:") && await get(site.replace(/^https:/, "http:"));
      if (plain && plain.status === 200) problems.push("The app answers without the secure padlock (http).");
      const health = await get(`${site}/api/health`);
      if (health.status !== 200) problems.push(`The health check failed (${health.error ?? health.status}).`);
      const ready = await get(`${site}/api/ready`);
      if (ready.status !== 200) {
        const parts = (ready.json?.subsystems ?? []).filter((item) => !["ok", "unknown"].includes(item.status)).map((item) => `${item.name} is ${item.status}`);
        problems.push(`The app says it is not ready: ${parts.join(", ") || ready.error || `answer ${ready.status}`}.`);
      }
      const news = await get(`${site}/api/health/awareness/ready`);
      if (news.status !== 200) problems.push("The live industry news feeds are not working.");
      for (const route of ["/api/storage/quota", "/api/maxcore/status", "/api/scim/v2/launch-check/Users"]) {
        const reply = await get(`${site}${route}`);
        if (![401, 403].includes(reply.status)) problems.push(`${route} should refuse visitors who are not signed in, but answered ${reply.status || reply.error}.`);
      }
      const slow = [page, health].filter((reply) => reply.ms > 5000).length;
      if (slow) tell(`   • ${slow} page(s) took more than 5 seconds.`);
      if (problems.length) { state.firstHealthy = null; throw new Problem("The live app has problems.", problems); }
      state.firstHealthy ??= now();
      return "Home page, health, feeds and sign-in protection all work";
    } },

    { id: "services", title: "Try payments, songs, emails and posts", async do() {
      await noWaitingPosts();
      return walk("services", [
      ["Payment", "Use the practice app (click Run in Replit), not the live one. It uses Stripe's test keys, so no real money moves.\nSubscribe with card 4242 4242 4242 4242, any future date and any 3 digits. The plan should switch on."],
      ["Cancel", "In the practice app, cancel that plan. It should show as cancelled."],
      ["Song", "Set TOOLOST_ENVIRONMENT to sandbox in Replit Secrets (not Production app secrets) and restart the practice app.\nConnect the Too Lost sandbox account and send one made-up song. It should appear in Too Lost."],
      ["Email", "Sign up with a new email address, then use \"forgot password\". Both emails should reach the inbox, not spam."],
      ["Post", "Connect a social account you own and post \"test\". It should appear once, and only once. It is a real post, so delete it after."],
      ["Text", "Ask for a code on your own phone. It should arrive and work."],
      ["Alert", "Ask Claude how to trigger one test warning. The email should reach the address in ALERT_EMAIL_RECIPIENTS."],
      ]);
    } },

    { id: "screens", title: "Click through the main screens", async do() { await noWaitingPosts(); return walk("screens", ["computer", "phone"].flatMap((device) => [
      ["sign-in", "Sign up, sign out and sign back in."],
      ["release", "Upload a song and prepare it for release."],
      ["studio", "In the Studio, record something, change it, undo it, save it and open it again."],
      ["generate", "Make a melody, a beat and a caption."],
      ["schedule", "Schedule one social post, then several together. These are real posts, so delete them after."],
      ["royalties", "Upload a royalty statement. The totals should match."],
      ["beats", "Put a beat up for sale and buy it from a second account with the test card."],
      ["workspace", "Create a workspace, invite someone, and send a release for approval. It must refuse to go out until approved."],
      ["privacy", "Open a private file's link from a second account. It must refuse."],
    ].map(([id, text]) => [`${device} ${id}`, `On a ${device}, in the practice app: ${text}`]))); } },

    { id: "learning", title: "Confirm the app updates itself", async do() {
      needDatabase();
      const [good, bad, last] = (await sql(`SELECT count(*) FILTER (WHERE metadata->>'status' = 'completed') || '|' || count(*) FILTER (WHERE metadata->>'status' = 'failed')
        || '|' || coalesce(max(message) FILTER (WHERE metadata->>'status' = 'failed'), '') FROM system_logs
        WHERE service = 'optimization' AND metadata->>'taskType' = 'autonomous_update_cycle' AND "timestamp" > now() - interval '24 hours'`)).split("|");
      if (Number(good) < 2) {
        if (Number(bad)) throw new Problem("The self-update cycle is failing.", [last]);
        throw new Waiting(`${good} of 2 self-update cycles finished in the last day. They run every hour, so come back in two hours.`);
      }
      await walk("learning", [["Training", "In the live app, sign in as admin, open /admin/training and click Start Training. Wait until it stops. It should say completed."]]);
      return `${good} cycles finished in the last day, and training completed`;
    } },

    { id: "passwords", title: "Decide about the exposed passwords", async do() {
      const old = new Set();
      for (const file of ["external/maxcore/.replit", "external/pdim/.replit"])
        if (fs.existsSync(path.join(root, file)))
          for (const match of fs.readFileSync(path.join(root, file), "utf8").matchAll(/^\s*\w*TOKEN\w*\s*=\s*"([^"]{8,})"/gm)) old.add(match[1]);
      const used = Object.keys(env).filter((name) => old.has(env[name]));
      if (used.length) tell(`   • Still using a value that was public: ${used.join(", ")}`);
      const reply = await question("Some passwords were visible while the project was public. The guide's job 9 explains how to replace them.\nType REPLACED if you replaced them, or KEEP if you accept the risk.");
      if (reply === "REPLACED" && used.length) throw new Problem(`These still hold the old value here: ${used.join(", ")}.`);
      if (!["REPLACED", "KEEP"].includes(reply)) throw new Waiting("Decide when you are ready.");
      return reply === "KEEP" ? "The owner chose to keep them" : "Replaced";
    } },

    { id: "soak", title: "Stay healthy for 24 hours", always: true, async do() {
      if (!state.firstHealthy) throw new Waiting("The live app must pass its check first.");
      const hours = (now() - state.firstHealthy) / 3_600_000;
      if (hours < 24) throw new Waiting(`Healthy for ${hours.toFixed(1)} hours. Run the script again after ${new Date(state.firstHealthy + DAY).toLocaleString()}.`);
      return `Passed at both ends of ${Math.round(hours)} hours`;
    } },

    { id: "types", title: "Switch type checking back on where it already passes", optional: true, async do() {
      const copy = path.join(home, `copy-${crypto.createHash("sha256").update(root).digest("hex").slice(0, 8)}`);
      if (state.jobs.inspection?.status !== "done" || !fs.existsSync(copy)) throw new Waiting("This follows a passed inspection.");
      const safe = cleanEnv(env, { HOME: path.join(home, "home"), CI: "1", NODE_OPTIONS: "--max-old-space-size=6144" });
      const files = JSON.parse(fs.readFileSync(path.join(copy, "scripts/source-debt.json"), "utf8")).unchecked;
      const compile = async () => {
        let output = "";
        for (const project of ["server", "client"]) {
          tell(`   … Type checking the ${project}`);
          const result = await execute(process.execPath, ["--max-old-space-size=6144", "node_modules/typescript/bin/tsc", "-p", `tsconfig.${project}.json`, "--pretty", "false"], { cwd: copy, env: safe, redact, onTick: minutes });
          if (!result.ok && !/error TS\d+/.test(result.output)) throw new Problem("The type checker could not run.", tail(result.output, 4));
          output += result.output;
        }
        return output;
      };
      const { unlocked, stillOff } = await unlockTypes({ root: copy, files, compile });
      if (!unlocked.length) return `None can be switched on yet; ${stillOff.length} need real fixes`;
      const update = await execute(process.execPath, ["scripts/check-source-debt.mjs", "--update"], { cwd: copy, env: safe, redact });
      // Only the switched files and the ledger. The copy also holds what the inspection built and wrote (dist, reports): megabytes
      // that are no part of this change, and enough to push the first files of the patch out of the kept output.
      const changed = ["scripts/source-debt.json", ...unlocked];
      const patch = await execute("git", ["diff", "--binary", "--", ...changed], { cwd: copy, env: safe });
      const named = [...patch.output.matchAll(/^diff --git a\/(.+?) b\//gm)].map((match) => match[1]);
      const lost = changed.filter((name) => !named.includes(name));
      if (!update.ok || !patch.ok || lost.length) throw new Problem("The result could not be saved.", [...tail(update.output, 4), ...lost.slice(0, 6).map((name) => `not in the patch: ${name}`)]);
      const file = path.join(work, "type-checks.patch");
      fs.writeFileSync(file, patch.output);
      // The same change as a list, for whoever cannot take the patch: remove the switch from each of these files.
      fs.writeFileSync(path.join(work, "type-checks.files.txt"), `${unlocked.join("\n")}\n`);
      await execute("git", ["checkout", "--quiet", "--", "."], { cwd: copy, env: safe });
      return `${unlocked.length} files can be checked again and ${stillOff.length} need fixes. Send Claude ${path.relative(root, file)}`;
    } },
  ];

  // ── Running them ──────────────────────────────────────────────────────────
  const option = (name) => { const at = args.indexOf(name); return at < 0 ? null : args[at + 1] ?? ""; };
  const known = (id) => { if (!jobs.some((job) => job.id === id)) throw new Error(`There is no job called "${id}". Use --status to see the names.`); return id; };
  const required = jobs.filter((job) => !job.optional);
  const mark = { done: "✓", failed: "✗", waiting: "…" };
  const report = () => {
    const lines = ["# Max Booster launch report", "", `Updated ${new Date(now()).toISOString()}. Website: ${site}`, ""];
    for (const job of jobs) {
      const record = state.jobs[job.id];
      lines.push(`- ${mark[record?.status] ?? "○"} **${job.title}** (${job.id})${record?.note ? `: ${record.note}` : ""}`, ...(record?.details ?? []).map((line) => `  - ${line}`));
    }
    const ready = required.every((job) => state.jobs[job.id]?.status === "done");
    lines.push("", ready ? "**READY TO LAUNCH.** Every required check passed." : "**NOT READY.** Finish the items without a tick.");
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, "report.md"), redact(lines.join("\n") + "\n"), { mode: 0o600 });
    return ready;
  };
  const status = () => {
    for (const job of jobs) tell(` ${mark[state.jobs[job.id]?.status] ?? "○"} ${job.id.padEnd(11)} ${job.title}${job.optional ? " (after launch)" : ""}`);
    return report();
  };
  const attempt = async (job) => {
    const key = job.key ? await job.key() : undefined;
    const before = state.jobs[job.id];
    if (!job.always && before?.status === "done" && before.key === key) { tell(` ✓ ${job.title} (done)`); return "done"; }
    tell(`\n▶ ${job.title}`);
    let record;
    try { record = { status: "done", note: redact(await job.do(key)) }; }
    catch (error) {
      if (stop.requested) record = { status: "waiting", note: "You stopped it. Finished parts are saved." };
      else if (error instanceof Waiting) record = { status: "waiting", note: redact(error.message) };
      else record = { status: "failed", note: redact(error instanceof Problem ? error.message : `Unexpected problem: ${error.message}`), details: (error.details ?? []).map(redact) };
    }
    state.jobs[job.id] = { ...(state.jobs[job.id]?.steps && { steps: state.jobs[job.id].steps }), ...record, key, at: new Date(now()).toISOString() };
    save();
    tell(` ${mark[record.status]} ${record.note}`);
    record.details?.forEach((line) => tell(`     ${line}`));
    return record.status;
  };

  if (args.includes("--status")) return status() ? 0 : 2;
  if (option("--redo") !== null) {
    const id = known(option("--redo"));
    delete state.jobs[id]; delete state.answers[id]; save();
  }
  let outcome = "done";
  if (option("--only") !== null) outcome = await attempt(jobs.find((job) => job.id === known(option("--only"))));
  else {
    // A fault stops everything after it. Waiting on a person does not, once the app is live.
    const mayWait = new Set(["services", "screens", "learning", "passwords", "soak"]);
    for (const job of required) {
      const result = await attempt(job);
      if (result === "done") continue;
      if (outcome !== "failed") outcome = result;
      if (stop.requested || !mayWait.has(job.id)) break;
    }
  }
  const ready = report();
  tell(ready ? "\nREADY TO LAUNCH. Every required check passed." : outcome === "failed"
    ? "\nStopped at a problem. Send Claude the file .local/launch/report.md (it holds no passwords), then run this again."
    : "\nNot finished yet. Your progress is saved; run the same command to carry on.");
  return ready ? 0 : outcome === "failed" ? 1 : 2;
}

/** Drops Neon's own per-column marker statements from table definitions. */
export const withoutNeonMarkers = (definitions) =>
  definitions.replace(/^ALTER TABLE (?:ONLY )?\S.* ALTER COLUMN \S.* SET \(pg_attver=\d+\);\n/gm, "");

async function hashFile(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const lock = path.join(HERE, ".local/launch/running");
  // One prompt at a time: outside a question, Ctrl+C must reach the running step.
  const talk = async (text) => {
    const line = readline.createInterface({ input: process.stdin, output: process.stdout });
    const cancel = new AbortController();
    line.on("SIGINT", () => { stop.requested = true; cancel.abort(); });
    try { return await line.question(text, { signal: cancel.signal }); }
    catch (error) { if (cancel.signal.aborted) return ""; throw error; }
    finally { line.close(); }
  };
  try {
    if (args.includes("--help")) { console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").match(/\/\*\*([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, "")); process.exit(0); }
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    if (!args.includes("--status")) {
      try { fs.writeFileSync(lock, String(process.pid), { flag: "wx" }); } catch {
        // A note left by a run the machine cut off is not a running autopilot, even
        // when its process number has since been given to something else.
        const other = Number(fs.readFileSync(lock, "utf8"));
        if (autopilotRunning(other)) throw new Error("The autopilot is already running in another Shell.");
        fs.writeFileSync(lock, String(process.pid));
      }
      process.on("exit", () => { try { if (fs.readFileSync(lock, "utf8") === String(process.pid)) fs.rmSync(lock); } catch { /* gone */ } });
    }
    process.exitCode = await autopilot({ args, ask: process.stdin.isTTY ? talk : undefined });
  } catch (error) { console.error(redactor(process.env)(error.message)); process.exitCode = 1; }
}
