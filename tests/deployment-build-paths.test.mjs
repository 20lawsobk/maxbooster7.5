import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

function fixture(t, pathType) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `deployment-${pathType}-`));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.copyFileSync("build.sh", path.join(root, "build.sh"));
  fs.mkdirSync(path.join(root, "script/deployment"), { recursive: true });
  fs.writeFileSync(path.join(root, "script/deployment/ffmpeg-path.sh"),
    "resolve_ffmpeg(){ return 0; }\nverify_ffmpeg_capabilities(){ return 0; }\n");
  fs.mkdirSync(path.join(root, "script"), { recursive: true });
  fs.writeFileSync(path.join(root, "script/sync-subsystem-dependencies.sh"), "#!/bin/sh\nexit 0\n");
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules/.cache"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules/.vite"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules/.cache/sentinel"), "npm cache input");
  fs.writeFileSync(path.join(root, "node_modules/.vite/sentinel"), "vite cache input");
  if (pathType === "fast") {
    fs.mkdirSync(path.join(root, "dist/public"), { recursive: true });
    fs.writeFileSync(path.join(root, "dist/public/index.html"), "prebuilt frontend");
    fs.writeFileSync(path.join(root, "dist/index.mjs"), "prebuilt server");
    fs.writeFileSync(path.join(root, "dist/cluster.mjs"), "prebuilt cluster");
  } else {
    fs.mkdirSync(path.join(root, "client"), { recursive: true });
    fs.mkdirSync(path.join(root, "server"), { recursive: true });
  }
  const calls = path.join(root, "npm-calls");
  fs.writeFileSync(path.join(root, "bin/npm"), `#!/bin/sh
echo "$*" >> "$NPM_CALLS"
if [ "$1" = "ci" ]; then
  mkdir -p "$BUILD_ROOT/node_modules/@sentry/node" "$BUILD_ROOT/node_modules/exceljs" \\
    "$BUILD_ROOT/node_modules/pino" "$BUILD_ROOT/node_modules/express" "$BUILD_ROOT/node_modules/drizzle-orm"
fi
if [ "$1" = "run" ] && [ "$2" = "build" ]; then
  mkdir -p "$BUILD_ROOT/dist/public"
  printf 'built frontend' > "$BUILD_ROOT/dist/public/index.html"
  printf 'built server' > "$BUILD_ROOT/dist/index.mjs"
  printf 'built cluster' > "$BUILD_ROOT/dist/cluster.mjs"
fi
exit 0
`, { mode: 0o755 });
  return { root, calls };
}

function pruneFixture(t, failOn = "") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deployment-prune-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.copyFileSync("build.sh", path.join(root, "build.sh"));
  fs.mkdirSync(path.join(root, "script/lib"), { recursive: true });
  fs.copyFileSync(
    "script/lib/pruneRuntimeNodeModules.mjs",
    path.join(root, "script/lib/pruneRuntimeNodeModules.mjs"),
  );
  fs.mkdirSync(path.join(root, "state"), { recursive: true });
  fs.writeFileSync(path.join(root, "state/app-capsule-ready"), "skipped\n");
  fs.writeFileSync(path.join(root, "state/packer-ready"), "complete\n");
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist/publish-capsules.mjs"), "fixture\n");
  fs.mkdirSync(path.join(root, "node_modules/example"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules/example/package.json"), "{}\n");
  fs.mkdirSync(path.join(root, "shared"), { recursive: true });
  fs.writeFileSync(path.join(root, "shared/social-platform-optimization.json"), "registry\n");
  fs.mkdirSync(path.join(root, "server"), { recursive: true });
  fs.writeFileSync(path.join(root, "server/source-marker.ts"), "keep until source phase\n");
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });

  const calls = path.join(root, "npm-calls");
  fs.writeFileSync(path.join(root, "bin/npm"), `#!/bin/sh
echo "$*" >> "$NPM_CALLS"
if [ -n "$FAIL_ON" ] && [ "$*" = "$FAIL_ON" ]; then exit 23; fi
exit 0
`, { mode: 0o755 });
  return { root, calls, failOn };
}

