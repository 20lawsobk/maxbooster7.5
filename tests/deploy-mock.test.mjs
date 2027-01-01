// Contract tests for deploy scripts. The start fixture uses a fake node and
// never binds ports, contacts databases, or invokes provider integrations.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const deployDir = path.join(repo, "deploy");

function requiredArtifacts() {
  return fs.readFileSync(path.join(deployDir, "required-artifacts.txt"), "utf8")
    .split("\n").filter((line) => line && !line.startsWith("#"));
}

function requiredRestoredArtifacts() {
  return fs.readFileSync(path.join(deployDir, "required-restored-artifacts.txt"), "utf8")
    .split("\n").filter((line) => line && !line.startsWith("#"));
}

/** A tree shaped like a built image whose `node` just prints its environment. */
function fakeImage({ withArtifacts = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-mock-"));
  fs.cpSync(deployDir, path.join(root, "deploy"), { recursive: true });
  if (withArtifacts) {
    for (const artifact of requiredArtifacts()) {
      const target = path.join(root, artifact);
      if (fs.existsSync(target)) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "x\n");
    }
  }
  const bin = path.join(root, "fake-bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "node"), `#!/usr/bin/env bash
set -eu
case "\${1:-}" in
  scripts/boot-stub-server.mjs)
    echo "[boot-stub] listening on 0.0.0.0:\${PORT:-5000} (test fixture)"
    trap 'exit 0' TERM INT
    while :; do sleep 1 & wait "$!"; done
    ;;
  dist/deployment/restore-one.mjs)
    target=$4
    sentinel=$5
    echo "RESTORE=$target"
    if [[ \${FAIL_RESTORE_TARGET:-} == "$target" ]]; then exit 23; fi
    if [[ \${SLOW_RESTORE_TARGET:-} == "$target" ]]; then
      sleep 2
      printf 'finished:%s\\n' "$target" >> "\${FAKE_RESTORE_TRACE:?}"
    fi
    mkdir -p "$target"
    if [[ $target == "." ]]; then
      while IFS= read -r artifact; do
        [[ -z $artifact || $artifact == \\#* ]] && continue
        case "$artifact" in
          *.pdim-restored*) continue ;;
        esac
        if [[ $artifact == */* ]]; then
          mkdir -p "\${artifact%/*}"
        fi
        printf 'x\\n' > "$artifact"
      done < deploy/required-restored-artifacts.txt
      mkdir -p dist/public/assets
      printf 'compressed fixture\\n' > dist/public/assets/test.js.br
      printf 'compressed fixture\\n' > dist/public/assets/test.js.gz
      if [[ -n \${OMIT_RESTORE_ARTIFACT:-} ]]; then
        rm -f -- "\$OMIT_RESTORE_ARTIFACT"
      fi
    fi
    printf 'verified\\n' > "$target/$sentinel"
    ;;
  dist/cluster.mjs)
    echo "ARGS=$*"
    env | sort
    ;;
  *)
    echo "ARGS=$*"
    ;;
esac
`, { mode: 0o755 });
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
  for (const name of ["build.sh", "compile.mjs", "start.sh", "restore-runtime.sh", "check-artifacts.sh", "mock-vm.sh"]) {
    if (name.endsWith(".mjs")) {
      const result = spawnSync(process.execPath, ["--check", path.join(deployDir, name)], { encoding: "utf8" });
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
      continue;
    }
    const result = spawnSync("bash", ["-n", path.join(deployDir, name)], { encoding: "utf8" });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
  }
});

test("no deploy shell script hides failures with an unconditional success clause", () => {
  for (const name of ["build.sh", "start.sh", "restore-runtime.sh", "check-artifacts.sh", "mock-vm.sh"]) {
    const text = fs.readFileSync(path.join(deployDir, name), "utf8");
    assert.doesNotMatch(text, /\|\|\s*(?:true|:)\b/, name);
  }
});

test("start.sh runs production mode with every port and mode defaulted", () => {
  const image = fakeImage();
  const result = runStart(image, goodEnv);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^ARGS=dist\/cluster\.mjs$/m);
  for (const target of ["node_modules", "python_runtime", "external/maxcore", "external/pdim", "."]) {
    const escaped = target.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    assert.match(result.stdout, new RegExp(`^RESTORE=${escaped}$`, "m"), target);
  }
  assert.match(result.stdout, /liveness stub stopped; handing port 5000 to the cluster/);
  const expected = {
    NODE_ENV: "production", PORT: "5000", MAXCORE_LOCAL: "1", PDIM_FORCE_REMOTE: "0",
    MAXCORE_LOCAL_PORT: "8090", MODEL_API_PORT: "9878", MODEL_API_HEALTH_PORT: "9879",
    LOCAL_PDIM_PORT: "5556", BOOSTERSTATE_SIDECAR_PORT: "9877", DNS_AUTHORITY_PORT: "1053",
    DNS_API_PORT: "8080", DNS_NODE_LOCAL: "1", DNS_NODE_LOCAL_PORT: "5353",
    DNS_NODE_LOCAL_HEALTH_PORT: "5380", MAXCORE_SERVING_RELEASE: "live-awareness",
    STRIPE_ALLOW_CATALOG_PROVISIONING: "0",
    PDIM_PERSISTENCE: "app-storage", PDIM_BUCKET_NAMESPACE: "maxbooster-production-v1",
    PDIM_BUCKET_CREATE_IF_EMPTY: "1",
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

test("the published app keeps its data apart from the workspace preview", () => {
  const published = fs.readFileSync(path.join(deployDir, "start.sh"), "utf8").match(/PDIM_BUCKET_NAMESPACE=(\S+)/)[1];
  const preview = fs.readFileSync(path.join(deployDir, "../scripts/lib/dev-pdim-config.sh"), "utf8")
    .match(/MAXBOOSTER_DEV_PDIM_BUCKET_NAMESPACE:-([^}]+)}/)[1];
  assert.notEqual(published, preview);
  const temporary = runStart(fakeImage(), { ...goodEnv, PDIM_PERSISTENCE: "disk" });
  assert.equal(temporary.status, 0, temporary.stderr);
  assert.match(temporary.stderr, /the next publish erases it/);
});

test("start.sh keeps values the platform or secrets already provide", () => {
  const result = runStart(fakeImage(), { ...goodEnv, PORT: "8123", NODE_ENV: "development" });
  assert.match(result.stdout, /^PORT=8123$/m);
  assert.match(result.stdout, /^NODE_ENV=production$/m, "production mode is not overridable by the environment");
});

/**
 * A machine where some folders take no files. The published Reserved VM answered
 * "Permission denied" for /tmp; file modes cannot stage that for every user that
 * runs these tests, so the fixture's own mktemp refuses the named folders the way
 * the real one did. FAKE_REFUSED lists them, one per line; "*" refuses them all.
 */
function refusingFolders(image) {
  fs.writeFileSync(path.join(image.bin, "mktemp"), `#!/usr/bin/env bash
dir=""
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  if [[ \${args[i]} == -p ]]; then dir=\${args[i+1]}; fi
done
[[ -n $dir ]] || dir=\${TMPDIR:-/tmp}
while IFS= read -r refused; do
  if [[ -n $refused && ( $refused == "*" || \${dir%/} == "\${refused%/}" ) ]]; then
    echo "mktemp: failed to create file via template '$dir/tmp.XXXXXXXXXX': Permission denied" >&2
    exit 1
  fi
done <<<"\${FAKE_REFUSED:-}"
exec "$(PATH=/usr/bin:/bin command -v mktemp)" "$@"
`, { mode: 0o755 });
  return image;
}
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

test("start.sh hands every part a folder for temporary files", () => {
  const result = runStart(fakeImage(), goodEnv);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^TMPDIR=\/tmp$/m);
  assert.doesNotMatch(result.stdout, /does not take files/);
  const own = fs.mkdtempSync(path.join(os.tmpdir(), "given-tmp-"));
  const given = runStart(fakeImage(), { ...goodEnv, TMPDIR: `${own}/` });
  assert.match(given.stdout, new RegExp(`^TMPDIR=${escaped(own)}$`, "m"), "a folder the platform names is kept");
  assert.deepEqual(fs.readdirSync(own), [], "and left empty again");
});

test("start.sh does not trust /tmp: on a machine where it takes no files the app still starts", () => {
  // What stopped the publish: mktemp answered "Permission denied" for /tmp, the start ended
  // before the liveness port was bound, and the platform called it a crash loop.
  const image = refusingFolders(fakeImage());
  const result = runStart(image, { ...goodEnv, FAKE_REFUSED: "/tmp\n/dev/shm" });
  assert.equal(result.status, 0, result.stderr);
  const own = path.join(image.root, ".runtime/tmp");
  assert.match(result.stdout, /^\[boot-stub\] listening on 0\.0\.0\.0:5000 /m, "the liveness port is held");
  assert.match(result.stdout, /^ARGS=dist\/cluster\.mjs$/m, "and the app is started");
  assert.match(result.stdout, new RegExp(`^TMPDIR=${escaped(own)}$`, "m"), "with a folder of its own for temporary files");
  assert.match(result.stdout, new RegExp(`^start: /tmp does not take files here \\(.+; running as uid \\d+\\); temporary files go to ${escaped(own)}$`, "m"));
  assert.deepEqual(fs.readdirSync(own), [], "the start leaves nothing behind in it");
  // and it says what else that machine is like, for whoever reads the publish log
  assert.match(result.stdout, new RegExp(`^start: this machine: /tmp=refused\\(.+\\) /dev/shm=refused\\(.+\\) ${escaped(image.root)}=writable ${escaped(image.root)}=writable$`, "m"));
  // what an earlier start left there is cleared, and nothing beside it is touched
  fs.writeFileSync(path.join(own, "left-by-a-crash.tmp"), "x");
  fs.writeFileSync(path.join(image.root, ".runtime/keep.txt"), "kept");
  assert.equal(runStart(image, { ...goodEnv, FAKE_REFUSED: "/tmp\n/dev/shm" }).status, 0);
  assert.deepEqual([fs.readdirSync(own), fs.readFileSync(path.join(image.root, ".runtime/keep.txt"), "utf8")], [[], "kept"]);
});

test("start.sh leaves a TMPDIR or a HOME that takes no files", () => {
  const image = refusingFolders(fakeImage());
  const named = path.join(image.root, "named-by-the-platform");
  const result = runStart(image, { ...goodEnv, TMPDIR: named, FAKE_REFUSED: named });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^TMPDIR=\/tmp$/m);
  assert.match(result.stdout, new RegExp(`^start: ${escaped(named)} does not take files here .* temporary files go to /tmp$`, "m"));
  const homeless = refusingFolders(fakeImage());
  const moved = runStart(homeless, { ...goodEnv, FAKE_REFUSED: homeless.root });
  assert.equal(moved.status, 0, moved.stderr);
  assert.match(moved.stdout, new RegExp(`^HOME=${escaped(path.join(homeless.root, ".runtime/home"))}$`, "m"));
  assert.match(moved.stdout, /^start: HOME \(.+\) does not take files here; using /m);
});

test("start.sh says plainly when no folder at all takes files", () => {
  const image = refusingFolders(fakeImage());
  const result = runStart(image, { ...goodEnv, FAKE_REFUSED: "*" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^start: no folder takes temporary files \(tried .*\/tmp, .*\.runtime\/tmp, .*\/dev\/shm; running as uid \d+\)$/m);
  assert.doesNotMatch(result.stdout, /ARGS=|boot-stub/, "nothing is started");
});

test("nothing that runs in the published app names /tmp itself", () => {
  // Each of these took its temporary file from "/tmp" by name and would have failed next on that machine.
  const sources = {
    "external/maxcore/artifacts/ai-training-server/server.py": /MODEL_SINGLETON_LOCK", os\.path\.join\(tempfile\.gettempdir\(\)/,
    "external/maxcore/artifacts/api-server/src/keepalive.ts": /KEEPALIVE_STATUS_FILE = joinPath\(tmpdir\(\)/,
    "server/services/backup/databaseBackupService.ts": /join\(tmpdir\(\), `restore-/,
    "server/services/backup/pdimRecoveryBackupService.ts": /mkdtemp\(join\(tmpdir\(\), "pdim-operator-recovery-"\)\)/,
    "server/services/backup/databaseDump.ts": /tmpDirectory \?\? os\.tmpdir\(\)/,
    "deploy/start.sh": /export TMPDIR=\$RUNTIME_TMP/,
  };
  for (const [file, uses] of Object.entries(sources)) {
    const text = fs.readFileSync(path.join(repo, file), "utf8");
    assert.match(text, uses, file);
    const code = text.split("\n").filter((line) => !/^\s*(?:#|\/\/|\*)/.test(line)).join("\n");
    assert.doesNotMatch(code, /["'`]\/tmp(?:\/[^"'`]*)?["'`]|mkdtemp\("\/tmp/, `${file} still names /tmp`);
  }
  assert.doesNotMatch(fs.readFileSync(path.join(repo, "external/maxcore/artifacts/api-server/src/routes/model-proxy.ts"), "utf8"), /\/tmp\/maxcore-keepalive/);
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
  fs.writeFileSync(path.join(image.root, "dist/pdim-restore.mjs"), "");
  const result = runStart(image, goodEnv);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /dist\/pdim-restore\.mjs/);
  assert.doesNotMatch(result.stdout, /ARGS=/, "node must not start");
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

test("deployment compilation delegates to the canonical production builder", async () => {
  const { runProductionBuild } = await import(pathToFileURL(path.join(deployDir, "compile.mjs")));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-compile-"));
  const bin = path.join(root, "bin");
  const trace = path.join(root, "build-trace.txt");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "npm"),
    "#!/bin/sh\nprintf 'ARGS=%s\\nDEPLOY_PACK=%s\\n' \"$*\" \"$DEPLOY_PACK\" > \"$BUILD_TRACE\"\n",
    { mode: 0o755 });
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    BUILD_TRACE: trace,
    DEPLOY_PACK: "1",
    PUBLISH_PAYLOAD_CLEANUP: "1",
    PUBLISH_BUILD_ROOT: root,
  };
  runProductionBuild(root, env);
  assert.equal(fs.readFileSync(trace, "utf8"), "ARGS=run build\nDEPLOY_PACK=1\n");
  assert.throws(() => runProductionBuild(root, { DEPLOY_PACK: "1" }), /root-scoped disposable publishing context/);
  fs.rmSync(root, { recursive: true, force: true });

  const compile = fs.readFileSync(path.join(deployDir, "compile.mjs"), "utf8");
  assert.doesNotMatch(compile, /rmSync|rm -rf/);
  const build = fs.readFileSync(path.join(repo, "script/build.ts"), "utf8");
  assert.match(build, /precompressPublicAssets/);
  assert.match(build, /provisionPortablePython/);
  assert.match(build, /await publishCapsule/);
  const imageArtifacts = requiredArtifacts();
  for (const name of [
    "dist/deployment/restore-one.mjs", "dist/pdim-restore.mjs",
    "node_modules.pdim", "python_runtime.pdim", "external_maxcore.pdim",
    "external_pdim.pdim", "app_remainder.pdim",
  ]) {
    assert.ok(imageArtifacts.includes(name), `${name} must be required in the compressed image`);
  }
  const restoredArtifacts = requiredRestoredArtifacts();
  for (const name of [
    "dist/cluster.mjs", "dist/index.mjs", "dist/dns-api.mjs", "dist/dns-node.mjs",
    "dist/retained-pdim-recovery-worker.mjs", "dist/gateway.mjs", "dist/compute-sizing.mjs",
  ]) {
    assert.ok(restoredArtifacts.includes(name), `${name} must be required after capsule restore`);
  }
});

test("build.sh requires publishing authorization and runs install, pack, and verification in order", () => {
  const text = fs.readFileSync(path.join(deployDir, "build.sh"), "utf8");
  const order = [
    "PUBLISH_BUILD_ROOT",
    'run_step "Recover prior deployment pack"',
    'run_step "Install root dependencies" npm ci',
    'run_step "Install $subsystem dependencies" install_subsystem',
    'run_step "Compile assets and pack runtime" node deploy/compile.mjs',
    'run_step "Verify compressed build output" bash deploy/check-artifacts.sh image',
    'run_step "Remove duplicate capsule cache" remove_capsule_cache',
    'run_step "Verify artifacts after cache cleanup" bash deploy/check-artifacts.sh image',
  ];
  let last = -1;
  for (const marker of order) {
    const at = text.indexOf(marker);
    assert.ok(at > last, `${marker} must come after the previous step`);
    last = at;
  }
  assert.match(text, /pnpm install --frozen-lockfile/);
  assert.match(text, /npm ci --include=dev/);
  assert.match(text, /rm -rf -- \.deployment-capsule-cache/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-build-guard-"));
  fs.mkdirSync(path.join(root, "deploy"));
  fs.copyFileSync(path.join(deployDir, "build.sh"), path.join(root, "deploy/build.sh"));
  const refused = spawnSync("bash", ["deploy/build.sh"], { cwd: root, encoding: "utf8" });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /root-scoped disposable publishing authorization/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("check-artifacts.sh reports every missing path, not just the first", () => {
  const image = fakeImage({ withArtifacts: false });
  const result = spawnSync("bash", [path.join(image.root, "deploy/check-artifacts.sh"), "image"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  for (const artifact of requiredArtifacts()) {
    if (!fs.existsSync(path.join(image.root, artifact))) {
      assert.ok(result.stderr.includes(artifact), artifact);
    }
  }
});

test("start.sh blocks the cluster when any runtime restore fails", () => {
  const result = runStart(fakeImage(), { ...goodEnv, FAIL_RESTORE_TARGET: "external/pdim" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /runtime restore failed/);
  assert.doesNotMatch(result.stdout, /^ARGS=dist\/cluster\.mjs$/m);
});

test("restore failure stops slower capsule jobs as soon as it is detected", () => {
  const image = fakeImage();
  const trace = path.join(image.root, "restore-trace");
  const result = runStart(image, {
    ...goodEnv,
    FAIL_RESTORE_TARGET: "external/pdim",
    SLOW_RESTORE_TARGET: "node_modules",
    FAKE_RESTORE_TRACE: trace,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /runtime restore failed/);
  assert.doesNotMatch(result.stdout, /^ARGS=dist\/cluster\.mjs$/m);
  assert.equal(fs.existsSync(trace), false, "the slower restore should be stopped before it completes");
});

test("restore timeout stops every still-running capsule job", () => {
  const image = fakeImage();
  const trace = path.join(image.root, "restore-trace");
  const result = runStart(image, {
    ...goodEnv,
    DEPLOY_RESTORE_TIMEOUT_SECONDS: "1",
    SLOW_RESTORE_TARGET: "node_modules",
    FAKE_RESTORE_TRACE: trace,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /exceeded 1s/);
  assert.doesNotMatch(result.stdout, /^ARGS=dist\/cluster\.mjs$/m);
  assert.equal(fs.existsSync(trace), false, "timed-out restores should be terminated");
});

test("post-restore artifact checks require every capsule marker", () => {
  const image = fakeImage();
  const list = fs.readFileSync(path.join(deployDir, "required-restored-artifacts.txt"), "utf8")
    .split("\n").filter((line) => line && !line.startsWith("#"));
  const result = spawnSync("bash", [path.join(image.root, "deploy/check-artifacts.sh"), "restored"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  for (const artifact of list) assert.ok(result.stderr.includes(artifact), artifact);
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

// ── Task #23: Precompressed web assets & incomplete app_remainder restore ────

function populateRestoredSentinels(root) {
  const list = fs.readFileSync(path.join(deployDir, "required-restored-artifacts.txt"), "utf8")
    .split("\n").filter((line) => line && !line.startsWith("#"));
  for (const artifact of list) {
    const target = path.join(root, artifact);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (!fs.existsSync(target) || fs.statSync(target).size === 0) {
      fs.writeFileSync(target, "restored fixture\n");
    }
  }
  for (const suffix of ["br", "gz"]) {
    const asset = path.join(root, `dist/public/assets/test.js.${suffix}`);
    fs.mkdirSync(path.dirname(asset), { recursive: true });
    fs.writeFileSync(asset, "compressed fixture\n");
  }
}

test("check-artifacts.sh restored fails when dist/public/assets is missing, partial, or empty", () => {
  const runCheck = (root) =>
    spawnSync("bash", [path.join(root, "deploy/check-artifacts.sh"), "restored"], {
      encoding: "utf8",
    });

  // Baseline with both non-empty .br and .gz passes
  const baseline = fakeImage();
  populateRestoredSentinels(baseline.root);
  assert.equal(runCheck(baseline.root).status, 0);

  // Missing dist/public/assets directory
  const noAssetsDir = fakeImage();
  populateRestoredSentinels(noAssetsDir.root);
  fs.rmSync(path.join(noAssetsDir.root, "dist/public/assets"), { recursive: true, force: true });
  const missingDir = runCheck(noAssetsDir.root);
  assert.notEqual(missingDir.status, 0);
  assert.match(missingDir.stderr, /dist\/public\/assets/);

  // Only .br exists (missing .gz)
  const onlyBr = fakeImage();
  populateRestoredSentinels(onlyBr.root);
  fs.rmSync(path.join(onlyBr.root, "dist/public/assets/test.js.gz"));
  const missingGz = runCheck(onlyBr.root);
  assert.notEqual(missingGz.status, 0);
  assert.match(missingGz.stderr, /\*\.gz/);

  // Only .gz exists (missing .br)
  const onlyGz = fakeImage();
  populateRestoredSentinels(onlyGz.root);
  fs.rmSync(path.join(onlyGz.root, "dist/public/assets/test.js.br"));
  const missingBr = runCheck(onlyGz.root);
  assert.notEqual(missingBr.status, 0);
  assert.match(missingBr.stderr, /\*\.br/);

  // Empty 0-byte .br variant
  const emptyBr = fakeImage();
  populateRestoredSentinels(emptyBr.root);
  fs.writeFileSync(path.join(emptyBr.root, "dist/public/assets/test.js.br"), "");
  const zeroBr = runCheck(emptyBr.root);
  assert.notEqual(zeroBr.status, 0);
  assert.match(zeroBr.stderr, /\*\.br/);

  // Empty 0-byte .gz variant
  const emptyGz = fakeImage();
  populateRestoredSentinels(emptyGz.root);
  fs.writeFileSync(path.join(emptyGz.root, "dist/public/assets/test.js.gz"), "");
  const zeroGz = runCheck(emptyGz.root);
  assert.notEqual(zeroGz.status, 0);
  assert.match(zeroGz.stderr, /\*\.gz/);
});

test("start.sh refuses to launch dist/cluster.mjs when app_remainder restore succeeds without required restored assets", () => {
  // Baseline with all restored artifacts present launches dist/cluster.mjs
  const baseline = fakeImage();
  const ok = runStart(baseline, goodEnv);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^ARGS=dist\/cluster\.mjs$/m);

  // Removing precompressed .br asset during app_remainder restore blocks cluster launch
  const missingBrImage = fakeImage();
  const missingBr = runStart(missingBrImage, {
    ...goodEnv,
    OMIT_RESTORE_ARTIFACT: "dist/public/assets/test.js.br",
  });
  assert.notEqual(missingBr.status, 0);
  assert.match(missingBr.stderr, /\*\.br/);
  assert.match(missingBr.stderr, /capsule restore did not produce all required artifacts/);
  assert.doesNotMatch(missingBr.stdout, /^ARGS=dist\/cluster\.mjs$/m);

  // Removing a required restored app_remainder artifact (dist/public/index.html) also blocks cluster launch
  const missingIndexImage = fakeImage();
  const missingIndex = runStart(missingIndexImage, {
    ...goodEnv,
    OMIT_RESTORE_ARTIFACT: "dist/public/index.html",
  });
  assert.notEqual(missingIndex.status, 0);
  assert.match(missingIndex.stderr, /dist\/public\/index\.html/);
  assert.match(missingIndex.stderr, /capsule restore did not produce all required artifacts/);
  assert.doesNotMatch(missingIndex.stdout, /^ARGS=dist\/cluster\.mjs$/m);
});

// ── Task #24: /api/ready parsing in mock-vm.sh ─────────────────────────────

test("mock-vm.sh summarize and is_core_ready_external_awareness_only classify /api/ready payloads accurately", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-vm-ready-"));
  const writeBody = (name, content) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
    return file;
  };

  // 1. Full ready
  const fullReady = writeBody("full-ready.json", {
    status: "ready",
    coreServing: { ready: true },
    externalAwareness: { ready: true, degradedOnly: false },
    subsystems: [
      { name: "db", status: "ok" },
      { name: "maxcore", status: "ok" },
    ],
  });
  const sumFull = withMockFunction("summarize", `summarize "${fullReady}"`);
  assert.equal(sumFull.status, 0, sumFull.stderr);
  assert.equal(sumFull.stdout.trim(), "status=ready coreServing=true externalAwareness=true");
  const coreOnlyFull = withMockFunction(
    "is_core_ready_external_awareness_only",
    `is_core_ready_external_awareness_only "${fullReady}"`,
  );
  assert.equal(coreOnlyFull.status, 1, "full ready has degradedOnly=false");

  // 2. Core ready with external awareness degraded
  const awarenessDegraded = writeBody("awareness-degraded.json", {
    status: "degraded",
    coreServing: { ready: true },
    externalAwareness: { ready: false, degradedOnly: true },
    subsystems: [
      { name: "db", status: "ok" },
      { name: "external-awareness", status: "degraded" },
    ],
  });
  const sumDegraded = withMockFunction("summarize", `summarize "${awarenessDegraded}"`);
  assert.equal(sumDegraded.status, 0, sumDegraded.stderr);
  assert.equal(
    sumDegraded.stdout.trim(),
    "status=degraded coreServing=true externalAwareness=false [external-awareness=degraded]",
  );
  const coreOnlyDegraded = withMockFunction(
    "is_core_ready_external_awareness_only",
    `is_core_ready_external_awareness_only "${awarenessDegraded}"`,
  );
  assert.equal(coreOnlyDegraded.status, 0);

  // 3. Core unhealthy (even if externalAwareness.degradedOnly were true)
  const coreUnhealthy = writeBody("core-unhealthy.json", {
    status: "unhealthy",
    coreServing: { ready: false },
    externalAwareness: { ready: false, degradedOnly: true },
    subsystems: [
      { name: "db", status: "error" },
      { name: "pdim", status: "degraded" },
    ],
  });
  const sumUnhealthy = withMockFunction("summarize", `summarize "${coreUnhealthy}"`);
  assert.equal(sumUnhealthy.status, 0, sumUnhealthy.stderr);
  assert.equal(
    sumUnhealthy.stdout.trim(),
    "status=unhealthy coreServing=false externalAwareness=false [db=error, pdim=degraded]",
  );
  const coreOnlyUnhealthy = withMockFunction(
    "is_core_ready_external_awareness_only",
    `is_core_ready_external_awareness_only "${coreUnhealthy}"`,
  );
  assert.equal(coreOnlyUnhealthy.status, 1);

  // 4. Unreadable / malformed JSON body and missing file
  const malformed = writeBody("malformed.json", "{not valid json");
  const sumMalformed = withMockFunction("summarize", `summarize "${malformed}"`);
  assert.equal(sumMalformed.status, 0, sumMalformed.stderr);
  assert.equal(sumMalformed.stdout.trim(), "unreadable body");
  const coreOnlyMalformed = withMockFunction(
    "is_core_ready_external_awareness_only",
    `is_core_ready_external_awareness_only "${malformed}"`,
  );
  assert.equal(coreOnlyMalformed.status, 1);

  const missingFile = path.join(dir, "does-not-exist.json");
  const sumMissing = withMockFunction("summarize", `summarize "${missingFile}"`);
  assert.equal(sumMissing.status, 0, sumMissing.stderr);
  assert.equal(sumMissing.stdout.trim(), "unreadable body");
  const coreOnlyMissing = withMockFunction(
    "is_core_ready_external_awareness_only",
    `is_core_ready_external_awareness_only "${missingFile}"`,
  );
  assert.equal(coreOnlyMissing.status, 1);
});

test("pdim-restore tolerates only GNU tar overlayfs Directory renamed warnings on exit 2 and rejects real errors", async () => {
  const { createTarStderrTracker, isOverlayfsRenameWarningOnly } = await import(
    pathToFileURL(path.join(repo, "dist/pdim-restore.mjs"))
  );

  // Real production stderr shape from Reserved VM overlayfs fallback
  const overlayfsOnly = [
    "tar: external/pdim/node_modules/.pnpm/wasmoon@1.16.0/node_modules: Directory renamed before its status could be extracted",
    "tar: external/pdim/node_modules/.pnpm/busboy@1.6.0: Directory renamed before its status could be extracted",
    "tar: Exiting with failure status due to previous errors",
  ].join("\n");
  assert.equal(isOverlayfsRenameWarningOnly(overlayfsOnly), true);

  // Must fail closed on empty stderr, real I/O errors, or mixed stderr
  assert.equal(isOverlayfsRenameWarningOnly(""), false);
  assert.equal(
    isOverlayfsRenameWarningOnly("tar: Exiting with failure status due to previous errors"),
    false,
  );
  assert.equal(
    isOverlayfsRenameWarningOnly("tar: Cannot write: No space left on device\ntar: Exiting with failure status due to previous errors"),
    false,
  );
  assert.equal(
    isOverlayfsRenameWarningOnly(
      `${overlayfsOnly}\ntar: Unexpected EOF in archive`,
    ),
    false,
  );

  // >100 KiB chunked burst (split mid-line) of pure overlayfs warnings must still return true
  const bigWarningLine =
    "tar: external/pdim/node_modules/.pnpm/@radix-ui+react-presence@1.1.5/node_modules: Directory renamed before its status could be extracted\n";
  const hugeBurst = bigWarningLine.repeat(1000) + "tar: Exiting with failure status due to previous errors\n";
  assert.ok(hugeBurst.length > 100_000);
  const pureTracker = createTarStderrTracker();
  for (let i = 0; i < hugeBurst.length; i += 4099) {
    pureTracker.push(hugeBurst.slice(i, i + 4099));
  }
  assert.equal(pureTracker.finish().overlayfsRenameOnly, true);

  // An early fatal error followed by >100 KiB of overlayfs warnings must NEVER be evicted/accepted
  const mixedTracker = createTarStderrTracker();
  mixedTracker.push("tar: Cannot write: No space left on device\n");
  for (let i = 0; i < hugeBurst.length; i += 4099) {
    mixedTracker.push(hugeBurst.slice(i, i + 4099));
  }
  assert.equal(mixedTracker.finish().overlayfsRenameOnly, false);

  // Confirm GNU tar fallback passes --no-same-owner and --no-delay-directory-restore
  // and restoreCapsule waits for child "close" rather than "exit"
  const restoreSrc = fs.readFileSync(path.join(repo, "dist/pdim-restore.mjs"), "utf8");
  assert.match(restoreSrc, /"--no-same-owner"/);
  assert.match(restoreSrc, /"--no-delay-directory-restore"/);
  assert.match(restoreSrc, /child\.once\("close"/);
  assert.doesNotMatch(restoreSrc, /child\.on\("exit"/);
});

test("deploy/build.sh installs and verifies bundled ffmpeg-static binary after npm ci --ignore-scripts", () => {
  const buildSrc = fs.readFileSync(path.join(repo, "deploy/build.sh"), "utf8");
  const npmCiIdx = buildSrc.indexOf("npm ci --include=dev --ignore-scripts");
  const ffmpegIdx = buildSrc.indexOf("install_bundled_ffmpeg");
  const compileIdx = buildSrc.indexOf("node deploy/compile.mjs");
  assert.ok(npmCiIdx > 0, "build.sh must run npm ci --ignore-scripts");
  assert.ok(ffmpegIdx > 0, "build.sh must define/call install_bundled_ffmpeg");
  assert.ok(
    buildSrc.indexOf('run_step "Install bundled ffmpeg binary" install_bundled_ffmpeg') > npmCiIdx,
    "bundled ffmpeg install must run after npm ci --ignore-scripts",
  );
  assert.ok(
    buildSrc.indexOf('run_step "Install bundled ffmpeg binary" install_bundled_ffmpeg') < compileIdx,
    "bundled ffmpeg install must run before packing capsules",
  );
  assert.match(buildSrc, /node_modules\/ffmpeg-static\/install\.js/);
  assert.match(buildSrc, /node_modules\/ffmpeg-static\/ffmpeg/);
});
