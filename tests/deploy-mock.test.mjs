// Contract tests for the simple deployment scripts in deploy/. No network, no
// install, no real app: start.sh runs against a throwaway tree with a fake node.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const deployDir = path.join(repo, "deploy");

function requiredArtifacts() {
  return fs.readFileSync(path.join(deployDir, "required-artifacts.txt"), "utf8")
    .split("\n").filter((line) => line && !line.startsWith("#"));
}

/** A tree shaped like a built image whose `node` just prints its environment. */
function fakeImage({ withArtifacts = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-mock-"));
  fs.cpSync(deployDir, path.join(root, "deploy"), { recursive: true });
  if (withArtifacts) {
    for (const artifact of requiredArtifacts()) {
      const target = path.join(root, artifact);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "x\n");
    }
  }
  const bin = path.join(root, "fake-bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "node"),
    "#!/bin/sh\necho \"ARGS=$*\"\nenv | sort\n", { mode: 0o755 });
  return { root, bin };
}

function runStart({ root, bin }, env = {}) {
  return spawnSync("bash", [path.join(root, "deploy/start.sh")], {
    encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, ...env },
  });
}

const goodEnv = { SESSION_SECRET: "s".repeat(32), NEON_DATABASE_URL: "postgres://example" };

test("every deploy script parses", () => {
  for (const name of ["build.sh", "start.sh", "check-artifacts.sh", "mock-vm.sh"]) {
    const result = spawnSync("bash", ["-n", path.join(deployDir, name)], { encoding: "utf8" });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
  }
});

test("no deploy script hides failures with '|| true'", () => {
  for (const name of ["build.sh", "start.sh", "check-artifacts.sh", "mock-vm.sh"]) {
    const text = fs.readFileSync(path.join(deployDir, name), "utf8");
    assert.doesNotMatch(text, /\|\|\s*true\b/, name);
  }
});

test("start.sh runs production mode with every port and mode defaulted", () => {
  const image = fakeImage();
  const result = runStart(image, goodEnv);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^ARGS=dist\/cluster\.mjs$/m);
  const expected = {
    NODE_ENV: "production", PORT: "5000", MAXCORE_LOCAL: "1", PDIM_FORCE_REMOTE: "0",
    MAXCORE_LOCAL_PORT: "8090", MODEL_API_PORT: "9878", MODEL_API_HEALTH_PORT: "9879",
    LOCAL_PDIM_PORT: "5556", BOOSTERSTATE_SIDECAR_PORT: "9877", DNS_AUTHORITY_PORT: "1053",
    DNS_API_PORT: "8080", DNS_NODE_LOCAL: "1", DNS_NODE_LOCAL_PORT: "5353",
    DNS_NODE_LOCAL_HEALTH_PORT: "5380", MAXCORE_SERVING_RELEASE: "live-awareness",
    STRIPE_ALLOW_CATALOG_PROVISIONING: "0",
  };
  for (const [name, value] of Object.entries(expected)) {
    assert.match(result.stdout, new RegExp(`^${name}=${value}$`, "m"), name);
  }
});

test("the internal ports are distinct and the DNS authority port is unprivileged", () => {
  const text = fs.readFileSync(path.join(deployDir, "start.sh"), "utf8");
  const ports = [...text.matchAll(/^\s+([A-Z_]*PORT)=(\d+)$/gm)].map((m) => [m[1], Number(m[2])]);
  assert.ok(ports.length >= 8);
  assert.equal(new Set(ports.map(([, port]) => port)).size, ports.length, "ports must be distinct");
  for (const [name, port] of ports) assert.ok(port >= 1024, `${name} must be unprivileged`);
});

test("start.sh keeps values the platform or secrets already provide", () => {
  const result = runStart(fakeImage(), { ...goodEnv, PORT: "8123", NODE_ENV: "development" });
  assert.match(result.stdout, /^PORT=8123$/m);
  assert.match(result.stdout, /^NODE_ENV=production$/m, "production mode is not overridable by the environment");
});

test("start.sh refuses to boot with missing build output", () => {
  const result = runStart(fakeImage({ withArtifacts: false }), goodEnv);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /missing or empty build artifact/);
  assert.match(result.stderr, /build output is incomplete/);
  assert.doesNotMatch(result.stdout, /ARGS=/, "node must not start");
});

test("start.sh refuses an empty artifact", () => {
  const image = fakeImage();
  fs.writeFileSync(path.join(image.root, "dist/cluster.mjs"), "");
  const result = runStart(image, goodEnv);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /dist\/cluster\.mjs/);
});

