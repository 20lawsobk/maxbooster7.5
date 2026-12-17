import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");
const buildShell = path.join(root, "build.sh");

describe("build.sh is one linear publishing script", () => {
  it("parses and prints its own usage without running any step", () => {
    execFileSync("bash", ["-n", buildShell]);
    const help = spawnSync("bash", [buildShell, "--help"], { cwd: root, encoding: "utf8" });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("bash build.sh --check");
    expect(help.stdout).toContain("bash build.sh --step NAME");
  });

  it("keeps resource-mutating steps behind an explicit --step name", () => {
    const unknownStep = spawnSync("bash", [buildShell, "--step", "not-a-real-phase"], {
      cwd: root, encoding: "utf8",
    });
    expect(unknownStep.status).toBe(1);
    expect(unknownStep.stderr).toContain("Unknown build step: not-a-real-phase");
    expect(unknownStep.stdout).not.toContain("==> [");

    const removedFlag = spawnSync("bash", [buildShell, "--executive-task", "node"], {
      cwd: root, encoding: "utf8",
    });
    expect(removedFlag.status).toBe(1);
    expect(removedFlag.stderr).toContain("Unknown argument: --executive-task");
  });

  it("has no second build path: no bootstrap, planner or executive", () => {
    const source = fs.readFileSync(buildShell, "utf8");
    expect(source).not.toMatch(/bootstrap\.sh|sequential-build|plans\.mjs|executive/);
    for (const removed of ["bootstrap.sh", "sequential-build.mjs", "plans.mjs", "executive.mjs"]) {
      expect(fs.existsSync(path.join(root, "script/deployment", removed))).toBe(false);
    }
  });
});
