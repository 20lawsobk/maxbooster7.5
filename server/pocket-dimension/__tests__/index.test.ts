import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID, createHash } from "crypto";
import { gzipSync } from "zlib";
import { chunkCacheSize, PocketDimension, pocketManager, type PocketChunk, type PocketEntry, type PocketMetadata } from "../index.js";

// PocketDimension persists metadata/index/chunks through getPdimClient(),
// an HTTP-backed Redis-compatible adapter. These are unit tests (per
// vitest.config.ts, "no running server required"), so we replace it with an
// in-memory Map that behaves like the subset of the interface PocketDimension
// actually calls (get/set as raw string values, matching real PDIM semantics).
const { mockPdimStore, mockPdimWrites, mockGetFailure, mockBeforeSet } = vi.hoisted(() => ({
  mockBeforeSet: { value: null as null | ((key: string) => Promise<void> | void) },
  mockPdimStore: new Map<string, string>(),
  mockPdimWrites: [] as string[],
  mockGetFailure: { value: null as Error | null },
}));

vi.mock("../../lib/pdimClient.js", () => ({
  getPdimClient: () => ({
    get: async (key: string) => {
      if (mockGetFailure.value) throw mockGetFailure.value;
      return mockPdimStore.has(key) ? (mockPdimStore.get(key) as string) : null;
    },
    set: async (key: string, value: string) => {
      await mockBeforeSet.value?.(key);
      mockPdimWrites.push(key);
      mockPdimStore.set(key, value);
      return "OK";
    },
  }),
}));

beforeEach(() => {
  mockPdimStore.clear();
  mockPdimWrites.length = 0;
  mockGetFailure.value = null;
  mockBeforeSet.value = null;
});

function findChunkBytes(id: string): Buffer {
  const chunkKey = [...mockPdimStore.keys()].find((k) =>
    k.startsWith(`pdim:chunk:${id}:`),
  );
  expect(chunkKey, `expected a persisted chunk for pocket ${id}`).toBeDefined();
  return Buffer.from(mockPdimStore.get(chunkKey!) as string, "base64");
}

