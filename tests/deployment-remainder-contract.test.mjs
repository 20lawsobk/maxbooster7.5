import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

test("the build packs the application remainder before finalizing", () => {
  const steps = fs.readFileSync("build.sh", "utf8").match(/^STEPS=\(([\s\S]*?)^\)/m)[1]
    .split("\n").map(line => line.replace(/#.*/, "").trim()).filter(Boolean);
  assert.deepEqual(steps.slice(steps.indexOf("source")), ["source", "remainder", "finalize"]);

  // start.sh restores the remainder capsule into the application root.
  const start = fs.readFileSync("start.sh", "utf8");
  assert.match(start, /'app_remainder app_remainder \. \.pdim-restored-app'/);

  const shell = fs.readFileSync("build.sh", "utf8");
  assert.match(shell, /step_remainder\(\)\s*\{/);
  assert.match(shell, /node dist\/publish-capsules\.mjs remainder app_remainder\.pdim/);
  assert.match(shell, /Required startup capsule or manifest missing/);
  assert.match(shell, /Required runtime social-awareness registry missing/);
  assert.match(shell, /cp shared\/social-platform-optimization\.json \\\s+"\$DEPLOY_STATE_DIR\/social-platform-optimization\.json"/);
  assert.match(shell, /cp "\$DEPLOY_STATE_DIR\/social-platform-optimization\.json" \\\s+shared\/social-platform-optimization\.json/);
  const packer = fs.readFileSync("script/publish-capsules.ts", "utf8");
  assert.match(packer, /mode === "remainder"/);
  assert.match(packer, /preserveSource: false/);
});

test("active deployment packs, verifies, and restores the application remainder", () => {
  const build = fs.readFileSync("script/build.ts", "utf8");
  const deployBuild = fs.readFileSync("deploy/build.sh", "utf8");
  const restore = fs.readFileSync("deploy/restore-runtime.sh", "utf8");
  const imageArtifacts = fs.readFileSync("deploy/required-artifacts.txt", "utf8");
  const restoredArtifacts = fs.readFileSync("deploy/required-restored-artifacts.txt", "utf8");

  const runtimePack = build.indexOf('await publishCapsule(root, "directory"');
  const sourcePack = build.indexOf('root, "source", "source.pdim"');
  const remainderPack = build.indexOf('root, "remainder", "app_remainder.pdim"');
  const verify = build.indexOf("await verifyBuildCapsules({ root })");
  const complete = build.indexOf("transaction.complete()");
  assert.ok(
    runtimePack >= 0 && runtimePack < sourcePack && sourcePack < remainderPack,
    "runtime capsules and manual source archive must be packed before the startup remainder",
  );
  assert.ok(remainderPack < verify && verify < complete, "the recovery journal commits only after all capsules verify");
  assert.match(build, /beginDeploymentPack\(root\)/);
  assert.match(build, /transaction\.preserveMembers\(sourceMembers, "source\.pdim"\)/);
  assert.match(build, /transaction\.preserveMembers\(remainderMembers, "app_remainder\.pdim"\)/);
  assert.match(build, /transaction\.recordCapsule\(record\)/);
  assert.match(build, /const runtimeRegistryPath = path\.join\(root, "shared\/social-platform-optimization\.json"\)/);
  assert.match(build, /fs\.writeFileSync\(runtimeRegistryPath, runtimeRegistry\)/);
  assert.match(deployBuild, /node script\/lib\/deploymentPackRecovery\.mjs --recover "\$ROOT"/);
  assert.ok(
    deployBuild.indexOf("deploymentPackRecovery.mjs --recover") <
      deployBuild.indexOf('run_step "Install root dependencies" npm ci'),
    "recovery must run before dependency installation",
  );
  assert.match(restore, /restore_one app_remainder\.pdim app_remainder\.manifest\.json \. \.pdim-restored-app-remainder/);
  assert.match(imageArtifacts, /^app_remainder\.pdim$/m);
  assert.match(imageArtifacts, /^app_remainder\.manifest\.json$/m);
  assert.match(restoredArtifacts, /^source\.pdim$/m);
  assert.match(restoredArtifacts, /^source\.manifest\.json$/m);
  assert.doesNotMatch(imageArtifacts, /^dist\/cluster\.mjs$/m);
  assert.match(restoredArtifacts, /^\.pdim-restored-app-remainder$/m);
  assert.match(restoredArtifacts, /^dist\/cluster\.mjs$/m);
  assert.match(restoredArtifacts, /^dist\/public\/index\.html$/m);
});

test("remainder inventory retains pre-restore modules and selects runtime assets", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "maxbooster-remainder-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = [
    "dist/deployment/restore-one.mjs",
    "dist/deployment/capacity.mjs",
    "dist/pdim-restore.mjs",
    "dist/index.mjs",
    "dist/public/index.html",
    "source.pdim",
    "source.manifest.json",
    "shared/social-platform-optimization.json",
    "build.sh",
    ".node_bin/node",
    "node_modules.pdim",
    "node_modules.manifest.json",
    "scripts/port-contract.sh",
    "scripts/redis-supervisor.sh",
    "deploy/start.sh",
    "deploy/restore-runtime.sh",
    "deploy/required-artifacts.txt",
    "script/lib/deploymentPackRecovery.mjs",
    ".deployment-capsule-cache/node_modules.pdim",
    ".app_remainder_pdim.filelist",
    "app_remainder.pdim.partial",
    ".pdim-scratch-external_maxcore-123/external/maxcore/.agents/memory/MEMORY.md",
    ".pdim-cluster-test-123/cluster-fixture.mjs",
  ];
  for (const file of files) {
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, "fixture");
  }
  fs.writeFileSync(path.join(root, ".dockerignore"), "");
  const bundled = await build({
    entryPoints: ["script/lib/dockerignoreScan.ts"],
    bundle: true, platform: "node", format: "esm", target: "node22",
    write: false, logLevel: "silent",
  });
  const scanner = path.join(root, "scanner.mjs");
  fs.writeFileSync(scanner, bundled.outputFiles[0].contents);
  const { computeRemainingAppMembers } = await import(pathToFileURL(scanner).href);
  const members = computeRemainingAppMembers(root);
  for (const required of ["dist/index.mjs", "dist/public/index.html",
    "source.pdim", "source.manifest.json", "shared/social-platform-optimization.json",
    "scripts/redis-supervisor.sh"]) {
    assert.ok(members.includes(required), `missing runtime member ${required}`);
  }
  for (const bootstrap of ["dist/deployment/restore-one.mjs",
    "dist/deployment/capacity.mjs", "dist/pdim-restore.mjs",
    "build.sh", ".node_bin/node", "node_modules.pdim",
    "node_modules.manifest.json", "scripts/port-contract.sh",
    "deploy/start.sh", "deploy/restore-runtime.sh",
    "deploy/required-artifacts.txt", "script/lib/deploymentPackRecovery.mjs",
    ".deployment-capsule-cache/node_modules.pdim",
    ".app_remainder_pdim.filelist", "app_remainder.pdim.partial"]) {
    assert.ok(!members.includes(bootstrap), `bootstrap must remain outside capsule: ${bootstrap}`);
  }
  for (const scratch of files.filter(file => file.startsWith(".pdim-"))) {
    assert.ok(!members.includes(scratch), `private scratch must not enter capsule: ${scratch}`);
    assert.equal(fs.readFileSync(path.join(root, scratch), "utf8"), "fixture",
      "selection must preserve the unrelated scratch tree");
  }
});
