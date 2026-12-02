import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseReportPointer, reportPath } from "../scripts/testing/report-artifact-storage.mjs";

test("report pointer accepts only a path-bound content-addressed generation", () => {
  const relativePath = "reports/test-verification/completion-plan.json";
  const sha256 = "a".repeat(64);
  const pointer = {
    schemaVersion: 1,
    provider: "replit-app-storage",
    sourcePath: relativePath,
    objectKey: `maxbooster/report-artifacts/v1/completion-plan/${sha256}.json`,
    generation: "42",
    sizeBytes: 12,
    sha256,
    contentType: "application/json",
  };

  assert.deepEqual(
    parseReportPointer(Buffer.from(JSON.stringify({ $maxboosterArtifact: pointer })), relativePath),
    pointer,
  );
  assert.throws(
    () => parseReportPointer(Buffer.from(JSON.stringify({ $maxboosterArtifact: { ...pointer, generation: "0" } })), relativePath),
    /integrity checks/,
  );
  assert.throws(
    () => parseReportPointer(Buffer.from(JSON.stringify({ $maxboosterArtifact: pointer })), "reports/launch-readiness/current/gaps.json"),
    /integrity checks/,
  );
});

test("report storage path rejects non-approved files and outside paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "report-artifact-path-"));
  try {
    assert.equal(
      reportPath("reports/test-verification/completion-plan.json", root).slug,
      "completion-plan",
    );
    assert.throws(() => reportPath("package.json", root), /approved repository report files/);
    assert.throws(() => reportPath("../outside.json", root), /approved repository report files/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