for (const pathType of ["fast", "slow"]) {
  test(`${pathType} deployment dependency path runs its locked install and compile policy`, t => {
    const { root, calls } = fixture(t, pathType);
    const state = path.join(root, "state");
    fs.mkdirSync(state);
    const result = spawnSync("bash", [path.join(root, "build.sh"), "--executive-task", "dependencies"], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
        BUILD_ROOT: root,
        NPM_CALLS: calls,
        DEPLOY_STATE_DIR: state,
      },
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const commands = fs.readFileSync(calls, "utf8").trim().split("\n");
    assert.match(commands[0], /^ci --include=dev --no-audit --no-fund$/);
    if (pathType === "slow") {
      assert.equal(commands[1], "run build");
      assert.equal(fs.readFileSync(path.join(state, "build-path"), "utf8").trim(), "0");
    } else {
      assert.equal(fs.readFileSync(path.join(state, "build-path"), "utf8").trim(), "1");
    }
    assert.equal(commands.length, pathType === "slow" ? 2 : 1);
    assert.equal(fs.readFileSync(path.join(root, "node_modules/.cache/sentinel"), "utf8"), "npm cache input");
    assert.equal(fs.readFileSync(path.join(root, "node_modules/.vite/sentinel"), "utf8"), "vite cache input");
    assert.doesNotMatch(commands.join("\n"), /security-fix\.ts/);
  });
}

test("production pruning runs both security gates before stripping and source removal", t => {
  const { root, calls } = pruneFixture(t);
  const result = spawnSync("bash", [path.join(root, "build.sh"), "--executive-task", "prune"], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...process.env,
      PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
      DEPLOY_STATE_DIR: path.join(root, "state"),
      DEPLOY_APP_CAPSULE: "0",
      NPM_CALLS: calls,
    },
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(fs.readFileSync(calls, "utf8").trim().split("\n"), [
    "prune --omit=dev --no-audit --no-fund",
    "run security:audit",
    "run verify:dependency-security",
  ]);
  assert.equal(
    fs.readFileSync(path.join(root, "state/social-platform-optimization.json"), "utf8"),
    "registry\n",
  );
  assert.equal(fs.readFileSync(path.join(root, "server/source-marker.ts"), "utf8"),
    "keep until source phase\n");
});

for (const gate of ["run security:audit", "run verify:dependency-security"]) {
  test(`production pruning fails closed when ${gate} fails`, t => {
    const { root, calls, failOn } = pruneFixture(t, gate);
    const result = spawnSync("bash", [path.join(root, "build.sh"), "--executive-task", "prune"], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
        DEPLOY_STATE_DIR: path.join(root, "state"),
        DEPLOY_APP_CAPSULE: "0",
        NPM_CALLS: calls,
        FAIL_ON: failOn,
      },
    });
    assert.notEqual(result.status, 0, result.stdout);
    assert.ok(fs.existsSync(path.join(root, "server/source-marker.ts")),
      "source must remain when a security gate fails");
    const commands = fs.readFileSync(calls, "utf8").trim().split("\n");
    assert.ok(commands.includes(gate));
    if (gate === "run security:audit") {
      assert.equal(commands.includes("run verify:dependency-security"), false);
    }
  });
}

function capsuleFixture(t, { tsx = "exit 0", withScript = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deployment-app-capsule-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.copyFileSync("build.sh", path.join(root, "build.sh"));
  fs.mkdirSync(path.join(root, "state"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true });
  if (withScript) {
    fs.mkdirSync(path.join(root, "script"), { recursive: true });
    fs.writeFileSync(path.join(root, "script/build-capsule.ts"), "// fixture\n");
  }
  const invoked = path.join(root, "tsx-invoked");
  fs.writeFileSync(path.join(root, "node_modules/.bin/tsx"),
    `#!/bin/sh\necho "$*" >> "${invoked}"\n${tsx}\n`, { mode: 0o755 });
  return { root, invoked, marker: path.join(root, "state/app-capsule-ready") };
}

function runPhase(root, phase, extraEnv) {
  const env = { ...process.env, DEPLOY_STATE_DIR: path.join(root, "state"), ...extraEnv };
  if (extraEnv.DEPLOY_APP_CAPSULE === undefined) delete env.DEPLOY_APP_CAPSULE;
  return spawnSync("bash", [path.join(root, "build.sh"), "--executive-task", phase], {
    cwd: root, encoding: "utf8", timeout: 30_000, env,
  });
}

test("app capsule is skipped with an announcement unless DEPLOY_APP_CAPSULE=1", t => {
  for (const value of [undefined, "0"]) {
    const { root, invoked, marker } = capsuleFixture(t);
    const result = runPhase(root, "app_capsule", { DEPLOY_APP_CAPSULE: value });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /App capsule SKIPPED: DEPLOY_APP_CAPSULE is not set to 1/);
    assert.equal(fs.existsSync(invoked), false, "the capsule builder must not run when skipped");
    assert.equal(fs.readFileSync(marker, "utf8"), "skipped\n");
  }
});

