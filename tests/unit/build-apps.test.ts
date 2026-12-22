import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function runScript(scriptName: string) {
  return spawnSync(npm, ["run", scriptName], {
    cwd: root,
    encoding: "utf8",
    env: {
      HOME: "/tmp",
      PATH: process.env.PATH ?? "",
    },
  });
}

describe("desktop and mobile build entrypoints", () => {
  it("reports the current app version without starting a build", () => {
    const result = runScript("build:version");

    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n").at(-1)).toBe("3.0.0");
  });

  it("fails clearly when the Android project source is absent", () => {
    if (existsSync(path.join(root, "android")) || existsSync(path.join(root, "ios"))) return;

    const result = runScript("build:mobile");

    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).toContain("native project source is missing (android/)");
    expect(existsSync(path.join(root, "android"))).toBe(false);
  });
});
