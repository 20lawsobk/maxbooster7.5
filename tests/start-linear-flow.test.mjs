// Behavioural contract for the linear start.sh: liveness first, five capsule
// restores in parallel, fail-fast on one failed restore, port handoff to the
// cluster, graceful stop on SIGTERM, and the --skip-restore mode used by
// `npm start`. Everything runs in a disposable fixture with fake capsules.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const fakeRestore = `
import fs from "node:fs";
const [capsule, manifest, target, sentinel] = process.argv.slice(2);
const log = (event) => fs.appendFileSync("restore.log", JSON.stringify({event, target, at: Date.now()}) + "\\n");
log("start");
await new Promise(resolve => setTimeout(resolve, Number(process.env.FAKE_RESTORE_MS ?? 1200)));
if (process.env.FAKE_RESTORE_FAIL === target) {
  console.error("fake restore failed for " + target);
  process.exit(7);
}
if (process.env.FAKE_RESTORE_HANG === target) setInterval(() => {}, 1000), await new Promise(() => {});
fs.writeFileSync(sentinel, "restored");
log("end");
`;

const fakeRuntimeData = `
import fs from "node:fs";
fs.appendFileSync("restore.log", JSON.stringify({event: "data", target: "runtime-data", at: Date.now()}) + "\\n");
`;

const fakeCluster = `
import http from "node:http";
import fs from "node:fs";
const server = http.createServer((request, response) => {
  if (request.url === "/api/ready") {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({status: "ok", unifiedAwareness: {ready: true}}));
  } else response.end("cluster");
});
server.listen(Number(process.env.PORT), "127.0.0.1", () => {
  fs.appendFileSync("restore.log", JSON.stringify({event: "cluster", target: "cluster", at: Date.now()}) + "\\n");
  console.log("fake-cluster listening");
});
server.on("error", (error) => { console.error("fake-cluster bind failed: " + error.code); process.exit(9); });
process.on("SIGTERM", () => {
  console.log("fake-cluster draining");
  server.close();
  setTimeout(() => { console.log("fake-cluster drained"); process.exit(0); }, 800);
});
`;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function get(port, urlPath = "/") {
  return new Promise((resolve) => {
    const request = http.get({ host: "127.0.0.1", port, path: urlPath, agent: false, timeout: 500 }, (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode));
    });
    request.once("timeout", () => { request.destroy(); resolve(null); });
    request.once("error", () => resolve(null));
  });
}

async function waitFor(predicate, timeoutMs, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function fixture(t, { runtimeData = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "start-linear-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const deployment = path.join(root, "dist/deployment");
  fs.mkdirSync(deployment, { recursive: true });
  fs.mkdirSync(path.join(root, ".node_bin"));
  fs.symlinkSync(process.execPath, path.join(root, ".node_bin/node"));
  fs.copyFileSync(path.join(sourceRoot, "start.sh"), path.join(root, "start.sh"));
  fs.copyFileSync(path.join(sourceRoot, "scripts/port-contract.sh"), path.join(deployment, "port-contract.sh"));
  fs.copyFileSync(path.join(sourceRoot, "scripts/boot-stub-server.mjs"), path.join(deployment, "boot-stub-server.mjs"));
  fs.copyFileSync(path.join(sourceRoot, "script/deployment/capacity.mjs"), path.join(deployment, "capacity.mjs"));
  fs.writeFileSync(path.join(deployment, "ffmpeg-path.sh"),
    "resolve_ffmpeg() { FFMPEG_BIN=/fake/ffmpeg; FFPROBE_PATH=/fake/ffprobe; return 0; }\n");
  fs.writeFileSync(path.join(deployment, "check-port-contract.mjs"), "process.exit(0);\n");
  fs.writeFileSync(path.join(deployment, "restore-one.mjs"), fakeRestore);
  if (runtimeData) {
    fs.writeFileSync(path.join(deployment, "runtime-data-required"), "required\n");
    fs.writeFileSync(path.join(deployment, "restore-runtime-data.mjs"), fakeRuntimeData);
  }
  fs.writeFileSync(path.join(root, "dist/cluster.mjs"), fakeCluster);

  // The legacy AI sidecar is on by contract and needs a Python: a fake that
  // records its pid and idles, so the test can prove it is stopped.
  fs.mkdirSync(path.join(root, "python_runtime/bin"), { recursive: true });
  fs.writeFileSync(path.join(root, "python_runtime/bin/python3"),
    `#!/bin/bash\nif [ "$1" = --version ]; then echo "Python 3.12.0"; exit 0; fi\necho $$ > "${root}/sidecar.pid"\nexec sleep 300\n`,
    { mode: 0o755 });
  fs.mkdirSync(path.join(root, "server/services"), { recursive: true });
  fs.writeFileSync(path.join(root, "server/services/ai_content_sidecar.py"), "");
  return root;
}

