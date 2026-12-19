import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  beginDeploymentPack,
  deploymentPackStateDirectory,
  recoverDeploymentPack,
  RECOVERY_HELPER_PATH,
} from "../../script/lib/deploymentPackRecovery.mjs";
import { MODEL_RELEASE_MANIFEST, validateModelRelease } from "../../script/lib/modelRelease.js";
import { computeRemainingAppMembers } from "../../script/lib/dockerignoreScan.js";
import { packCapsule } from "../../script/lib/capsulePack.js";

// No application, DB, network, or real workspace payload is started/touched.
// Real capsule API + tar/zstd run in disposable isolated directories.
const hasZstd = spawnSync("zstd", ["--version"], { stdio: "ignore" }).status === 0;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-pack-reentry-"));
  roots.push(root);
  const files = new Map<string, Buffer>();
  function write(relative: string, value: string | Buffer) {
    const bytes = Buffer.from(value);
    files.set(relative, bytes);
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), bytes);
  }
  const content = Buffer.from("small authentic fixture checkpoint\n".repeat(128));
  const sha256 = createHash("sha256").update(content).digest("hex");
  const weights = "external/maxcore/artifacts/ai-training-server/ai_model/weights";
  write(`${weights}/model.corrupt`, content);
  files.delete(`${weights}/model.corrupt`); // intentionally excluded from the runtime capsule
  write(`${weights}/model.pt`, content);
  write(MODEL_RELEASE_MANIFEST, JSON.stringify({
    schemaVersion: 2,
    path: `${weights}/model.pt`, bytes: content.length, sha256,
    capability: "numerical-inference", qualityClaim: "not-evaluated",
  }));
  write("external/maxcore/source.py", "print('serving source')\n");
  write("external/pdim/source.py", "print('pdim source')\n");
  write("python_runtime/bin/python3", "fixture executable bytes\n");
  fs.chmodSync(path.join(root, "python_runtime/bin/python3"), 0o755);
  write("node_modules/fixture-package/index.js", "export const actual = 42;\n");
  for (let index = 0; index < 500; index++) {
    write(`node_modules/fixture-${index}.js`, `export const fixture${index} = ${index};\n`);
  }
  fs.mkdirSync(path.join(root, "node_modules/.bin"));
  fs.symlinkSync("../fixture-package/index.js", path.join(root, "node_modules/.bin/fixture"));
  write("server/index.ts", "export const source = 'real fixture';\n");
  write("client/index.html", "<!doctype html><title>fixture</title>\n");
  write("script/build.ts", "// build source fixture\n");
  write("dist/index.mjs", "export const compiled = true;\n");
  write("dist/pdim-restore.mjs", fs.readFileSync(path.resolve("dist/pdim-restore.mjs")));
  write(RECOVERY_HELPER_PATH, fs.readFileSync(path.resolve(RECOVERY_HELPER_PATH)));
  write(".dockerignore", fs.readFileSync(path.join(process.cwd(), ".dockerignore"), "utf8"));
  return { root, files, weights };
}

function runPacking(root: string, scenario: string) {
  const helper = pathToFileURL(path.resolve(RECOVERY_HELPER_PATH)).href;
  const packer = pathToFileURL(path.resolve("script/lib/capsulePack.ts")).href;
  // The child actually dies with SIGKILL at pack boundaries; no finally/exit
  // hook repairs its sources. Recovery runs as a fresh dependency-free Node.
  const worker = path.join(root, ".pack-worker.mjs");
  fs.writeFileSync(worker, `
    import { beginDeploymentPack } from ${JSON.stringify(helper)};
    import { packCapsule, packCapsuleMembers, MAXCORE_CAPSULE_EXCLUDE_PATHS } from ${JSON.stringify(packer)};
    const root = ${JSON.stringify(root)};
    const transaction = beginDeploymentPack(root);
    const targets = [
      ["external/maxcore", "external_maxcore.pdim"],
      ["node_modules", "node_modules.pdim"],
      ["python_runtime", "python_runtime.pdim"],
      ["external/pdim", "external_pdim.pdim"],
    ];
    for (const [dir, capsule] of targets) {
      await packCapsule({ root, dir, capsule, threads: 1,
        excludePaths: dir === "external/maxcore" ? MAXCORE_CAPSULE_EXCLUDE_PATHS : [],
        onCapsuleReady: result => transaction.recordCapsule({
          capsule, sha256: result.sha256, compression: result.compression,
        }) });
      if (${JSON.stringify(scenario)} === "one") process.kill(process.pid, "SIGKILL");
    }
    const sourceMembers = ["server/index.ts", "client/index.html"];
    transaction.preserveMembers(sourceMembers, "source.pdim");
    const source = packCapsuleMembers({ root, members: sourceMembers, capsule: "source.pdim", threads: 1,
      onCapsuleReady: result => transaction.recordCapsule({
        capsule: "source.pdim", sha256: result.sha256, compression: result.compression,
      }) });
    await source;
    const members = ["script/build.ts", "dist/index.mjs", "source.pdim", "source.manifest.json"];
    transaction.preserveMembers(members, "app_remainder.pdim");
    const remainder = packCapsuleMembers({ root, members, capsule: "app_remainder.pdim", threads: 1,
      onCapsuleReady: result => transaction.recordCapsule({
        capsule: "app_remainder.pdim", sha256: result.sha256, compression: result.compression,
      }) });
    if (${JSON.stringify(scenario)} === "remainder-start") process.kill(process.pid, "SIGKILL");
    await remainder;
    if (${JSON.stringify(scenario)} === "complete") transaction.complete();
    process.kill(process.pid, "SIGKILL");
  `);
  const child = spawnSync(process.execPath, ["--import", "tsx", worker], {
    cwd: process.cwd(), encoding: "utf8", timeout: 60_000,
  });
  expect(child.signal, child.stderr + child.stdout).toBe("SIGKILL");
}