test("start.sh refuses to boot without a session secret or a database", () => {
  const noSecret = runStart(fakeImage(), { NEON_DATABASE_URL: "postgres://example" });
  assert.notEqual(noSecret.status, 0);
  assert.match(noSecret.stderr, /SESSION_SECRET/);
  const noDatabase = runStart(fakeImage(), { SESSION_SECRET: "s".repeat(32) });
  assert.notEqual(noDatabase.status, 0);
  assert.match(noDatabase.stderr, /database URL/);
});

test("start.sh fails clearly when node is missing", () => {
  const image = fakeImage();
  // A PATH with the shell tools the script needs, and no node.
  const tools = path.join(image.root, "tools-only");
  fs.mkdirSync(tools);
  for (const tool of ["bash", "dirname", "cat"]) {
    const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    fs.symlinkSync(found, path.join(tools, tool));
  }
  const result = spawnSync("bash", [path.join(image.root, "deploy/start.sh")], {
    encoding: "utf8",
    env: { PATH: tools, ...goodEnv },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /node is not on PATH/);
});

test("every compile entry and artifact the build lists is consistent", async () => {
  const { ENTRIES } = await import(path.join(deployDir, "compile.mjs"));
  const artifacts = requiredArtifacts();
  for (const name of Object.keys(ENTRIES)) {
    assert.ok(artifacts.includes(`dist/${name}.mjs`), `dist/${name}.mjs is built but not required`);
  }
  for (const source of Object.values(ENTRIES)) {
    assert.ok(fs.existsSync(path.join(repo, source)), `${source} does not exist`);
  }
  for (const artifact of artifacts.filter((a) => /^dist\/[^/]+\.mjs$/.test(a))) {
    const name = path.basename(artifact, ".mjs");
    assert.ok(name in ENTRIES, `${artifact} is required but nothing builds it`);
  }
});

test("build.sh runs install, compile, Python and verification in order", () => {
  const text = fs.readFileSync(path.join(deployDir, "build.sh"), "utf8");
  const order = ["npm ci", "pnpm install", "deploy/compile.mjs", "provisionPortablePython.mjs", "check-artifacts.sh"];
  let last = -1;
  for (const marker of order) {
    const at = text.indexOf(marker);
    assert.ok(at > last, `${marker} must come after the previous step`);
    last = at;
  }
  assert.match(text, /--frozen-lockfile/);
  assert.match(text, /npm ci --include=dev/);
});

test("check-artifacts.sh reports every missing path, not just the first", () => {
  const image = fakeImage({ withArtifacts: false });
  const result = spawnSync("bash", [path.join(image.root, "deploy/check-artifacts.sh")], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  for (const artifact of requiredArtifacts()) assert.ok(result.stderr.includes(artifact), artifact);
});

test("the image size gate passes at the limit and stops above it", () => {
  const snippet = (bytes) => `die() { echo "mock-vm: $*" >&2; exit 1; }
IMAGE_LIMIT_BYTES=1000
image_size_gate ${bytes}`;
  const at = withMockFunctions(["human", "image_size_gate"], snippet(1000));
  assert.equal(at.status, 0, at.stderr);
  assert.match(at.stdout, /size gate PASS/);
  const over = withMockFunctions(["human", "image_size_gate"], snippet(1001));
  assert.equal(over.status, 1);
  assert.match(over.stderr, /FAIL image exceeds/);
  assert.doesNotMatch(over.stdout, /PASS/);
  const text = fs.readFileSync(path.join(deployDir, "mock-vm.sh"), "utf8");
  assert.match(text, /IMAGE_LIMIT_BYTES=\$\{MOCK_VM_IMAGE_LIMIT_BYTES:-8589934592\}/, "default limit is 8 GiB");
});

/** Run a bash snippet with the named function bodies lifted out of mock-vm.sh. */
function withMockFunctions(names, snippet, env = {}) {
  const script = fs.readFileSync(path.join(deployDir, "mock-vm.sh"), "utf8");
  const bodies = names.map((name) => {
    const match = script.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, "m"));
    assert.ok(match, `${name}() not found in mock-vm.sh`);
    return match[0];
  });
  return spawnSync("bash", ["-c", `set -euo pipefail\n${bodies.join("\n")}\n${snippet}`], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });
}
const withMockFunction = (name, snippet, env) => withMockFunctions([name], snippet, env);

