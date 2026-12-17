import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPublishingCacheEnvironment } from "../script/lib/deploymentPackRecovery.mjs";

test("publishing child cache isolation preserves inherited locations and caller environment", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "publishing-cache-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const oldCache = path.join(root, ".cache");
  fs.mkdirSync(oldCache);
  fs.writeFileSync(path.join(oldCache, "sentinel"), "preserve");
  const env = {
    DEPLOY_PACK: "1", PUBLISH_PAYLOAD_CLEANUP: "1", PUBLISH_BUILD_ROOT: root,
    HOME: root, XDG_CACHE_HOME: oldCache, npm_config_cache: oldCache,
    NODE_COMPILE_CACHE: oldCache, BOOSTERSTATE_CARGO_HOME: oldCache,
  };
  const before = { ...env };
  const isolated = createPublishingCacheEnvironment(root, env);
  t.after(() => fs.rmSync(isolated.directory, { recursive: true, force: true }));
  assert.deepEqual(env, before);
  assert.equal(isolated.env.HOME, root);
  assert.equal(fs.statSync(isolated.directory).mode & 0o777, 0o700);
  for (const key of ["XDG_CACHE_HOME", "npm_config_cache", "NPM_CONFIG_CACHE", "NODE_COMPILE_CACHE",
    "BOOSTERSTATE_CARGO_HOME", "PIP_CACHE_DIR", "UV_CACHE_DIR"]) {
    assert.ok(isolated.env[key].startsWith(isolated.directory + "/"), key);
    assert.ok(!isolated.env[key].startsWith(root + "/"), key);
  }
  assert.equal(fs.readFileSync(path.join(oldCache, "sentinel"), "utf8"), "preserve");
});

test("cache isolation rejects unauthorized simulation and mismatched publishing roots", () => {
  assert.throws(() => createPublishingCacheEnvironment("/tmp/example", { DEPLOY_PACK: "1" }), /authorized root/);
  assert.throws(() => createPublishingCacheEnvironment("/tmp/example", {
    DEPLOY_PACK: "1", PUBLISH_PAYLOAD_CLEANUP: "1", PUBLISH_BUILD_ROOT: "/tmp/other",
  }), /authorization refused/);
});

test("publishing owns packing; ordinary compilation cannot launch a second packer", () => {
  const build = fs.readFileSync("build.sh", "utf8");
  const steps = build.match(/^STEPS=\(([\s\S]*?)^\)/m)[1]
    .split("\n").map(line => line.replace(/#.*/, "").trim()).filter(Boolean);
  const before = steps.slice(0, steps.indexOf("source"));
  for (const required of ["assets", "rust", "pack_node", "pack_python", "pack_maxcore", "pack_pdim"]) {
    assert.ok(before.includes(required), `${required} must finish before the source tree is packed and removed`);
  }
  assert.equal(steps[steps.indexOf("source") + 1], "remainder");
  assert.equal(steps[steps.indexOf("remainder") + 1], "finalize");

  // Caches are isolated before anything resolves or installs, recovery runs
  // before package managers are resolved, and steps run only after both.
  const toolchain = fs.readFileSync("script/deployment/toolchain.sh", "utf8");
  const run = build.slice(build.indexOf("build_all() {"));
  assert.ok(run.indexOf("isolate_publishing_caches") < run.indexOf("prepare_toolchain"));
  assert.ok(run.indexOf("prepare_toolchain") < run.indexOf("run_steps"));
  assert.ok(toolchain.indexOf("--recover") < toolchain.indexOf("for manager in npm pnpm"));
  assert.match(fs.readFileSync("script/deployment/publishing-context.sh", "utf8"), /export PUBLISH_SHELL_PACKS_CAPSULES=1/);
  assert.match(build, /bash .*image-size-gate\.sh/);
});
