import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { assessNpmAuditReport } from "../scripts/testing/check-npm-audit-report.mjs";

test("web/API CI runs runtime contracts without desktop/mobile packaging gates", () => {
  const { scripts } = JSON.parse(fs.readFileSync("package.json", "utf8"));
  const ci = fs.readFileSync(".github/workflows/ci.yml", "utf8");
  // `test:ci -- --coverage` ended in a runner that rejects --coverage, so the
  // job always stopped there and coverage never ran.
  assert.match(ci, /run: npm run test:ci:coverage\n/);
  assert.doesNotMatch(ci, /test:ci -- --coverage/);
  assert.match(scripts["test:ci:coverage"], /npm run test:runtime-contracts .*&& npm run test:coverage$/);
  assert.match(scripts["test:ci"], /npm run test:runtime-contracts/);

  const lintStart = ci.indexOf("\n  lint:\n");
  const testStart = ci.indexOf("\n  test:\n");
  const buildStart = ci.indexOf("\n  build:\n");
  const securityStart = ci.indexOf("\n  security:\n");
  const integrationStart = ci.indexOf("\n  test-integration:\n");
  const lintJob = ci.slice(lintStart, testStart);
  const unitJob = ci.slice(testStart, buildStart);
  const securityJob = ci.slice(securityStart, integrationStart);
  assert.equal((lintJob.match(/npx eslint/g) ?? []).length, 1);
  assert.doesNotMatch(lintJob, /\|\|\s*true/);
  assert.doesNotMatch(unitJob, /Enforce coverage thresholds/);
  assert.doesNotMatch(securityJob, /npm ci/);
  assert.doesNotMatch(securityJob, /cache:\s*"npm"/);
  assert.match(securityJob, /audit_status/);
  assert.match(securityJob, /check-npm-audit-report\.mjs/);
  assert.doesNotMatch(securityJob, /\|\|\s*true/);

  const web = scripts["test:runtime-contracts"].split(/\s+/);
  const packaging = scripts["test:packaging-contracts"].split(/\s+/);
  const desktopOnly = [
    "tests/desktop-runtime-policy.test.mjs",
    "tests/linux-vst3-build.test.mjs",
    "tests/vst3-binary-inspection.test.mjs",
  ];
  for (const file of desktopOnly) {
    assert.ok(!web.includes(file), `${file} must not block web/API CI`);
    assert.ok(packaging.includes(file), `${file} must remain independently testable`);
  }
  for (const file of [
    "tests/npm-build-start-contract.test.mjs",
    "tests/deployment-contracts.cjs",
    "tests/runtime-artifact-gates.test.mjs",
    "tests/audio-metadata-security.test.mjs",
    "tests/web-ci-scope.test.mjs",
  ]) assert.ok(web.includes(file), `${file} must remain in web/API CI`);
});

test("dependency audit fails closed on high vulnerabilities and incomplete reports", () => {
  const clean = {
    metadata: {
      vulnerabilities: { critical: 0, high: 0 },
    },
  };
  assert.deepEqual(assessNpmAuditReport(clean, 0), { critical: 0, high: 0 });

  assert.throws(
    () => assessNpmAuditReport({
      metadata: { vulnerabilities: { critical: 0, high: 1 } },
    }, 1),
    /high\/critical vulnerabilities/,
  );
  assert.throws(
    () => assessNpmAuditReport({ error: { code: "ENOAUDIT" } }, 1),
    /error or invalid report/,
  );
  assert.throws(
    () => assessNpmAuditReport({ metadata: { vulnerabilities: { critical: 0 } } }, 0),
    /valid high count/,
  );
  assert.throws(
    () => assessNpmAuditReport(clean, 1),
    /exited 1/,
  );
});
