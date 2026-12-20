import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  buildInventory,
  canonical,
  classifyPath,
  cleanEnvironment,
  runOwned,
  runPythonRepositoryInventory,
  sealReport,
  verifyReport,
} from "../scripts/testing/repository-verification.mjs";

test("every lifecycle stays in scope with a stable path ID and type-specific checks", () => {
  const cases = [
    ["server/routes/example.ts", "source", true],
    ["external/maxcore/server.py", "imported-source", true],
    ["tests/flow.test.mjs", "tests", true],
    ["package.json", "config", true],
    ["atlas/production.atlas", "config", true],
    ["docs/testing/README.md", "docs", false],
    ["reports/history/result.json", "report", false],
    ["archive-capsules/old/source.ts", "archive", false],
    ["dist/server/index.mjs", "generated", false],
    ["assets/logo.png", "binary", true],
  ];
  for (const [file, lifecycle, sourceInput] of cases) {
    const result = classifyPath(file);
    assert.equal(result.lifecycle, lifecycle, file);
    assert.equal(result.sourceInput, sourceInput, file);
    assert.match(result.pathId, /^file-[a-f0-9]{64}$/);
    assert.equal(result.pathId, classifyPath(file).pathId);
    assert.equal(result.scopeEvidence.status, "UNVERIFIED", file);
    assert.ok(result.scopeEvidence.checks.length > 0, file);
  }
  assert.equal(classifyPath("assets/logo.png").fileType, "binary");
  assert.equal(classifyPath("docs/testing/README.md").scopeEvidence.checks.includes("links-and-headings"), true);
});

test("report integrity detects any mutation and canonical hashing ignores object key order", () => {
  const report = sealReport({ schemaVersion: 1, mode: "preflight", checks: [{ id: "local", status: "PASS" }] });
  assert.equal(canonical({ a: 1, b: 2 }), canonical({ b: 2, a: 1 }));
  assert.equal(verifyReport(report), true);
  assert.equal(verifyReport({ ...report, mode: "full" }), false);
  assert.equal(verifyReport({ ...report, checks: [{ id: "local", status: "FAIL" }] }), false);
});

