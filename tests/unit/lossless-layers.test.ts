import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { isLayered, layersOf, packLayers, unpackLayers } from "../../server/pocket-dimension/fabric/compression/LayerStack.js";
import { PocketDimension } from "../../server/pocket-dimension/index.js";
import { HybridImmutableByteStore } from "../../server/services/hybridImmutableByteStore.js";
import { PocketDimension as PdimPocket } from "../../external/pdim/artifacts/api-server/src/pocket-dimension/index.js";
import { compressionRouter } from "../../external/pdim/artifacts/api-server/src/pocket-dimension/fabric/compression/CompressionProfileRouter.js";

/** A beat: the same drums in every bar, a melody that changes, and some noise. */
function beat({ seconds = 6, rate = 44_100, channels = 2, bytes = 2, big = false, float = false, header = 44, gain = 0.5 } = {}): Buffer {
  const frames = seconds * rate, bar = Math.round(rate * 1.2), out = Buffer.alloc(header + frames * channels * bytes);
  Buffer.from("RIFF....WAVEfmt ").copy(out);
  let seed = 1;
  const drums = Float64Array.from({ length: bar }, (_, n) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return Math.sin(n / (12 + n / 900)) * Math.exp(-n / 6_000) * 0.5 + (seed / 2_147_483_647 - 0.5) * Math.exp(-((n - bar / 2) ** 2) / 4e6) * 0.3;
  });
  const top = 2 ** (bytes === 4 ? 23 : bytes * 8 - 1) - 1;
  for (let n = 0, at = header; n < frames; n++) {
    const note = 220 * 2 ** ([0, 3, 7, 10][Math.floor(n / bar) % 4] / 12);
    const melody = Math.sin((2 * Math.PI * note * n) / rate) * 0.25;
    for (let channel = 0; channel < channels; channel++, at += bytes) {
      const value = Math.round((drums[n % bar] + melody * (channel ? 0.7 : 1)) * gain * top);
      if (float) out.writeFloatLE(value / 2 ** 23, at);
      else if (big) out.writeIntBE(value, at, bytes);
      else out.writeIntLE(value, at, bytes);
    }
  }
  return out;
}
const back = async (data: Buffer) => { const packed = await packLayers(data); expect((await unpackLayers(packed)).equals(data)).toBe(true); return packed; };

describe("lossless layers", () => {
  it.each([
    ["16-bit stereo", {}], ["24-bit stereo", { bytes: 3 }], ["16-bit mono", { channels: 1 }], ["24-bit big-endian (AIFF)", { bytes: 3, big: true, header: 54 }],
    ["16-bit big-endian", { big: true }], ["float made of 24-bit", { bytes: 4, float: true }], ["an odd header", { header: 57 }], ["clipping", { gain: 1.27 }],
  ])("make %s sound much smaller than a general method can", async (_name, kind) => {
    const song = beat({ ...kind, ...("gain" in kind ? {} : {}) } as never);
    const packed = await back(song);
    expect(layersOf(packed)).toContain("sound");
    expect(packed.length).toBeLessThan(Math.min(gzipSync(song, { level: 9 }).length, zstdCompressSync(song).length) * 0.85);
    // Any piece out of the middle, as the storage cuts it, whatever sample it starts in.
    await back(song.subarray(100_001, 700_002));
  }, 30_000);

  it("notice when a bar comes back", async () => {
    const bar = beat({ seconds: 2, header: 0 }), loops = await back(Buffer.concat([bar, bar, bar, bar]));
    expect(loops.length).toBeLessThan((await back(bar)).length * 1.6);
  }, 30_000);

  it("find numbers of a fixed width, words, and repetitions of repetitions", async () => {
    const weights = Buffer.from(Float32Array.from({ length: 60_000 }, (_, n) => Math.sin(n * 12.9898) * 0.05).buffer);
    expect((await back(weights)).length).toBeLessThan(zstdCompressSync(weights).length * 0.95);
    const words = Buffer.from(Array.from({ length: 4_000 }, (_, n) => `{"track":${n},"name":"Track ${n}","volume":${(n * 7) % 11}}`).join("\n"));
    expect((await back(words)).length).toBeLessThan(gzipSync(words, { level: 9 }).length);
    const zeros = await back(Buffer.alloc(3_000_000));
    expect(zeros.length).toBeLessThan(100);
    expect(layersOf(zeros).length).toBeGreaterThan(1);
  }, 30_000);

  it("leave alone what cannot get smaller, and take everything", async () => {
    for (const data of [randomBytes(300_000), Buffer.alloc(0), Buffer.from("x"), Buffer.from("Hello"), randomBytes(4_097), gzipSync(randomBytes(9_000))]) {
      const packed = await back(data);
      expect(packed.length).toBeLessThanOrEqual(data.length + 14);
      expect(layersOf(packed)).toEqual([]);
    }
    // Sound with every kind of trouble: extremes, silence, clicks, one channel only.
    const wild = beat({ seconds: 3 });
    for (let n = 0; n < wild.length - 8; n += 9_998) wild.writeInt32LE(n % 4 ? -2_147_483_648 : 2_147_483_647, n);
    wild.fill(0, 100_000, 260_000);
    for (let n = 300_000; n < 400_000; n += 4) wild.writeInt16LE(0, n);
    await back(wild);
  }, 30_000);

  it("say so when something is damaged", async () => {
    const packed = await packLayers(beat({ seconds: 1 }));
    for (const at of [7, 11, 40, packed.length >> 1, packed.length - 3]) {
      const damaged = Buffer.from(packed);
      damaged[at] ^= 0x10;
      await expect(unpackLayers(damaged)).rejects.toThrow();
    }
    await expect(unpackLayers(packed.subarray(0, packed.length >> 1))).rejects.toThrow();
  });

  it("let other work go on in between", async () => {
    let longest = 0, last = performance.now();
    const watch = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 1);
    await packLayers(beat({ seconds: 20 }));
    clearInterval(watch);
    expect(longest).toBeLessThan(250);
  }, 30_000);
});

