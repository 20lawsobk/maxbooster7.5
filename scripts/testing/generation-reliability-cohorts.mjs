#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";

const matrix = JSON.parse(
  await readFile(new URL("../../tests/e2e/generation-path-matrix.json", import.meta.url), "utf8"),
);
const gatePath = new URL("./generation-reliability-gate.mjs", import.meta.url);
const childArgs = process.argv.slice(2);
const e2eEnvironmentKeys = [
  "MAXBOOSTER_GENERATION_E2E_ACCOUNT_ID",
  "MAXBOOSTER_GENERATION_E2E_ADMIN_ACCOUNT_ID",
  "MAXBOOSTER_GENERATION_E2E_ADMIN_PASSWORD",
  "MAXBOOSTER_GENERATION_E2E_ADMIN_USERNAME",
  "MAXBOOSTER_GENERATION_E2E_ALLOWED_ORIGIN",
  "MAXBOOSTER_GENERATION_E2E_ALLOW_MEDIA_WRITES",
  "MAXBOOSTER_GENERATION_E2E_BASE_URL",
  "MAXBOOSTER_GENERATION_E2E_CONFIRM_ISOLATED",
  "MAXBOOSTER_GENERATION_E2E_PASSWORD",
  "MAXBOOSTER_GENERATION_E2E_PROVIDER_RECEIPT",
  "MAXBOOSTER_GENERATION_E2E_SOURCE_URL",
  "MAXBOOSTER_GENERATION_E2E_USERNAME",
];
const childEnv = {
  PATH: process.env.PATH || "/usr/bin:/bin",
  HOME: process.env.HOME || "/tmp",
  LANG: process.env.LANG || "C",
  TZ: process.env.TZ || "UTC",
};
for (const key of e2eEnvironmentKeys) {
  if (process.env[key] !== undefined) childEnv[key] = process.env[key];
}
const cohorts = [
  { id: "standard", args: [] },
  { id: "admin", args: ["--admin-cohort"] },
];
const cohortCredentialKeys = {
  standard: [
    "MAXBOOSTER_GENERATION_E2E_USERNAME",
    "MAXBOOSTER_GENERATION_E2E_PASSWORD",
    "MAXBOOSTER_GENERATION_E2E_ACCOUNT_ID",
  ],
  admin: [
    "MAXBOOSTER_GENERATION_E2E_ADMIN_USERNAME",
    "MAXBOOSTER_GENERATION_E2E_ADMIN_PASSWORD",
    "MAXBOOSTER_GENERATION_E2E_ADMIN_ACCOUNT_ID",
  ],
};
const statuses = ["PASS", "FAIL", "BLOCKED", "UNVERIFIED"];
const reports = [];

for (const cohort of cohorts) {
  const isolatedChildEnv = { ...childEnv };
  for (const [otherCohort, keys] of Object.entries(cohortCredentialKeys)) {
    if (otherCohort !== cohort.id) {
      for (const key of keys) delete isolatedChildEnv[key];
    }
  }
  const child = spawnSync(process.execPath, [gatePath.pathname, ...childArgs, ...cohort.args], {
    cwd: process.cwd(),
    env: isolatedChildEnv,
    encoding: "utf8",
    timeout: 35 * 60 * 1000,
    maxBuffer: 8 * 1024 * 1024,
  });

  let report;
  try {
    report = JSON.parse(child.stdout || "");
  } catch {
    report = null;
  }

  if (!report || !Array.isArray(report.results)) {
    reports.push({
      cohort: cohort.id,
      result: "FAIL",
      denominator: { total: matrix.paths.length, pass: 0, fail: matrix.paths.length, blocked: 0, unverified: 0 },
      results: matrix.paths.map((path) => ({
        id: path.id,
        cohort: cohort.id,
        status: "FAIL",
        reason: "The cohort runner did not return a valid generation report.",
      })),
    });
    continue;
  }

  reports.push({
    cohort: cohort.id,
    result: report.result,
    denominator: report.denominator,
    readiness: report.readiness,
    results: report.results.map((row) => ({ ...row, cohort: cohort.id })),
  });
}

const totals = Object.fromEntries(statuses.map((status) => [
  status.toLowerCase(),
  reports.reduce((sum, report) => sum + (report.denominator?.[status.toLowerCase()] || 0), 0),
]));
const anyFailure = reports.some((report) => report.result === "FAIL");
const anyBlocked = reports.some((report) => report.result === "BLOCKED");
const anyUnverified = reports.some((report) => report.result === "UNVERIFIED");
const result = anyFailure
  ? "FAIL"
  : anyBlocked
    ? "BLOCKED"
    : anyUnverified
      ? "UNVERIFIED"
      : "PASS";

process.stdout.write(`${JSON.stringify({
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  mode: childArgs.includes("--plan") ? "plan" : childArgs.includes("--text-only") ? "text-only" : "full",
  cohorts: reports.map(({ cohort, result: cohortResult, denominator, readiness }) => ({
    cohort,
    result: cohortResult,
    denominator,
    readiness,
  })),
  denominator: { total: matrix.paths.length * cohorts.length, ...totals },
  result,
  results: reports.flatMap((report) => report.results),
}, null, 2)}\n`);

process.exitCode = result === "PASS" ? 0 : result === "FAIL" ? 1 : 2;
