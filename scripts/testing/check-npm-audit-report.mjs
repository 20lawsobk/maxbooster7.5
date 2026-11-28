import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function readRequiredCount(vulnerabilities, severity) {
  const count = vulnerabilities[severity];
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(`npm audit report is missing a valid ${severity} count`);
  }
  return count;
}

export function assessNpmAuditReport(report, auditExitCode) {
  if (!Number.isInteger(auditExitCode) || auditExitCode < 0) {
    throw new Error("npm audit returned an invalid exit status");
  }
  if (!report || typeof report !== "object" || Array.isArray(report) || report.error) {
    throw new Error("npm audit returned an error or invalid report");
  }

  const vulnerabilities = report.metadata?.vulnerabilities;
  if (!vulnerabilities || typeof vulnerabilities !== "object" || Array.isArray(vulnerabilities)) {
    throw new Error("npm audit report is missing vulnerability metadata");
  }

  const critical = readRequiredCount(vulnerabilities, "critical");
  const high = readRequiredCount(vulnerabilities, "high");
  if (critical > 0 || high > 0) {
    throw new Error(`Found high/critical vulnerabilities (critical=${critical}, high=${high})`);
  }
  if (auditExitCode !== 0) {
    throw new Error(`npm audit exited ${auditExitCode} without reporting high/critical vulnerabilities`);
  }

  return { critical, high };
}

async function main() {
  const reportPath = process.argv[2] ?? "audit-report.json";
  const auditExitCode = Number(process.argv[3] ?? "0");

  try {
    let reportText;
    try {
      reportText = fs.readFileSync(reportPath, "utf8");
    } catch {
      throw new Error("npm audit report file is missing or unreadable");
    }

    let report;
    try {
      report = JSON.parse(reportText);
    } catch {
      throw new Error("npm audit output is not valid JSON");
    }

    assessNpmAuditReport(report, auditExitCode);
    console.log("== npm audit summary ==");
    console.log("✅ No high/critical vulnerabilities");
  } catch (error) {
    console.error(`❌ npm audit verification failed: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