describe("PocketDimension compression engine (codec-mesh integration)", () => {
  it("round-trips a plain write/read using the new codec-mesh container format", async () => {
    const id = `test-plain-${randomUUID()}`;
    const dim = new PocketDimension({ id, name: id });
    const original = Buffer.from("hello pocket dimension! ".repeat(500), "utf8");

    await dim.write("greeting.txt", original);
    const readBack = await dim.read("greeting.txt");

    expect(readBack.equals(original)).toBe(true);

    // The persisted chunk must carry the new PDCF container envelope (its
    // own leading magic bytes), not legacy gzip (magic 0x1f 0x8b) — this is
    // exactly the marker decompress() uses to route old vs. new chunks.
    const stored = findChunkBytes(id);
    expect(stored.subarray(0, 4).toString("ascii")).toBe("PDCF");
    expect(stored[0]).not.toBe(0x1f);

    // Sanity: the real codec actually shrank this highly repetitive input.
    expect(stored.length).toBeLessThan(original.length);
  });

  it("round-trips arbitrary binary data (not just text) through the new codec", async () => {
    const id = `test-binary-${randomUUID()}`;
    const dim = new PocketDimension({ id, name: id });
    const original = Buffer.from(
      Array.from({ length: 20000 }, (_, i) => (i * 37) % 256),
    );

    await dim.write("blob.bin", original);
    const readBack = await dim.read("blob.bin");

    expect(readBack.equals(original)).toBe(true);
    expect(findChunkBytes(id).subarray(0, 4).toString("ascii")).toBe("PDCF");
  });

  it("round-trips data through an encrypted pocket dimension with the new codec", async () => {
    const id = `test-enc-${randomUUID()}`;
    const dim = new PocketDimension({
      id,
      name: id,
      encryptionKey: "unit-test-encryption-passphrase",
    });
    const original = Buffer.from(
      JSON.stringify({
        hello: "world",
        n: 42,
        items: Array.from({ length: 400 }, (_, i) => i),
      }),
    );

    await dim.write("secret.json", original);
    const readBack = await dim.read("secret.json");

    expect(readBack.equals(original)).toBe(true);

    // Encryption must still be wrapping the compressed bytes: the bytes on
    // the wire should NOT be a readable PDCF container (they're ciphertext),
    // proving encrypt() still runs on top of the new compress() output.
    const stored = findChunkBytes(id);
    expect(stored.subarray(0, 4).toString("ascii")).not.toBe("PDCF");

    // A second dimension instance opening the same id with the right key
    // must also be able to decrypt+decompress it (keyfile round trip).
    const reopened = new PocketDimension({
      id,
      name: id,
      encryptionKey: "unit-test-encryption-passphrase",
    });
    const readAgain = await reopened.read("secret.json");
    expect(readAgain.equals(original)).toBe(true);
  });

  it("reads a pre-existing legacy gzip chunk with no container envelope (backward compatibility)", async () => {
    const id = `test-legacy-${randomUUID()}`;
    const plaintext = Buffer.from(
      "legacy pocket dimension chunk written before the codec-mesh integration. ".repeat(
        100,
      ),
    );
    const legacyCompressed = gzipSync(plaintext, { level: 9 });
    const hash = createHash("sha256").update(plaintext).digest("hex");

    // Seed the mock PDIM store to look exactly like a chunk this class wrote
    // before this change: raw gzip bytes, no PDCF envelope, no per-chunk
    // format marker anywhere in metadata.
    const chunkRecord: PocketChunk = {
      id: hash,
      size: plaintext.length,
      compressedSize: legacyCompressed.length,
      compressionRatio: plaintext.length / (legacyCompressed.length || 1),
      createdAt: new Date(),
      accessCount: 1,
      lastAccessed: new Date(),
      encrypted: false,
      depth: 0,
    };
    const entryRecord: PocketEntry = {
      path: "legacy-file.txt",
      type: "file",
      size: plaintext.length,
      compressedSize: legacyCompressed.length,
      chunks: [hash],
      createdAt: new Date(),
      modifiedAt: new Date(),
      version: 1,
      metadata: {},
    };
    const metadataRecord: PocketMetadata = {
      id,
      name: id,
      createdAt: new Date(),
      updatedAt: new Date(),
      totalSize: plaintext.length,
      compressedSize: legacyCompressed.length,
      chunkCount: 1,
      maxDepth: 0,
      encrypted: false,
      version: 1,
    };

    mockPdimStore.set(
      `pdim:meta:${id}:metadata`,
      JSON.stringify(metadataRecord),
    );
    mockPdimStore.set(
      `pdim:meta:${id}:index`,
      JSON.stringify({
        entries: { "legacy-file.txt": entryRecord },
        chunks: { [hash]: chunkRecord },
      }),
    );
    mockPdimStore.set(
      `pdim:chunk:${id}:${hash}`,
      legacyCompressed.toString("base64"),
    );

    // Confirm the fixture really does look like a legacy chunk (sanity check
    // on the test itself, not the production code).
    expect(legacyCompressed[0]).toBe(0x1f);
    expect(legacyCompressed[1]).toBe(0x8b);

    // Fresh instance, as if the process restarted after this change shipped.
    const dim = new PocketDimension({ id, name: id });
    const readBack = await dim.read("legacy-file.txt");

    expect(readBack.equals(plaintext)).toBe(true);
  });

  it("dedupes identical content within one dimension while still round-tripping", async () => {
    const id = `test-dedup-${randomUUID()}`;
    const dim = new PocketDimension({ id, name: id });
    const original = Buffer.from("repeated payload ".repeat(1000));

    await dim.write("a.txt", original);
    await dim.write("b.txt", original);

    expect((await dim.read("a.txt")).equals(original)).toBe(true);
    expect((await dim.read("b.txt")).equals(original)).toBe(true);

    const stats = dim.getStats();
    expect(stats.uniqueChunks).toBe(1);
  });
});

describe("PocketDimension recovery initialization", () => {
  it("allows a genuinely new pocket only when metadata and index are both absent", async () => {
    const id = `test-new-${randomUUID()}`;
    const dim = new PocketDimension({ id, name: id });
    await expect(dim.open()).resolves.toBeUndefined();
    expect(mockPdimWrites).toEqual([]);
  });

  it.each([
    ["malformed metadata JSON", "{", null],
    ["invalid metadata shape", "{}", '{"entries":{},"chunks":{}}'],
    [
      "malformed index JSON",
      JSON.stringify({
        id: "ID",
        name: "ID",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        totalSize: 0,
        compressedSize: 0,
        chunkCount: 0,
        maxDepth: 0,
        encrypted: false,
        version: 1,
      }),
      "{",
    ],
    ["orphaned index", null, '{"entries":{},"chunks":{}}'],
  ])("fails closed for %s without writing", async (_name, metadataFixture, indexFixture) => {
    const id = metadataFixture?.includes('"ID"')
      ? "ID"
      : `test-corrupt-${randomUUID()}`;
    if (metadataFixture !== null) {
      mockPdimStore.set(`pdim:meta:${id}:metadata`, metadataFixture);
    }
    if (indexFixture !== null) {
      mockPdimStore.set(`pdim:meta:${id}:index`, indexFixture);
    }
    const before = new Map(mockPdimStore);
    const dim = new PocketDimension({ id, name: id });
    await expect(dim.open()).rejects.toThrow(/unavailable or corrupt/);
    expect(mockPdimWrites).toEqual([]);
    expect(mockPdimStore).toEqual(before);
  });

  it("propagates PDIM read failures and remains retryable without writes", async () => {
    const id = `test-network-${randomUUID()}`;
    const dim = new PocketDimension({ id, name: id });
    mockGetFailure.value = new Error("synthetic PDIM outage");
    await expect(dim.open()).rejects.toThrow(/unavailable or corrupt/);
    expect(mockPdimWrites).toEqual([]);

    mockGetFailure.value = null;
    await expect(dim.open()).resolves.toBeUndefined();
    expect(mockPdimWrites).toEqual([]);
  });
});

