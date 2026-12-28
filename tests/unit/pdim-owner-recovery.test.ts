import { describe, expect, it } from "vitest";
import { PdimBucketObjects } from "../../server/lib/pdimBucketObjects.js";
import { PdimBucketLeaseBusy } from "../../server/lib/pdimBucketJournal.js";
import { openWhenReleased } from "../../server/lib/localPdimServer.js";

describe("permanent store ownership across a publish", () => {
  it("waits for the previous version and then opens a fresh owner", async () => {
    let opened = 0;
    const owners: number[] = [];
    const owner = await openWhenReleased(() => {
      const id = owners.push(owners.length);
      return {
        id,
        async open() {
          opened += 1;
          if (opened < 4) throw new PdimBucketLeaseBusy(5);
        },
      };
    }, 2_000);
    expect(opened).toBe(4);
    expect(owner.id).toBe(4);
  });

  it("gives up with the real reason when the previous version never leaves", async () => {
    await expect(openWhenReleased(() => ({
      async open() { throw new PdimBucketLeaseBusy(20); },
    }), 60)).rejects.toBeInstanceOf(PdimBucketLeaseBusy);
  });

  it("does not retry a store that is damaged or unreachable", async () => {
    let calls = 0;
    await expect(openWhenReleased(() => ({
      async open() { calls += 1; throw new Error("integrity"); },
    }), 2_000)).rejects.toThrow("integrity");
    expect(calls).toBe(1);
  });
});

describe("first use of a permanent store", () => {
  const bucket = (files: string[], failure?: Error) => ({
    file: () => { throw new Error("not used"); },
    async getFiles(options: { prefix: string }) {
      if (failure) throw failure;
      return [files.filter((name) => name.startsWith(options.prefix))];
    },
  });

  it("is new only when nothing at all is stored under its name", async () => {
    const files = ["maxbooster-production-v10/HEAD", "maxbooster-production-v1/objects/abc"];
    const objects = new PdimBucketObjects(bucket(files) as never);
    expect(await objects.isEmpty("maxbooster-production-v1")).toBe(false);
    expect(await objects.isEmpty("maxbooster-production-v2")).toBe(true);
  });

  it("never treats an unreadable store as a new one", async () => {
    const objects = new PdimBucketObjects(
      bucket([], Object.assign(new Error("denied"), { code: 403 })) as never);
    await expect(objects.isEmpty("maxbooster-production-v1")).rejects.toThrow();
    await expect(new PdimBucketObjects({ file: () => ({}) } as never)
      .isEmpty("maxbooster-production-v1")).rejects.toThrow();
  });
});