function memory() {
  const kept = new Map<string, string>();
  return { kept, bytes: () => [...kept.entries()].filter(([key]) => key.includes("chunk")).reduce((sum, [, value]) => sum + value.length * 0.75, 0), storage: {
    get: async (key: string) => kept.get(key) ?? null,
    set: async (key: string, value: string) => { kept.set(key, value); return "OK"; },
    setnx: async (key: string, value: string) => kept.has(key) ? 0 : (kept.set(key, value), 1),
    del: async (...keys: string[]) => keys.filter((key) => kept.delete(key)).length,
  } };
}

describe("Max Booster's storage", () => {
  const song = beat({ seconds: 5 });
  it("makes a saved song smaller afterwards, without anybody noticing", async () => {
    const { storage, bytes, kept } = memory();
    const pocket = new PocketDimension({ id: "app", name: "app", storage, enableVersioning: false, chunkSize: 300_000 });
    await pocket.write("song.wav", song);
    const listener = (await pocket.openFile("song.wav")).pieces()[Symbol.asyncIterator]();
    const first = (await listener.next()).value as Buffer, before = bytes();
    await pocket.tightenFile("song.wav", 1);
    expect(bytes()).toBeLessThan(before * 0.8);
    const heard = [first];
    for (let piece = await listener.next(); !piece.done; piece = await listener.next()) heard.push(piece.value);
    expect(Buffer.concat(heard).equals(song)).toBe(true);
    const later = new PocketDimension({ id: "app", name: "app", storage, enableVersioning: false });
    expect((await later.read("song.wav")).equals(song)).toBe(true);
    expect((await later.list())[0].compressedSize).toBeLessThan(before * 0.8);
    await later.delete("song.wav");
    expect([...kept.keys()].filter((key) => key.includes("chunk"))).toEqual([]);
    await pocket.tightenFile("song.wav", 1); // deleted by another copy in the meantime
    expect([...kept.keys()].filter((key) => key.includes("chunk"))).toEqual([]);
  }, 30_000);

  it.each([undefined, "a key"])("keeps the same content in nested pockets only once (key: %s)", async (encryptionKey) => {
    const { storage, kept } = memory(), chunks = () => [...kept.keys()].filter((key) => key.startsWith("pdim:chunk:")).length;
    const top = new PocketDimension({ id: "artist", name: "artist", storage, enableVersioning: false, encryptionKey });
    await top.write("before.txt", "from before there were nested pockets");
    let pocket = top;
    const levels: PocketDimension[] = [];
    for (let level = 0; level < 8; level++) { pocket = await pocket.createNestedDimension("inside"); levels.push(pocket); await pocket.write("song.wav", song); }
    expect(chunks()).toBe(1 + Math.ceil(song.length / (1024 * 1024)));
    await levels[2].tightenFile("song.wav", 1);
    for (const level of levels.slice(0, 7)) await level.delete("song.wav");
    expect((await levels[7].read("song.wav")).equals(song)).toBe(true);
    // After a restart as well.
    let again: PocketDimension = new PocketDimension({ id: "artist", name: "artist", storage, enableVersioning: false, encryptionKey });
    expect((await again.read("before.txt")).toString()).toContain("from before");
    for (let level = 0; level < 8; level++) again = await again.createNestedDimension("inside");
    expect((await again.read("song.wav")).equals(song)).toBe(true);
    await again.delete("song.wav");
    expect(chunks()).toBe(1);
    expect([...kept.keys()].filter((key) => key.startsWith("pdim:owners:"))).toEqual([]);
  }, 30_000);

  it("makes an upload smaller, lets readers finish, and leaves nothing of a deleted one", async () => {
    const { storage, kept, bytes } = memory(), store = new HybridImmutableByteStore(storage), key = "hybrid:v2:00000000-0000-4000-8000-000000000002";
    const publish = async (work: () => Promise<number>) => { await work(); };
    await store.write(key, song);
    const before = bytes(), reading = await store.openFile(key);
    await store.tighten(key, publish, 1);
    const heard: Buffer[] = [];
    for await (const piece of reading.pieces()) heard.push(piece);
    expect(Buffer.concat(heard).equals(song)).toBe(true);
    await store.tidy(key, publish);
    expect(bytes()).toBeGreaterThan(before); // too early: somebody may still be reading
    await store.tidy(key, publish, Date.now() + 3_600_000);
    expect(bytes()).toBeLessThan(before * 0.8);
    expect((await store.read(key)).equals(song)).toBe(true);
    await store.delete(key);
    expect(kept.size).toBe(0);
    // Deleted while it was being made smaller.
    await store.write(key, song);
    await store.tighten(key, async () => { await store.delete(key); }, 1);
    expect(kept.size).toBe(0);
  }, 30_000);
});