describe("PocketDimension keeps every saved file", () => {
  const text = async (pocket: PocketDimension, name: string) => (await pocket.read(name)).toString();
  const reopen = (id: string, encryptionKey?: string) => new PocketDimension({ id, name: id, encryptionKey });

  it("when the old and the new app process save at the same time", async () => {
    const id = `test-two-${randomUUID()}`;
    const old = reopen(id), fresh = reopen(id);
    await old.write("a", "first");
    await fresh.open();
    await old.write("b", "saved by the old process");
    await fresh.write("c", "saved by the new process");
    expect(await text(old, "c")).toBe("saved by the new process");
    await old.close(); // must not put its older index back
    const later = reopen(id);
    expect((await later.list()).map(({ path }) => path).sort()).toEqual(["a", "b", "c"]);
    expect(await text(fresh, "b")).toBe("saved by the old process");
  });

  it("when many are saved at once and the store answers out of order", async () => {
    const id = `test-order-${randomUUID()}`;
    const pocket = reopen(id);
    let delay = 40;
    mockBeforeSet.value = () => new Promise((done) => setTimeout(done, (delay = Math.max(0, delay - 3))));
    const names = Array.from({ length: 12 }, (_, index) => `song-${index}`);
    await Promise.all(names.map((name) => pocket.write(name, `bytes of ${name}`)));
    const later = reopen(id);
    for (const name of names) expect(await text(later, name)).toBe(`bytes of ${name}`);
  });

  it("when a different key is given later", async () => {
    const id = `test-key-${randomUUID()}`;
    await reopen(id, "first key").write("a", "one");
    const second = reopen(id, "second key");
    expect(await text(second, "a")).toBe("one");
    await second.write("b", "two");
    const later = reopen(id);
    expect([await text(later, "a"), await text(later, "b")]).toEqual(["one", "two"]);
  });

  it("when a key is given to a pocket that had none", async () => {
    const id = `test-later-key-${randomUUID()}`;
    await reopen(id).write("a", "plain");
    await reopen(id, "a key").write("b", "secret");
    const later = reopen(id);
    expect([await text(later, "a"), await text(later, "b")]).toEqual(["plain", "secret"]);
  });

  it.each([0, 1, 2, 3, 4])("when the app dies during the first or a later save (after %i steps)", async (steps) => {
    const dieAfter = (count: number) => {
      let left = count;
      mockBeforeSet.value = () => { if (left-- <= 0) throw new Error("the process ended"); };
    };
    const id = `test-crash-${randomUUID()}`;
    dieAfter(steps);
    await expect(reopen(id, "key").write("a", "one")).rejects.toThrow("the process ended");
    mockBeforeSet.value = null;
    // A new process makes its own key and tries again.
    await reopen(id, "another key").write("a", "one");

    dieAfter(steps);
    await reopen(id).write("b", "two").catch(() => undefined);
    mockBeforeSet.value = null;
    const later = reopen(id);
    expect(await text(later, "a")).toBe("one");
    await later.write("b", "two");
    expect(await text(reopen(id), "b")).toBe("two");
  });

  it("and forgets a change that could not be saved", async () => {
    const id = `test-unsaved-${randomUUID()}`;
    const pocket = reopen(id);
    await pocket.write("a", "one");
    mockBeforeSet.value = (key) => { if (key.endsWith(":index")) throw new Error("synthetic outage"); };
    await expect(pocket.write("b", "two")).rejects.toThrow("synthetic outage");
    mockBeforeSet.value = null;
    await expect(pocket.read("b")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await text(pocket, "a")).toBe("one");
  });

  it("and opens one copy however many ask at once", async () => {
    const id = `test-manager-${randomUUID()}`;
    const [one, two] = await Promise.all([pocketManager.openPocket(id), pocketManager.openPocket(id)]);
    await Promise.all([one.write("a", "1"), two.write("b", "2")]);
    const later = reopen(id);
    expect([await text(later, "a"), await text(later, "b")]).toEqual(["1", "2"]);
    await pocketManager.closePocket(id);
  });

  it("without keeping all of them in memory", async () => {
    const pocket = reopen(`test-memory-${randomUUID()}`);
    const songs = Array.from({ length: 6 }, () => randomBytes(30 * 1024 * 1024));
    for (const [index, song] of songs.entries()) await pocket.write(`song-${index}`, song);
    expect(chunkCacheSize()).toBeLessThanOrEqual(128 * 1024 * 1024);
    expect((await pocket.read("song-0")).equals(songs[0])).toBe(true);
  }, 60_000);
});
