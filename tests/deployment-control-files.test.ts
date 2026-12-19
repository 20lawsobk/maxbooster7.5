import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { computeRemainingAppMembers } from "../script/lib/dockerignoreScan.js";
import {
  DEPLOYMENT_CONTROL_FILES,
  DEPLOYMENT_CONTROL_DIRECTORIES,
} from "../script/lib/deploymentControlFiles.js";
import { packCapsuleMembers } from "../script/lib/capsulePack.js";

test("real packing preserves publishing manifests and npm can still read package.json", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deployment-control-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const before = new Map<string, string>();
  for (const name of DEPLOYMENT_CONTROL_FILES) {
    const content = name === "package.json"
      ? JSON.stringify({ name: "capsule-check", scripts: { check: "node -e \"console.log('manifest-readable')\"" } })
      : `fixture-${name}\n`;
    before.set(name, content);
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist/index.mjs"), "export const ready = true;\n");
  fs.mkdirSync(path.join(root, "server"));
  fs.writeFileSync(path.join(root, "server/package.json"), '{"type":"module"}');
  const members = computeRemainingAppMembers(root);
  assert.deepEqual(members, ["dist/index.mjs", "server/package.json"]);
  await packCapsuleMembers({ root, members, capsule: "app_remainder.pdim", threads: 1 });
  for (const [name, content] of before) {
    assert.equal(fs.readFileSync(path.join(root, name), "utf8"), content);
  }
  assert.equal(fs.existsSync(path.join(root, "dist/index.mjs")), false);
  assert.equal(execFileSync("tar", ["--zstd", "-tf", path.join(root, "app_remainder.pdim")],
    { encoding: "utf8" }).trim(), "dist/index.mjs\nserver/package.json");
  assert.match(execFileSync("npm", ["run", "check"], {
    cwd: root, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: root, CI: "true" },
  }), /manifest-readable/);
});

test("direct member lists cannot delete protected root files", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deployment-control-guard-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of DEPLOYMENT_CONTROL_FILES) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), "unchanged");
    for (const member of [file, `./${file}`, `nested/../${file}`]) {
      await assert.rejects(packCapsuleMembers({
        root, members: [member], capsule: "app_remainder.pdim", threads: 1,
      }), /Refusing to capsule deployment control path/);
    }
    assert.equal(fs.readFileSync(path.join(root, file), "utf8"), "unchanged");
  }
  assert.equal(fs.existsSync(path.join(root, "app_remainder.pdim")), false);
});

test("application remainder packing rejects direct members from protected directories", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deployment-control-directory-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const directory of DEPLOYMENT_CONTROL_DIRECTORIES) {
    const file = path.join(directory, "must-stay");
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), "protected");
    await assert.rejects(packCapsuleMembers({
      root, members: [file], capsule: "app_remainder.pdim", threads: 1,
    }), /Refusing to capsule deployment control path/);
    assert.equal(fs.readFileSync(path.join(root, file), "utf8"), "protected");
  }
});

test("app remainder restores with the production helper and merges existing files", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deployment-remainder-restore-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (relative: string, contents: string) => {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  };

  write(".dockerignore", "tests/preserved.txt\n");
  write("dist/cluster.mjs", "export const ready = true;\n");
  write("dist/public/index.html", "<main>restored</main>\n");
  write("shared/social-platform-optimization.json", "{\"version\":1}\n");
  write("source.pdim", "compressed source archive\n");
  write("source.manifest.json", "{\"autoRestore\":false}\n");
  write("tests/preserved.txt", "existing file stays in place\n");
  write("dist/pdim-restore.mjs", fs.readFileSync("dist/pdim-restore.mjs", "utf8"));
  write("dist/deployment/restore-one.mjs", fs.readFileSync("script/deployment/restore-one.mjs", "utf8"));

  const members = computeRemainingAppMembers(root);
  const requiredRemainderFiles = fs.readFileSync("deploy/required-restored-artifacts.txt", "utf8")
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry && !entry.startsWith("#") && !entry.includes(".pdim-restored"));
  assert.ok(requiredRemainderFiles.includes("dist/cluster.mjs"));
  await packCapsuleMembers({
    root, members, capsule: "app_remainder.pdim", threads: 1,
  });
  for (const file of [
    "dist/cluster.mjs",
    "dist/public/index.html",
    "shared/social-platform-optimization.json",
    "source.pdim",
    "source.manifest.json",
  ]) {
    assert.equal(fs.existsSync(path.join(root, file)), false, `${file} should live in the capsule until startup`);
  }

  const restored = spawnSync(process.execPath, [
    "dist/deployment/restore-one.mjs",
    "app_remainder.pdim",
    "app_remainder.manifest.json",
    ".",
    ".pdim-restored-app-remainder",
  ], { cwd: root, encoding: "utf8", timeout: 60_000 });
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(fs.readFileSync(path.join(root, "dist/cluster.mjs"), "utf8"), "export const ready = true;\n");
  assert.equal(fs.readFileSync(path.join(root, "dist/public/index.html"), "utf8"), "<main>restored</main>\n");
  assert.equal(fs.readFileSync(path.join(root, "shared/social-platform-optimization.json"), "utf8"), "{\"version\":1}\n");
  assert.equal(fs.readFileSync(path.join(root, "source.pdim"), "utf8"), "compressed source archive\n");
  assert.equal(fs.readFileSync(path.join(root, "source.manifest.json"), "utf8"), "{\"autoRestore\":false}\n");
  assert.equal(fs.readFileSync(path.join(root, "tests/preserved.txt"), "utf8"), "existing file stays in place\n");
  assert.equal(fs.existsSync(path.join(root, ".pdim-restored-app-remainder")), true);
});