describe("the PDIM server", () => {
  let folder = "";
  afterEach(() => fs.rm(folder, { recursive: true, force: true }));
  const files = async () => (await fs.readdir(folder, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && /chunks|shared/.test(entry.parentPath));

  it("uses the layers, still reads what it wrote before, and stores nested duplicates once", async () => {
    folder = await fs.mkdtemp(path.join(os.tmpdir(), "pdim-layers-"));
    const song = beat({ seconds: 3 }), former = new PdimPocket({ id: "top", name: "top", storagePath: folder, enableVersioning: false, compressionLevel: 6 });
    await former.write("old.txt", Buffer.from("packed with gzip ".repeat(50)));
    await former.close();
    const top = new PdimPocket({ id: "top", name: "top", storagePath: folder, enableVersioning: false });
    await top.open();
    expect((await top.read("old.txt")).toString()).toContain("packed with gzip");
    let pocket = top;
    const levels: PdimPocket[] = [];
    for (let level = 0; level < 5; level++) { pocket = await pocket.createNestedDimension("in"); levels.push(pocket); await pocket.write("song.wav", song); }
    const places = await files(), nodes = new Set(await Promise.all(places.map(async (entry) => (await fs.stat(path.join(entry.parentPath, entry.name))).ino)));
    expect(places.length).toBeGreaterThan(5);
    expect(nodes.size).toBe(2); // the old text and one song
    const one = await fs.readFile(path.join(places.find((entry) => entry.parentPath.includes("in"))!.parentPath, places.find((entry) => entry.parentPath.includes("in"))!.name));
    expect(isLayered(one)).toBe(true);
    expect(one.length).toBeLessThan(gzipSync(song, { level: 9 }).length * 0.85);
    for (const level of levels.slice(1)) await level.delete("song.wav");
    expect((await levels[0].read("song.wav")).equals(song)).toBe(true);
    const part: Buffer[] = [];
    for await (const piece of (await levels[0].openFile("song.wav")).pieces(1_000, 2_000)) part.push(piece);
    expect(Buffer.concat(part).equals(song.subarray(1_000, 2_000))).toBe(true);
    await levels[0].delete("song.wav");
    expect(await files()).toHaveLength(1);
  }, 30_000);

  it("never swaps content for a summary or a lossy version unless it is asked to", async () => {
    const lyrics = Buffer.from("Line of a song that has to stay exactly as it is\n".repeat(200)), wav = beat({ seconds: 40 });
    for (const [data, name, type] of [[lyrics, "lyrics.txt", "text/plain"], [wav, "master.wav", "audio/wav"], [Buffer.from(JSON.stringify({ list: Array(50).fill({ a: 1 }) })), "p.json", "application/json"]] as const) {
      const { data: packed, codec } = await compressionRouter.process(data, name, type);
      expect(codec).toBe("layers");
      expect((await unpackLayers(packed)).equals(data)).toBe(true);
    }
  }, 60_000);
});
