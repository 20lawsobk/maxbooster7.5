import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript that k6 runs as well
import { AI_MIX, MIX, isPracticeAddress, signedIn, spread } from "../../scripts/testing/aws/lib/request-mix.js";
// @ts-expect-error plain JavaScript
import { STEPS, packageFiles, plan, zip } from "../../scripts/testing/aws-load-test.mjs";

const customers = [{ address: "198.18.0.0", cookie: "sessionId=a; csrf-token=t", token: "t" }];

describe("the load test from AWS", () => {
  it("can only be aimed at a private network, never at a site that people use", () => {
    for (const address of ["http://10.0.1.20:5000", "http://172.31.4.5", "http://192.168.1.2:80", "http://127.0.0.1:5000", "http://internal-practice-12.us-east-1.elb.amazonaws.com"]) expect([address, isPracticeAddress(address)]).toEqual([address, true]);
    for (const address of ["https://stores.example.test", "https://something.replit.app", "http://8.8.8.8", "http://172.32.0.1", "http://10.0.0.1.example.test", "http://10.0.0.256", "http://practice-12.us-east-1.elb.amazonaws.com",
      "http://10.0.0.1@example.test", "http://10.0.0.1/path", "http://1.2.3", "ftp://10.0.0.1", "10.0.0.1", ""]) expect([address, isPracticeAddress(address)]).toEqual([address, false]);
    expect(() => packageFiles({ address: "https://stores.example.test", customers, perMinute: 1, rise: 1, hold: 1 })).toThrow(/not a practice address/);
    expect(() => packageFiles({ address: "http://10.0.0.1", customers: [], perMinute: 1, rise: 1, hold: 1 })).toThrow(/no test customers/);
  });

  it("divides every step so that all tasks together send exactly that much", () => {
    expect(STEPS.at(-1)).toBe(150_000_000);
    for (const step of STEPS) {
      const { tasks, perMinute } = plan(step);
      expect(perMinute).toBeLessThanOrEqual(60_000);
      expect(Math.abs(tasks * perMinute - step) / step).toBeLessThan(0.001);
    }
  });

  it("sends each kind of request as often as its weight, and changes only as a signed-in customer", () => {
    for (const mix of [MIX, AI_MIX]) {
      const order: number[] = spread(mix);
      mix.forEach((item: { weight: number }, index: number) => expect(order.filter((kind) => kind === index)).toHaveLength(item.weight));
      for (const item of mix) if (item.method !== "GET") expect(item.who).toBe("customer");
    }
    expect(signedIn(customers[0], "POST")["x-csrf-token"]).toBe("t");
    expect(signedIn(customers[0], "GET")).not.toHaveProperty("x-csrf-token");
  });

  it("packs a zip file that others can open, with the script on top as AWS expects", () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "aws-load-"));
    try {
      const files = packageFiles({ address: "http://10.0.0.1:5000", customers, perMinute: 50_000, rise: 60, hold: 180 });
      fs.writeFileSync(path.join(folder, "a.zip"), zip(files));
      execFileSync("python3", ["-I", "-m", "zipfile", "-e", path.join(folder, "a.zip"), path.join(folder, "out")]);
      for (const [name, content] of Object.entries(files)) expect(fs.readFileSync(path.join(folder, "out", name)).equals(Buffer.from(content as string))).toBe(true);
      // AWS runs the first .ts or .js file at the top level.
      expect(fs.readdirSync(path.join(folder, "out")).filter((name) => /\.(js|ts)$/.test(name))).toEqual(["max-booster.js"]);
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  });
});