function run(root, port, { args = [], env = {} } = {}) {
  let output = "";
  const child = spawn("bash", [path.join(root, "start.sh"), ...args], {
    cwd: root,
    env: { ...process.env, PORT: String(port), MAXBOOSTER_DEV_PORTS: "0", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  return { child, exited, output: () => output };
}

function events(root) {
  const file = path.join(root, "restore.log");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("start.sh serves liveness first, restores all five capsules in parallel, hands the port to the cluster and stops it gracefully", async (t) => {
  const root = fixture(t, { runtimeData: true });
  const port = await freePort();
  const { child, exited, output } = run(root, port);
  t.after(() => child.kill("SIGKILL"));

  // Liveness answers while the restores are still running.
  assert.equal(await waitFor(() => get(port), 3000), 200, `stub did not answer\n${output()}`);
  assert.equal(events(root).some((e) => e.event === "end"), false, "stub must answer before any restore finishes");

  assert.ok(await waitFor(() => events(root).some((e) => e.event === "cluster"), 15000),
    `cluster never started\n${output()}`);
  const log = events(root);

  // Five distinct capsules, all started before any finished.
  const starts = log.filter((e) => e.event === "start");
  const ends = log.filter((e) => e.event === "end");
  assert.deepEqual(starts.map((e) => e.target).sort(),
    [".", "external/maxcore", "external/pdim", "node_modules", "python_runtime"]);
  assert.equal(ends.length, 5);
  assert.ok(Math.max(...starts.map((e) => e.at)) < Math.min(...ends.map((e) => e.at)),
    "restores must overlap, not run one after another");

  // Runtime data follows the node_modules restore; the cluster follows everything.
  const nodeEnd = ends.find((e) => e.target === "node_modules").at;
  const data = log.find((e) => e.event === "data");
  assert.ok(data && data.at >= nodeEnd, "runtime data must be restored after node_modules");
  const cluster = log.find((e) => e.event === "cluster");
  assert.ok(cluster.at >= Math.max(...ends.map((e) => e.at), data.at), "cluster must start after every restore");
  assert.match(output(), /boot-stub liveness server stopped/);

  // The cluster owns the port now, and readiness is reported separately.
  assert.equal(await get(port, "/api/ready"), 200);
  assert.ok(await waitFor(() => /application ready/.test(output()), 8000), output());

  const sidecarPid = Number(fs.readFileSync(path.join(root, "sidecar.pid"), "utf8"));
  assert.ok(alive(sidecarPid), "legacy AI sidecar should be running");

  child.kill("SIGTERM");
  const result = await exited;
  assert.equal(result.code, 143, output());
  assert.match(output(), /fake-cluster draining/);
  assert.match(output(), /fake-cluster drained/, "the cluster must finish its drain before start.sh exits");
  assert.equal(await waitFor(() => !alive(sidecarPid), 3000), true, "sidecar must be stopped with the cluster");
  assert.equal(await get(port), null, "nothing may keep the port after shutdown");
});

test("start.sh stops the other restores, releases the stub and never starts the cluster when one restore fails", async (t) => {
  const root = fixture(t);
  const port = await freePort();
  const { child, exited, output } = run(root, port, {
    env: { FAKE_RESTORE_FAIL: "python_runtime", FAKE_RESTORE_MS: "300" },
  });
  t.after(() => child.kill("SIGKILL"));

  const result = await exited;
  assert.equal(result.code, 1, output());
  assert.match(output(), /fake restore failed for python_runtime/);
  assert.match(output(), /FATAL: capsule restore failed/);
  assert.equal(events(root).some((e) => e.event === "cluster"), false, "cluster must not start");
  assert.equal(await get(port), null, "the liveness stub must not outlive a failed start");
});

test("start.sh fails when the restores exceed the time limit and stops the hung restore", async (t) => {
  const root = fixture(t);
  const port = await freePort();
  const { child, exited, output } = run(root, port, {
    env: { FAKE_RESTORE_HANG: "external/pdim", FAKE_RESTORE_MS: "100", DEPLOY_RESTORE_TIMEOUT_SECONDS: "2" },
  });
  t.after(() => child.kill("SIGKILL"));

  const result = await exited;
  assert.equal(result.code, 1, output());
  assert.match(output(), /FATAL: capsule restore exceeded 2s/);
  assert.equal(events(root).some((e) => e.event === "cluster"), false);
  assert.equal(await get(port), null);
});

test("start.sh --skip-restore runs the cluster without a stub or any restore", async (t) => {
  const root = fixture(t);
  fs.rmSync(path.join(root, "dist/deployment/restore-one.mjs"));
  const port = await freePort();
  const { child, exited, output } = run(root, port, {
    args: ["--skip-restore"],
    env: {
      DEPLOY_NODE_BIN: process.execPath,
      // The caller (scripts/start-production.mjs) sources the port contract.
      BOOSTERSTATE_SIDECAR_PORT: String(await freePort()),
      VIDEO_DIFFUSION_PORT: String(await freePort()),
      PYTHON_AI_PORT: String(await freePort()),
      ENABLE_LEGACY_AI_SIDECAR: "0",
    },
  });
  t.after(() => child.kill("SIGKILL"));

  assert.ok(await waitFor(() => events(root).some((e) => e.event === "cluster"), 8000), output());
  assert.doesNotMatch(output(), /boot-stub|restoring capsules/);
  child.kill("SIGTERM");
  assert.equal((await exited).code, 143, output());
});

test("start.sh --skip-restore requires the Node executable from the caller", async (t) => {
  const root = fixture(t);
  const { exited, output } = run(root, await freePort(), { args: ["--skip-restore"] });
  const result = await exited;
  assert.notEqual(result.code, 0);
  assert.match(output(), /requires DEPLOY_NODE_BIN/);
});
