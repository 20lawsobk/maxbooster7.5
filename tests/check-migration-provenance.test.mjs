import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const checker = resolve("scripts/check-migration-provenance.mjs");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "migration-provenance-"));
  mkdirSync(join(root, "meta"));
  writeFileSync(join(root, "0001_generated.sql"), "CREATE TABLE generated (id int);\n");
  writeFileSync(join(root, "0002_standalone.sql"), "CREATE TABLE standalone (id int);\n");
  writeFileSync(join(root, "meta/_journal.json"), JSON.stringify({
    entries: [{ tag: "0001_generated" }],
  }));
  const standaloneSql = "CREATE TABLE standalone (id int);\n";
  writeFileSync(join(root, "meta/_standalone.json"), JSON.stringify({
    schema: 1,
    databaseState: "unverified",
    entries: [{
      name: "0002_standalone.sql",
      sha256: createHash("sha256").update(standaloneSql).digest("hex"),
    }],
  }));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function run(root) {
  return spawnSync(process.execPath, [checker, root], { encoding: "utf8" });
}

test("migration inventory separates Drizzle from standalone SQL without asserting deployment", t => {
  const result = run(fixture(t));
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.inventory.complete, true);
  assert.equal(report.inventory.drizzleCount, 1);
  assert.equal(report.inventory.standaloneCount, 1);
  assert.equal(report.databaseApplication.state, "unverified");
  assert.equal(report.databaseApplication.productionReleaseReady, false);
});

test("migration inventory fails when standalone SQL changes without an updated hash", t => {
  const root = fixture(t);
  writeFileSync(join(root, "0002_standalone.sql"), "DROP TABLE standalone;\n");
  const result = run(root);
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout).inventory.hashMismatches, ["0002_standalone.sql"]);
});

test("migration inventory fails for unclassified SQL and stale journal entries", t => {
  const root = fixture(t);
  writeFileSync(join(root, "0003_unknown.sql"), "SELECT 1;\n");
  const journalPath = join(root, "meta/_journal.json");
  writeFileSync(journalPath, JSON.stringify({
    entries: [{ tag: "0001_generated" }, { tag: "0004_missing" }],
  }));
  const result = run(root);
  assert.equal(result.status, 1);
  const inventory = JSON.parse(result.stdout).inventory;
  assert.deepEqual(inventory.unclassifiedFiles, ["0003_unknown.sql"]);
  assert.deepEqual(inventory.missingFiles, ["0004_missing.sql"]);
});
