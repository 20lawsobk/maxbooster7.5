import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

// agent:false closes the connection after the response so the stub's graceful
// shutdown is not held open by a keep-alive socket.
function probe(port) {
  return new Promise((resolve) => {
    const request = http.get({ host: "127.0.0.1", port, path: "/", agent: false, timeout: 500 }, (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode));
    });
    request.once("timeout", () => { request.destroy(); resolve(null); });
    request.once("error", () => resolve(null));
  });
}

async function waitFor(predicate, timeoutMs, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

test("start.sh binds the public port before the slow media-tool resolver and releases it on a FATAL exit", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "start-liveness-order-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(path.join(root, ".node_bin"), { recursive: true });
  await mkdir(path.join(root, "dist/deployment"), { recursive: true });
  await symlink(process.execPath, path.join(root, ".node_bin/node"));
  await copyFile(path.join(sourceRoot, "start.sh"), path.join(root, "start.sh"));
  await copyFile(path.join(sourceRoot, "scripts/port-contract.sh"), path.join(root, "dist/deployment/port-contract.sh"));
  await copyFile(path.join(sourceRoot, "scripts/boot-stub-server.mjs"), path.join(root, "dist/deployment/boot-stub-server.mjs"));
  await writeFile(path.join(root, "dist/deployment/check-port-contract.mjs"), "process.exit(0);\n");
  await writeFile(path.join(root, "dist/deployment/executive.mjs"), "process.exit(0);\n");
  // Stand-in for a cold Nix-store ffmpeg execution: slow, then unavailable.
  await writeFile(
    path.join(root, "dist/deployment/ffmpeg-path.sh"),
    "resolve_ffmpeg() { sleep 4; return 1; }\n",
  );

  const port = await freePort();
  let output = "";
  const child = spawn("bash", [path.join(root, "start.sh")], {
    cwd: root,
    env: { ...process.env, PORT: String(port), MAXBOOSTER_DEV_PORTS: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  t.after(() => child.kill("SIGKILL"));

  const startedAt = Date.now();
  const status = await waitFor(() => probe(port), 2500);
  const elapsed = Date.now() - startedAt;
  assert.equal(status, 200, `stub did not answer while the media resolver was still running\n${output}`);
  assert.ok(elapsed < 3000, `stub answered after ${elapsed} ms, which overlaps the 4 s resolver\n${output}`);
  assert.equal(child.exitCode, null, "start.sh must still be inside the media resolver when the stub answers");

  const result = await exited;
  assert.equal(result.code, 1, `expected the FATAL media-tool exit\n${output}`);
  assert.match(output, /FATAL: required FFmpeg\/ffprobe tools are unavailable/);

  const released = await waitFor(async () => (await probe(port)) === null, 4000);
  assert.ok(released, `the stub still held port ${port} after start.sh exited\n${output}`);
});