test("source and dirty-input identities change when a tracked input changes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "repository-verify-drift-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "verification@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Verification Fixture"], { cwd: root });
    await fs.mkdir(path.join(root, "server"), { recursive: true });
    await fs.writeFile(path.join(root, "server/example.ts"), "export const value = 1;\n");
    execFileSync("git", ["add", "server/example.ts"], { cwd: root });
    execFileSync("git", ["commit", "-qm", "fixture"], { cwd: root });
    const before = await buildInventory(root);
    const cleanSource = before.trackedFiles.find(row => row.path === "server/example.ts");
    assert.equal(cleanSource.hashStatus, "GIT_OBJECT_ID");
    assert.match(cleanSource.gitObjectId, /^[a-f0-9]{40,64}$/);
    await fs.writeFile(path.join(root, "server/example.ts"), "export const value = 2;\n");
    const after = await buildInventory(root);
    const changedSource = after.trackedFiles.find(row => row.path === "server/example.ts");
    assert.equal(changedSource.hashStatus, "HASHED");
    assert.notEqual(before.sourceIdentity.inputInventorySha256, after.sourceIdentity.inputInventorySha256);
    assert.notEqual(before.sourceIdentity.dirtyInputSha256, after.sourceIdentity.dirtyInputSha256);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("dirty-input identity ignores generated and documentation changes during verification", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "repository-verify-nonbehavior-drift-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "verification@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Verification Fixture"], { cwd: root });
    for (const directory of ["server", "docs", "dist/assets"]) {
      await fs.mkdir(path.join(root, directory), { recursive: true });
    }
    await fs.writeFile(path.join(root, "server/example.ts"), "export const value = 1;\n");
    await fs.writeFile(path.join(root, "docs/guide.md"), "old guide\n");
    await fs.writeFile(path.join(root, "dist/assets/app.js"), "old generated output\n");
    execFileSync("git", ["add", "server/example.ts", "docs/guide.md", "dist/assets/app.js"], { cwd: root });
    execFileSync("git", ["commit", "-qm", "fixture"], { cwd: root });

    await fs.writeFile(path.join(root, "server/example.ts"), "export const value = 2;\n");
    const beforeNonBehaviorChanges = await buildInventory(root);
    await fs.writeFile(path.join(root, "docs/guide.md"), "new guide\n");
    await fs.writeFile(path.join(root, "dist/assets/app.js"), "new generated output\n");
    await fs.mkdir(path.join(root, "reports"), { recursive: true });
    await fs.writeFile(path.join(root, "reports/run.json"), "{\"generated\":true}\n");
    const afterNonBehaviorChanges = await buildInventory(root);
    const updatedGuide = afterNonBehaviorChanges.trackedFiles.find(row => row.path === "docs/guide.md");
    const untrackedReport = afterNonBehaviorChanges.untrackedFiles.find(row => row.path === "reports/run.json");

    assert.equal(
      afterNonBehaviorChanges.sourceIdentity.inputInventorySha256,
      beforeNonBehaviorChanges.sourceIdentity.inputInventorySha256,
    );
    assert.equal(
      afterNonBehaviorChanges.sourceIdentity.dirtyInputSha256,
      beforeNonBehaviorChanges.sourceIdentity.dirtyInputSha256,
    );
    assert.notEqual(afterNonBehaviorChanges.sourceIdentity.inventorySha256,
      beforeNonBehaviorChanges.sourceIdentity.inventorySha256);
    assert.notEqual(afterNonBehaviorChanges.completeInventorySha256,
      beforeNonBehaviorChanges.completeInventorySha256);
    assert.equal(updatedGuide.hashStatus, "HASHED");
    assert.equal(updatedGuide.scopeEvidence.status, "UNVERIFIED");
    assert.ok(updatedGuide.scopeEvidence.checks.includes("links-and-headings"));
    assert.equal(untrackedReport.sourceInput, false);
    assert.equal(untrackedReport.scopeEvidence.status, "UNVERIFIED");
    assert.ok(untrackedReport.scopeEvidence.checks.includes("source-and-run-provenance"));
    assert.equal(afterNonBehaviorChanges.untrackedPathCount, 1);
    assert.equal(afterNonBehaviorChanges.untrackedInputFiles.length, 0);

    await fs.writeFile(path.join(root, "server/example.ts"), "export const value = 3;\n");
    const afterSourceChange = await buildInventory(root);
    assert.notEqual(afterSourceChange.sourceIdentity.inputInventorySha256,
      afterNonBehaviorChanges.sourceIdentity.inputInventorySha256);
    assert.notEqual(afterSourceChange.sourceIdentity.dirtyInputSha256,
      afterNonBehaviorChanges.sourceIdentity.dirtyInputSha256);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("missing generated outputs stay inventoried without masking missing behavior inputs", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "repository-verify-generated-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "verification@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Verification Fixture"], { cwd: root });
    await fs.mkdir(path.join(root, "server"), { recursive: true });
    await fs.mkdir(path.join(root, "dist", "assets"), { recursive: true });
    await fs.writeFile(path.join(root, "server", "example.ts"), "export const value = 1;\n");
    await fs.writeFile(path.join(root, "dist", "assets", "old.js"), "export {};\n");
    execFileSync("git", ["add", "server/example.ts", "dist/assets/old.js"], { cwd: root });
    execFileSync("git", ["commit", "-qm", "fixture"], { cwd: root });

    await fs.rm(path.join(root, "dist", "assets", "old.js"));
    const generatedMissing = await buildInventory(root);
    assert.deepEqual(generatedMissing.missingTrackedPaths, ["dist/assets/old.js"]);
    assert.deepEqual(generatedMissing.missingBehaviorPaths, []);
    assert.deepEqual(generatedMissing.missingNonBehavioralPaths, ["dist/assets/old.js"]);
    assert.equal(generatedMissing.trackedFiles.find(row => row.path === "dist/assets/old.js").scopeEvidence.status, "UNVERIFIED");

    await fs.rm(path.join(root, "server", "example.ts"));
    const behaviorMissing = await buildInventory(root);
    assert.deepEqual(behaviorMissing.missingBehaviorPaths, ["server/example.ts"]);
    assert.deepEqual(behaviorMissing.missingNonBehavioralPaths, ["dist/assets/old.js"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("bounded command timeout terminates its process group and retains the log", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "repository-verify-timeout-"));
  const logPath = path.join(root, "timeout.log");
  try {
    const result = await runOwned(process.execPath, ["-e", "console.log('started'); setInterval(() => {}, 1000)"], {
      cwd: root,
      timeoutMs: 1000,
      logPath,
      env: cleanEnvironment(),
    });
    assert.equal(result.status, "FAIL");
    assert.equal(result.timedOut, true);
    assert.notEqual(result.exitCode, 0);
    assert.match(await fs.readFile(logPath, "utf8"), /started/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("missing executable is reported as blocked rather than passed", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "repository-verify-missing-"));
  try {
    const result = await runOwned("repository-verification-command-that-does-not-exist", [], {
      cwd: root,
      timeoutMs: 1000,
      logPath: path.join(root, "missing.log"),
      env: cleanEnvironment(),
    });
    assert.equal(result.status, "BLOCKED");
    assert.equal(result.exitCode, 127);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("dev completion runs a full local Python inventory bound to the verified source identity", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "repository-python-understanding-"));
  const runDirectory = path.join(root, ".local", "repository-verification", "runs", "fixture");
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "verification@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Verification Fixture"], { cwd: root });
    await fs.writeFile(path.join(root, ".gitignore"), ".local/\n");
    await fs.writeFile(path.join(root, "main.py"), "def run(value):\n    return value\n");
    for (const file of [
      "production_audit.py",
      "production_audit_ai.py",
      "production_audit_understand.py",
    ]) {
      await fs.copyFile(path.resolve(file), path.join(root, file));
    }
    execFileSync("git", ["add", ".gitignore", "main.py", "production_audit.py",
      "production_audit_ai.py", "production_audit_understand.py"], { cwd: root });
    execFileSync("git", ["commit", "-qm", "fixture"], { cwd: root });
    const inventory = await buildInventory(root);
    const report = {
      mode: "dev",
      sourceIdentity: inventory.sourceIdentity,
      checks: [{ id: "source-drift", status: "PASS" }],
    };

    const result = await runPythonRepositoryInventory({ root, runDirectory, report });

    assert.equal(result.status, "GENERATED", result.reason);
    assert.equal(result.sourceIdentityMatches, true);
    const dossier = JSON.parse(await fs.readFile(path.join(root, result.reportPath), "utf8"));
    assert.equal(result.role, "supplemental-local-inventory");
    assert.equal(result.readinessImpact, "NONE");
    assert.equal(dossier.scan_scope.external_analysis, false);
    assert.equal((await fs.stat(path.join(root, result.reportDirectory))).mode & 0o777, 0o700);
    assert.deepEqual(dossier.scan_scope.verification_source_identity, {
      inputInventorySha256: inventory.sourceIdentity.inputInventorySha256,
      dirtyInputSha256: inventory.sourceIdentity.dirtyInputSha256,
    });
    assert.equal(dossier.modules["main.py"].symbols[0].qualname, "run");
    const stale = await runPythonRepositoryInventory({
      root,
      runDirectory,
      report,
      runner: async () => ({ status: "PASS", exitCode: 0, timedOut: false, durationMs: 1 }),
      inventoryBuilder: async () => ({
        sourceIdentity: {
          inputInventorySha256: "0".repeat(64),
          dirtyInputSha256: "1".repeat(64),
        },
      }),
    });
    assert.equal(stale.status, "STALE");
    assert.equal(stale.sourceIdentityMatches, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("explicit cancellation returns after terminating the owned process group", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "repository-verify-cancel-"));
  const controller = new AbortController();
  try {
    const resultPromise = runOwned(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      cwd: root,
      timeoutMs: 10_000,
      logPath: path.join(root, "cancel.log"),
      env: cleanEnvironment(),
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 100).unref();
    const result = await resultPromise;
    assert.equal(result.status, "FAIL");
    assert.equal(result.interrupted, true);
    assert.equal(result.timedOut, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("npm development command does not wait for repository analysis before application startup", async () => {
  const project = JSON.parse(await fs.readFile("package.json", "utf8"));
  const command = project.scripts.dev;
  const launcher = await fs.readFile("scripts/start-dev.sh", "utf8");
  assert.equal(command, "bash scripts/start-dev.sh");
  assert.equal(project.scripts["completion:understand:python"],
    "python3 production_audit_understand.py");
  const readinessGate = launcher.indexOf('if [[ "$_READINESS_STATUS" != "0" ]]');
  const completionAnalysis = launcher.indexOf("node scripts/testing/repository-verification.mjs dev &");
  assert.ok(readinessGate >= 0);
  assert.ok(completionAnalysis > readinessGate);
  assert.match(launcher, /wait -n -p _EXITED_PID/);
  assert.match(launcher, /_stop_owned "\$_VERIFICATION_PID"/);
  const verification = await fs.readFile("scripts/testing/repository-verification.mjs", "utf8");
  assert.match(verification, /runPythonRepositoryInventory\(\{ root, runDirectory, report \}\)/);
  assert.match(verification, /timeoutMs: 180_000/);
});

test("preflight command environment excludes application credentials", () => {
  const environment = cleanEnvironment();
  assert.deepEqual(Object.keys(environment).sort(),
    ["CI", "GIT_OPTIONAL_LOCKS", "HOME", "LANG", "PATH", "TMPDIR"].sort());
  assert.equal(environment.GIT_OPTIONAL_LOCKS, "0");
  assert.equal(Object.hasOwn(environment, "DATABASE_URL"), false);
  assert.equal(Object.hasOwn(environment, "STRIPE_SECRET_KEY"), false);
});
