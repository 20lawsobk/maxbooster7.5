import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const { BoundedLog } = await import("../../server/lib/boundedLog.js");
const { sweepScratch, LOW_DISK_BYTES } = await import("../../server/lib/scratchSweeper.js");

let folder = "";
beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), "disk-test-")); });
afterEach(() => { fs.rmSync(folder, { recursive: true, force: true }); });
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe("the disk", () => {
  it("never fills up with log lines", async () => {
    const file = path.join(folder, "logs", "audit.log");
    const log = new BoundedLog(file, 100, 2);
    for (let i = 0; i < 40; i++) { log.write(`line ${String(i).padStart(3, "0")} ${"x".repeat(20)}\n`); if (i % 5 === 0) await settle(); }
    await settle();
    expect(fs.readdirSync(path.dirname(file)).sort()).toEqual(["audit.log", "audit.log.1", "audit.log.2"]);
    for (const name of fs.readdirSync(path.dirname(file))) expect(fs.statSync(path.join(path.dirname(file), name)).size).toBeLessThanOrEqual(100);
    expect(fs.readFileSync(file, "utf8")).toContain("line 039");
  });

  it("keeps the app running when a log cannot be written, and returns to the file later", async () => {
    let time = 0;
    const blocked = path.join(folder, "logs");
    fs.writeFileSync(blocked, "in the way");
    const lines: string[] = [];
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = new BoundedLog(path.join(blocked, "audit.log"), 100, 1, (line) => lines.push(line), () => time);
    log.write("a\n");
    log.write("b\n");
    expect(lines).toEqual(["a\n", "b\n"]);
    fs.rmSync(blocked);
    time = 60_000;
    log.write("c\n"); await settle();
    expect(fs.readFileSync(path.join(blocked, "audit.log"), "utf8")).toBe("c\n");
    quiet.mockRestore();
  });

  it("loses only this app's own leftovers", async () => {
    const day = 24 * 60 * 60_000;
    const put = (name: string, age: number) => {
      const file = path.join(folder, name);
      if (name.endsWith("-dir")) { fs.mkdirSync(file); fs.writeFileSync(path.join(file, "x"), "x"); } else fs.writeFileSync(file, "x");
      fs.utimesSync(file, new Date(Date.now() - age), new Date(Date.now() - age));
    };
    put("render_mix_1.f32le", 2 * day); put("fabric-media-dir", 2 * day); put("mix_new.wav", day / 8); put("mix_busy.wav", 1000);
    put("maxbooster-maxcore-checkpoints", 9 * day); put("digital_gpu_native", 9 * day); put("someone-else.txt", 9 * day);
    await expect(sweepScratch({ folder, freeBytes: LOW_DISK_BYTES * 5 })).resolves.toBe(2);
    await expect(sweepScratch({ folder, freeBytes: 1 })).resolves.toBe(1);
    expect(fs.readdirSync(folder).sort()).toEqual(["digital_gpu_native", "maxbooster-maxcore-checkpoints", "mix_busy.wav", "someone-else.txt"]);
  });
});
