import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PLAYER_PART_BYTES, sendStored, type StoredFile } from "../../server/lib/sendStored.js";
import { HybridImmutableByteStore } from "../../server/services/hybridImmutableByteStore.js";
import { PocketDimension } from "../../server/pocket-dimension/index.js";

const MB = 1024 * 1024;
const song = randomBytes(10 * MB + 123);
const kept = new Map<string, string>();
let reads: string[] = [];
const storage = {
  get: async (key: string) => { if (/chunk/.test(key)) reads.push(key); return kept.get(key) ?? null; },
  set: async (key: string, value: string) => { kept.set(key, value); return "OK"; },
  setnx: async (key: string, value: string) => kept.has(key) ? 0 : (kept.set(key, value), 1),
  del: async (...keys: string[]) => keys.filter((key) => kept.delete(key)).length,
};
const files: Record<string, StoredFile> = {};
let origin = "";
const server = createServer(express()
  .get("/:name", async (req, res) => {
    try { await sendStored(req, res, files[req.params.name], { "Content-Type": "audio/wav", "Cache-Control": "private" }); }
    catch { res.status(404).json({ error: "gone" }); }
  }));

beforeAll(async () => {
  const pocket = new PocketDimension({ id: "songs", name: "songs", enableDeduplication: true, storage, chunkSize: 4 * MB });
  await pocket.write("song.wav", song);
  files.pocket = await pocket.openFile("song.wav");
  const store = new HybridImmutableByteStore(storage);
  const key = "hybrid:v2:00000000-0000-4000-8000-000000000000";
  await store.write(key, song);
  files.hybrid = await store.openFile(key);
  files.empty = { size: 0, async *pieces() {} };
  files.missing = { size: 10, async *pieces() { throw new Error("not there"); } };
  files.torn = { size: 2 * MB, async *pieces() { yield Buffer.alloc(MB); throw new Error("the storage went away"); } };
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });

const ask = async (name: string, headers: Record<string, string> = {}, method = "GET") => {
  reads = [];
  const reply = await fetch(`${origin}/${name}`, { method, headers });
  return { status: reply.status, headers: reply.headers, body: Buffer.from(await reply.arrayBuffer()) };
};

describe.each(["pocket", "hybrid"])("a song out of the %s storage", (name) => {
  it("arrives whole and unchanged", async () => {
    const { status, headers, body } = await ask(name);
    expect([status, headers.get("content-length"), headers.get("accept-ranges"), headers.get("content-type")]).toEqual([200, String(song.length), "bytes", "audio/wav"]);
    expect(body.equals(song)).toBe(true);
  });

  it.each([
    ["bytes=0-3", 0, 4], ["bytes=-5", song.length - 5, song.length], [`bytes=${4 * MB - 2}-${4 * MB + 1}`, 4 * MB - 2, 4 * MB + 2],
    [`bytes=${9 * MB}-`, 9 * MB, song.length], [`bytes=${song.length - 1}-${song.length + 99}`, song.length - 1, song.length], [`bytes=${4 * MB}-${8 * MB - 1}`, 4 * MB, 8 * MB],
  ])("gives exactly %s", async (range, start, end) => {
    const { status, headers, body } = await ask(name, { range });
    expect([status, headers.get("content-range"), headers.get("content-length")]).toEqual([206, `bytes ${start}-${end - 1}/${song.length}`, String(end - start)]);
    expect(body.equals(song.subarray(start, end))).toBe(true);
    expect(reads.length).toBeLessThanOrEqual(2); // never the whole song
  });

  it("feeds a player part by part until the song is complete", async () => {
    const heard: Buffer[] = [];
    for (let at = 0; at < song.length;) {
      const { status, headers, body } = await ask(name, { range: `bytes=${at}-`, "sec-fetch-dest": "audio" });
      expect(status).toBe(206);
      expect(body.length).toBeLessThanOrEqual(PLAYER_PART_BYTES);
      expect(headers.get("content-range")).toBe(`bytes ${at}-${at + body.length - 1}/${song.length}`);
      heard.push(body);
      at += body.length;
    }
    expect(heard).toHaveLength(3);
    expect(Buffer.concat(heard).equals(song)).toBe(true);
  });

  it("answers what cannot be answered", async () => {
    const { status, headers, body } = await ask(name, { range: `bytes=${song.length}-` });
    expect([status, headers.get("content-range")]).toEqual([416, `bytes */${song.length}`]);
    expect(headers.get("content-type")).toContain("json");
    expect(JSON.parse(body.toString()).error).toBeTruthy();
    const head = await ask(name, {}, "HEAD");
    expect([head.status, head.headers.get("content-length"), head.body.length, reads.length]).toEqual([200, String(song.length), 0, 0]);
  });
});

describe("a file that is not what it should be", () => {
  it("is an ordinary error when nothing was sent yet", async () => {
    const { status, headers } = await ask("missing");
    expect(status).toBe(404);
    expect(headers.get("content-type")).toContain("json");
    expect((await ask("empty")).status).toBe(200);
  });
  it("breaks the connection when half of it was sent, instead of looking complete", async () => {
    await expect(ask("torn")).rejects.toThrow();
    expect((await ask("empty")).body).toHaveLength(0); // the app goes on
  });
  it("lets go when the listener leaves", async () => {
    let read = 0, closed = false;
    files.long = { size: 400 * MB, async *pieces() { try { for (; read < 400; read++) yield Buffer.alloc(MB); } finally { closed = true; } } };
    const leaving = new AbortController();
    const reply = await fetch(`${origin}/long`, { signal: leaving.signal });
    await reply.body!.getReader().read();
    leaving.abort();
    for (let waited = 0; !closed && waited < 5_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(true);
    expect(read).toBeLessThan(100);
  });
  it("still opens files that were stored in large pieces", async () => {
    const key = "hybrid:v2:00000000-0000-4000-8000-000000000001", store = new HybridImmutableByteStore(storage);
    const small = randomBytes(100_000);
    await store.write(key, small);
    const { chunkSize, ...former } = JSON.parse(kept.get(key)!);
    expect(chunkSize).toBe(4 * MB);
    kept.set(key, JSON.stringify(former));
    expect((await store.read(key)).equals(small)).toBe(true);
    kept.set(key, JSON.stringify({ ...former, chunkSize: 1 }));
    await expect(store.openFile(key)).rejects.toThrow("Corrupt");
  });
});