function recoverInFreshNode(root: string) {
  execFileSync(process.execPath, [
    path.join(root, RECOVERY_HELPER_PATH), "--recover", root,
  ], { encoding: "utf8" });
}

describe("deployment capsule build reentry (real tar/zstd)", () => {
  for (const scenario of ["one", "remainder-start", "remainder", "complete"]) {
    it.skipIf(!hasZstd)(`restores all build inputs after SIGKILL at ${scenario} pack boundary`, () => {
      const { root, files, weights } = fixture();
      runPacking(root, scenario);
      expect(fs.existsSync(path.join(root, MODEL_RELEASE_MANIFEST))).toBe(false);
      expect(fs.existsSync(path.join(root, weights, "model.corrupt"))).toBe(false);
      if (scenario === "remainder" || scenario === "complete") {
        expect(fs.existsSync(path.join(root, "server/index.ts"))).toBe(false);
      }
      if (scenario !== "one") {
        expect(fs.existsSync(path.join(root, "node_modules"))).toBe(false);
      }
      // Bootstrap helper itself must not have been packed.
      expect(fs.existsSync(path.join(root, RECOVERY_HELPER_PATH))).toBe(true);
      recoverInFreshNode(root);
      for (const [relative, bytes] of files) {
        expect(fs.readFileSync(path.join(root, relative)), relative).toEqual(bytes);
      }
      expect(fs.readlinkSync(path.join(root, "node_modules/.bin/fixture"))).toBe("../fixture-package/index.js");
      expect(fs.statSync(path.join(root, "python_runtime/bin/python3")).mode & 0o777).toBe(0o755);
      expect(validateModelRelease(root).bytes).toBe(files.get(`${weights}/model.pt`)!.length);
      expect(recoverDeploymentPack(root)).toBe(false);
      // A second genuine destructive build can snapshot the recovered sources.
      runPacking(root, "complete");
      recoverInFreshNode(root);
      expect(validateModelRelease(root).bytes).toBe(files.get(`${weights}/model.pt`)!.length);
    }, 120_000);
  }

  it("does not ship backup bytes through the existing dockerignore scanner", () => {
    const { root } = fixture();
    beginDeploymentPack(root);
    const state = path.join(root, ".deployment-pack-state/transaction");
    expect(fs.existsSync(path.join(state, "sources"))).toBe(false);
    expect(fs.statSync(path.join(state, "journal.json")).size).toBeLessThan(1024 * 1024);
    expect(computeRemainingAppMembers(root).some((member) => member.startsWith(".deployment-pack-state/"))).toBe(false);
    recoverDeploymentPack(root);
  });

  it("cleans an interrupted legacy preparing journal without touching source inputs", () => {
    const { root } = fixture();
    const env = {
      ...process.env,
      DEPLOY_PACK: "1",
      PUBLISH_PAYLOAD_CLEANUP: "1",
      PUBLISH_BUILD_ROOT: root,
    };
    const recovery = deploymentPackStateDirectory(root, env);
    const original = fs.readFileSync(path.join(root, "node_modules/fixture-package/index.js"));
    fs.mkdirSync(path.join(recovery, "sources/node_modules"), { recursive: true });
    fs.writeFileSync(path.join(recovery, "sources/node_modules/partial"), "incomplete copy");
    fs.writeFileSync(path.join(recovery, "journal.json"), JSON.stringify({
      schemaVersion: 1,
      root,
      ownerPid: 0,
      ownerIdentity: null,
      phase: "preparing",
      directories: ["node_modules"],
      members: [],
    }));
    const previous = {
      DEPLOY_PACK: process.env.DEPLOY_PACK,
      PUBLISH_PAYLOAD_CLEANUP: process.env.PUBLISH_PAYLOAD_CLEANUP,
      PUBLISH_BUILD_ROOT: process.env.PUBLISH_BUILD_ROOT,
    };
    Object.assign(process.env, {
      DEPLOY_PACK: env.DEPLOY_PACK,
      PUBLISH_PAYLOAD_CLEANUP: env.PUBLISH_PAYLOAD_CLEANUP,
      PUBLISH_BUILD_ROOT: env.PUBLISH_BUILD_ROOT,
    });
    try {
      expect(recoverDeploymentPack(root)).toBe(true);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(fs.readFileSync(path.join(root, "node_modules/fixture-package/index.js"))).toEqual(original);
    expect(fs.existsSync(recovery)).toBe(false);
  });

  it.skipIf(!hasZstd)("merges a partially removed dependency tree with existing symlinks", async () => {
    const { root } = fixture();
    const transaction = beginDeploymentPack(root);
    await packCapsule({
      root,
      dir: "node_modules",
      capsule: "node_modules.pdim",
      threads: 1,
      onCapsuleReady: result => transaction.recordCapsule({
        capsule: "node_modules.pdim", sha256: result.sha256, compression: result.compression,
      }),
    });

    // Model a build killed during recursive source removal: one existing
    // package-manager link and a later edit survive in the target directory.
    fs.mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true });
    fs.symlinkSync("../fixture-package/index.js", path.join(root, "node_modules/.bin/fixture"));
    fs.writeFileSync(path.join(root, "node_modules/owner-edit.js"), "preserve this edit");

    expect(recoverDeploymentPack(root)).toBe(true);
    expect(fs.readlinkSync(path.join(root, "node_modules/.bin/fixture"))).toBe("../fixture-package/index.js");
    expect(fs.readFileSync(path.join(root, "node_modules/owner-edit.js"), "utf8")).toBe("preserve this edit");
    expect(fs.readFileSync(path.join(root, "node_modules/fixture-package/index.js"), "utf8"))
      .toBe("export const actual = 42;\n");
  });

  it.skipIf(!hasZstd)("preserves later edits and fully enforces checkpoint validation after recovery", async () => {
    const { root, weights } = fixture();
    const transaction = beginDeploymentPack(root);
    await packCapsule({
      root, dir: "external/maxcore", capsule: "external_maxcore.pdim", threads: 1,
      onCapsuleReady: result => transaction.recordCapsule({
        capsule: "external_maxcore.pdim", sha256: result.sha256, compression: result.compression,
      }),
    });
    transaction.preserveMembers(["server/index.ts"], "source.pdim");
    fs.mkdirSync(path.join(root, weights), { recursive: true });
    fs.writeFileSync(path.join(root, weights, "model.pt"), "changed checkpoint");
    fs.writeFileSync(path.join(root, "server/index.ts"), "new edit");
    recoverDeploymentPack(root);
    expect(fs.readFileSync(path.join(root, "server/index.ts"), "utf8")).toBe("new edit");
    expect(() => validateModelRelease(root)).toThrow(/checkpoint size mismatch/);
  });

  it.skipIf(!hasZstd)("fails closed on a missing capsule without deleting recovery metadata", async () => {
    const { root } = fixture();
    const transaction = beginDeploymentPack(root);
    await packCapsule({
      root, dir: "external/maxcore", capsule: "external_maxcore.pdim", threads: 1,
      onCapsuleReady: result => transaction.recordCapsule({
        capsule: "external_maxcore.pdim", sha256: result.sha256, compression: result.compression,
      }),
    });
    const directory = path.join(root, ".deployment-pack-state/transaction");
    fs.rmSync(path.join(root, "external_maxcore.pdim"));
    expect(() => recoverDeploymentPack(root)).toThrow(/missing or unsafe/);
    expect(fs.existsSync(path.join(directory, "journal.json"))).toBe(true);
    expect(fs.existsSync(path.join(root, "external/maxcore"))).toBe(false);
  });

  it("rejects journal traversal before restoration", () => {
    const { root } = fixture();
    beginDeploymentPack(root);
    const journalPath = path.join(root, ".deployment-pack-state/transaction/journal.json");
    const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
    journal.memberSets = [{ capsule: "source.pdim", members: ["../escape"] }];
    fs.writeFileSync(journalPath, JSON.stringify(journal));
    expect(() => recoverDeploymentPack(root)).toThrow(/Invalid deployment pack recovery path/);
  });
  it("does not confuse a reused PID from another boot with an active build", () => {
    const { root } = fixture();
    beginDeploymentPack(root);
    const journalPath = path.join(root, ".deployment-pack-state/transaction/journal.json");
    const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
    journal.ownerPid = process.ppid; // live, but not the recorded packing owner
    journal.ownerIdentity = "another-boot:123";
    fs.writeFileSync(journalPath, JSON.stringify(journal));
    expect(recoverDeploymentPack(root)).toBe(true);
  });
});