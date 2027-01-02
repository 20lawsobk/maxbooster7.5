/**
 * The location database is a file that no new copy of the app comes with. It
 * must arrive by itself, never be replaced by a broken one, and never stop DNS.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/lib/cronScheduler.js", () => ({ default: { schedule: vi.fn() } }));

const DAY = 86_400_000;
let folder = "";
let file = "";

function tarOf(entries: Array<[string, Buffer]>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, body] of entries) {
    const head = Buffer.alloc(512);
    head.write(name, 0, "latin1");
    head.write(body.length.toString(8).padStart(11, "0"), 124, "latin1");
    head.write("0", 156, "latin1");
    parts.push(head, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}
const NEW = Buffer.from("new database ".repeat(100));
const download = () => gzipSync(tarOf([["GeoLite2_1/LICENSE.txt", Buffer.from("text")], ["GeoLite2_1/GeoLite2-Country.mmdb", NEW]]));

async function world(more: Record<string, unknown> = {}) {
  vi.resetModules(); // each test starts without an earlier failure
  const { ensureGeoDb } = await import("../../server/services/geoDbRefresh");
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const given = {
    env: { MAXMIND_ACCOUNT_ID: "123", MAXMIND_LICENSE_KEY: "example-key" },
    enabled: () => true,
    paths: () => [file],
    fetch: (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(download()); }) as unknown as typeof fetch,
    prove: vi.fn(async () => undefined),
    reload: vi.fn(async () => true),
    now: Date.now,
    ...more,
  };
  return { run: (extra = {}) => ensureGeoDb({ ...given, ...extra }), calls, given };
}

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "geodb-"));
  file = path.join(folder, "data", "GeoLite2-Country.mmdb");
});
afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));
const age = (days: number) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "old");
  const at = new Date(Date.now() - days * DAY);
  fs.utimesSync(file, at, at);
};

describe("the location database arrives by itself", () => {
  it("missing: fetched, proved, put in place, and read", async () => {
    const w = await world();
    expect(await w.run()).toBe("updated");
    expect(fs.readFileSync(file)).toEqual(NEW);
    expect(w.calls[0].url).toBe("https://download.maxmind.com/geoip/databases/GeoLite2-Country/download?suffix=tar.gz");
    expect(w.calls[0].url).not.toContain("example-key");
    expect(w.given.prove).toHaveBeenCalledOnce();
    expect(w.given.reload).toHaveBeenCalledOnce();
    expect(fs.readdirSync(path.dirname(file))).toEqual(["GeoLite2-Country.mmdb"]); // nothing left behind
    expect(await w.run()).toBe("fresh");
    expect(w.calls).toHaveLength(1);
  });

  it("fetched again after 30 days, not before", async () => {
    const w = await world();
    age(29);
    expect(await w.run()).toBe("fresh");
    age(31);
    expect(await w.run()).toBe("updated");
  });

  it("switched off, or without keys, nothing is asked", async () => {
    const w = await world();
    expect(await w.run({ enabled: () => false })).toBe("off");
    expect(await w.run({ env: {} })).toBe("no-keys");
    expect(w.calls).toHaveLength(0);
  });

  it("a folder that cannot be written to: the next one is used", async () => {
    const blocked = path.join(folder, "blocked");
    fs.writeFileSync(blocked, "a file, not a folder");
    const w = await world({ paths: () => [path.join(blocked, "GeoLite2-Country.mmdb"), file] });
    expect(await w.run()).toBe("updated");
    expect(fs.existsSync(file)).toBe(true);
  });
});

describe("a failure leaves everything as it was", () => {
  it.each([
    ["refused keys", { fetch: async () => new Response("no", { status: 401 }) }],
    ["no connection", { fetch: async () => { throw new Error("offline"); } }],
    ["not an archive", { fetch: async () => new Response("hello") }],
    ["an archive without a database", { fetch: async () => new Response(gzipSync(tarOf([["a.txt", NEW]]))) }],
    ["an archive that is cut off", { fetch: async () => new Response(gzipSync(tarOf([["a.mmdb", NEW]]).subarray(0, 900))) }],
    ["a database that does not answer", { prove: async () => { throw new Error("not a database"); } }],
  ])("%s", async (_what, more) => {
    age(40);
    const w = await world(more);
    expect(await w.run()).toBe("failed");
    expect(fs.readFileSync(file, "utf8")).toBe("old");
    expect(fs.readdirSync(path.dirname(file))).toEqual(["GeoLite2-Country.mmdb"]);
    expect(w.given.reload).not.toHaveBeenCalled();
    // not asked again at once, but asked again later
    expect(await w.run()).toBe("waiting");
    expect(await w.run({ now: () => Date.now() + 7 * 3_600_000 })).toBe("failed");
  });

  it("one process at a time, and a lock left by a dead one does not last", async () => {
    const w = await world();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.lock`, "1");
    expect(await w.run()).toBe("busy");
    const old = new Date(Date.now() - 11 * 60_000);
    fs.utimesSync(`${file}.lock`, old, old);
    expect(await w.run()).toBe("updated");
  });
});

describe("the rest of the location lookup", () => {
  const read = (name: string) => fs.readFileSync(name, "utf8");
  it("an address known only by country or only by continent still counts", () => {
    const code = read("server/services/geoDns.ts");
    expect(code).toContain("result.continent?.code");
    expect(code).toContain("(result.country ?? result.registered_country)?.iso_code");
  });
  it("a DNS question over HTTPS without a forwarding header is answered, not an error", () => {
    expect(read("server/routes/dns.ts")).toContain('String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() || req.ip');
  });
  it("the by-hand script saves the file where the app looks for it", () => {
    expect(read("scripts/download-geodb.sh")).toContain('OUT_FILE="$GEODB_FILE"');
  });
});
