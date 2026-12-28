import { describe, expect, it } from "vitest";
import { batchedRead, sharedRead } from "../../server/lib/freshRead.js";

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("one read for many visitors", () => {
  it("never answers with something that was read before the question", async () => {
    let stored = "open", reads = 0;
    const read = sharedRead(async () => { reads++; const now = stored; await later(20); return now; });
    const first = read();
    await later(5); // the first read is under way
    stored = "closed";
    const asked = Promise.all(Array.from({ length: 50 }, () => read()));
    expect(await first).toBe("open");
    expect(new Set(await asked)).toEqual(new Set(["closed"]));
    expect(reads).toBe(2);
  });

  it("reads many keys together and gives each visitor their own", async () => {
    const batches: string[][] = [];
    const read = batchedRead(async (keys) => { batches.push(keys); await later(5); return new Map(keys.filter((key) => key !== "nobody").map((key) => [key, `row ${key}`])); }, { together: 40 });
    const keys = Array.from({ length: 100 }, (_, index) => `u${index}`);
    expect(await Promise.all([...keys, "u1", "nobody"].map(read))).toEqual([...keys.map((key) => `row ${key}`), "row u1", undefined]);
    expect(batches.map((batch) => batch.length)).toEqual([40, 40, 21]);
  });

  it("tells everybody of a failure, and works again afterwards", async () => {
    let broken = true;
    const read = batchedRead(async (keys) => { if (broken) throw new Error("synthetic outage"); return new Map(keys.map((key) => [key, 1])); });
    expect((await Promise.allSettled([read("a"), read("b")])).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    broken = false;
    expect(await read("a")).toBe(1);
  });
});