test("busy_ports reports exactly the ports something is listening on", async () => {
  const net = await import("node:net");
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const held = server.address().port;
  const free = await new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
  try {
    const result = withMockFunction("busy_ports", `busy_ports ${held} ${free}`);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), String(held));
    const none = withMockFunction("busy_ports", `busy_ports ${free}`);
    assert.equal(none.stdout.trim(), "");
  } finally {
    server.close();
  }
});

test("probe reports a slow answer when allowed time and 000 when not", async () => {
  const http = await import("node:http");
  const server = http.createServer((_req, res) => setTimeout(() => res.end("ok"), 1200));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    // spawnSync would block this process's event loop and starve the server.
    const run = (limit) => new Promise((resolve) => {
      const child = spawn("bash", ["-c", `set -euo pipefail\n${probeBody()}\nprobe "${url}" /dev/null ${limit}`], { env: { PATH: process.env.PATH } });
      let out = "";
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.on("close", () => resolve(out.trim()));
    });
    const [code, seconds] = (await run(5)).split(" ");
    assert.equal(code, "200");
    assert.ok(Number(seconds) >= 1.1, `expected a slow answer, got ${seconds}s`);
    assert.equal(await run(1), "000 0");
  } finally {
    server.close();
  }
});

function probeBody() {
  const script = fs.readFileSync(path.join(deployDir, "mock-vm.sh"), "utf8");
  return script.match(/^probe\(\) \{[\s\S]*?^\}/m)[0];
}

test("the image export drops the ignored prefixes and keeps everything else", () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-vm-export-"));
  const files = [
    "deploy/image-ignore.txt", "server/index.ts", "shared/a.ts", "src/b.ts",
    "reports/big.json", "docs/guide.md", "hardware/x.v", "external/maxcore/artifacts/keep.txt",
    ".pdim-scratch-one/blob", "artifacts/old.bin",
  ];
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(repoDir, file)), { recursive: true });
    fs.writeFileSync(path.join(repoDir, file), "x\n");
  }
  fs.copyFileSync(path.join(deployDir, "image-ignore.txt"), path.join(repoDir, "deploy/image-ignore.txt"));
  const git = (...args) => spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  const result = withMockFunction("source_files",
    `REPO=${repoDir} MOCK=${repoDir}-mock; mkdir -p "$MOCK"; source_files | tr '\\0' '\\n'`);
  assert.equal(result.status, 0, result.stderr);
  const exported = result.stdout.split("\n").filter(Boolean).sort();
  assert.deepEqual(exported, [
    "deploy/image-ignore.txt", "external/maxcore/artifacts/keep.txt",
    "server/index.ts", "shared/a.ts", "src/b.ts",
  ]);
});

test("the image never filters out a directory the build compiles", () => {
  const prefixes = fs.readFileSync(path.join(deployDir, "image-ignore.txt"), "utf8")
    .split("\n").filter((line) => line && !line.startsWith("#"));
  const needed = [
    "client/", "server/", "shared/", "src/", "dns-node/", "dns-os/", "external/maxcore/",
    "external/pdim/", "scripts/retained-pdim-recovery-worker.ts", "script/lib/provisionPortablePython.mjs",
    "package.json", "package-lock.json", "vite.config.ts", "deploy/build.sh",
  ];
  for (const path_ of needed) {
    for (const prefix of prefixes) {
      assert.ok(!path_.startsWith(prefix), `${prefix} would remove ${path_}`);
    }
  }
});

test("only the boosterstate sidecar may outlive the app without failing the mock", () => {
  const text = fs.readFileSync(path.join(deployDir, "mock-vm.sh"), "utf8");
  assert.match(text, /local sidecar="\$VM_WORKDIR\/bin\/boosterstate"/);
  assert.match(text, /NOTE {2}shutdown: boosterstate sidecar/);
  assert.equal([...text.matchAll(/\$sidecar/g)].length, 1, "exactly one exemption");
  const cluster = fs.readFileSync(path.join(repo, "server/cluster.ts"), "utf8");
  assert.match(cluster, /detached: true/, "the exemption relies on cluster.ts detaching the sidecar");
});

test("mock-vm.sh refuses to run without a built image", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-vm-empty-"));
  const result = spawnSync("bash", [path.join(deployDir, "mock-vm.sh"), "run"], {
    encoding: "utf8",
    env: { ...process.env, MOCK_VM_DIR: dir },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no built image|namespaces/);
});