test("enabled app capsule runs the builder and records completion", t => {
  const { root, invoked, marker } = capsuleFixture(t);
  const result = runPhase(root, "app_capsule", { DEPLOY_APP_CAPSULE: "1", REPLIT_DEPLOYMENT_ID: "fixture-version" });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.doesNotMatch(result.stdout, /SKIPPED/);
  assert.equal(fs.readFileSync(invoked, "utf8").trim(), "script/build-capsule.ts fixture-version");
  assert.equal(fs.readFileSync(marker, "utf8"), "complete\n");
});

test("enabled app capsule fails closed: builder failure, missing builder or tsx never leaves a marker", t => {
  const failing = capsuleFixture(t, { tsx: "exit 7" });
  const failed = runPhase(failing.root, "app_capsule", { DEPLOY_APP_CAPSULE: "1" });
  assert.notEqual(failed.status, 0, failed.stdout);
  assert.equal(fs.existsSync(failing.marker), false);

  const noScript = capsuleFixture(t, { withScript: false });
  const missingScript = runPhase(noScript.root, "app_capsule", { DEPLOY_APP_CAPSULE: "1" });
  assert.notEqual(missingScript.status, 0);
  assert.match(missingScript.stderr, /script\/build-capsule\.ts/);
  assert.equal(fs.existsSync(noScript.marker), false);

  const noTsx = capsuleFixture(t);
  fs.rmSync(path.join(noTsx.root, "node_modules/.bin/tsx"));
  const missingTsx = runPhase(noTsx.root, "app_capsule", { DEPLOY_APP_CAPSULE: "1" });
  assert.notEqual(missingTsx.status, 0);
  assert.match(missingTsx.stderr, /tsx is required/);
  assert.equal(fs.existsSync(noTsx.marker), false);
});

test("an unrecognised DEPLOY_APP_CAPSULE value fails instead of silently skipping", t => {
  // An empty value is treated like an unset variable; every other value must be 0 or 1.
  for (const value of ["true", "yes", "2", " 1"]) {
    const { root, invoked, marker } = capsuleFixture(t);
    const result = runPhase(root, "app_capsule", { DEPLOY_APP_CAPSULE: value });
    assert.notEqual(result.status, 0, `value ${JSON.stringify(value)} must be rejected`);
    assert.match(result.stderr, /DEPLOY_APP_CAPSULE must be 0 or 1/);
    assert.equal(fs.existsSync(invoked), false);
    assert.equal(fs.existsSync(marker), false);
  }
});

test("pruning rejects a missing marker, and a skipped marker cannot satisfy a requested capsule", t => {
  const run = (setup, env) => {
    const { root, calls } = pruneFixture(t);
    setup(path.join(root, "state/app-capsule-ready"));
    const result = spawnSync("bash", [path.join(root, "build.sh"), "--executive-task", "prune"], {
      cwd: root, encoding: "utf8", timeout: 30_000,
      env: { ...process.env, PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
        DEPLOY_STATE_DIR: path.join(root, "state"), NPM_CALLS: calls, ...env },
    });
    return { result, calls, root };
  };

  const missing = run(marker => fs.rmSync(marker), { DEPLOY_APP_CAPSULE: "0" });
  assert.notEqual(missing.result.status, 0);
  assert.match(missing.result.stderr, /app-capsule-ready/);
  assert.equal(fs.existsSync(missing.calls), false, "prune must not start without the app capsule phase");

  const mismatched = run(marker => fs.writeFileSync(marker, "skipped\n"), { DEPLOY_APP_CAPSULE: "1" });
  assert.notEqual(mismatched.result.status, 0);
  assert.match(mismatched.result.stderr, /App capsule marker is "skipped"; expected "complete"/);
  assert.equal(fs.existsSync(mismatched.calls), false);
  assert.ok(fs.existsSync(path.join(mismatched.root, "server/source-marker.ts")));

  const completed = run(marker => fs.writeFileSync(marker, "complete\n"), { DEPLOY_APP_CAPSULE: "1" });
  assert.equal(completed.result.status, 0, completed.result.stderr + completed.result.stdout);
});
