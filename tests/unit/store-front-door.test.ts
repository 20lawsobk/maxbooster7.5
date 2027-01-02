/** The front door at Cloudflare and its set-up: what it sends the app, and what it does to the domain. */
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it } from "vitest";
import { storeHostHandoff } from "../../server/middleware/storeHostHandoff";
// @ts-expect-error plain JavaScript
import { passOn } from "../../scripts/front-door/worker.mjs";
// @ts-expect-error plain JavaScript
import { missingRecords, readSettings, recordsToday, setUp } from "../../scripts/front-door/setup.mjs";

const DOMAIN = "stores.example";
const SECRET = "example-shared-secret-0123456789abcdef";
const ENV = { APP_HOST: "app.example", DNS_SYNC_SECRET: SECRET };
const SETTINGS = { STOREFRONT_SUBDOMAIN: `*.${DOMAIN}`, APP_URL: "https://app.example", DNS_SYNC_SECRET: SECRET, CLOUDFLARE_API_TOKEN: "example-token" };

describe("a visitor on a store's name", () => {
  it("reaches the app as that store, with their own address, body and query, and redirects kept", async () => {
    const before = process.env.DNS_SYNC_SECRET;
    process.env.DNS_SYNC_SECRET = SECRET;
    const app = express();
    app.set("trust proxy", true);
    app.use(storeHostHandoff);
    app.get("/away", (_req, res) => res.redirect(302, "/elsewhere"));
    app.all("/seen", express.text(), (req, res) => {
      res.json({ host: req.hostname, ip: req.ip, q: req.query.q, body: req.body, method: req.method, cookie: req.get("cookie"), left: Object.keys(req.headers).filter((h) => h.startsWith("x-store-")) });
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((done) => server.once("listening", done));
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const sent: string[] = [];
    const send = (url: string, init: RequestInit) => { sent.push(url); return fetch(url.replace("https://app.example", local), init); };
    try {
      const reply = await passOn(new Request(`https://artist.${DOMAIN}/seen?q=1`, {
        method: "POST", body: "hello", headers: { "content-type": "text/plain", "cf-connecting-ip": "198.51.100.7", cookie: "a=b", "x-store-host": `other.${DOMAIN}` },
      }), ENV, send);
      expect(await reply.json()).toEqual({ host: `artist.${DOMAIN}`, ip: "198.51.100.7", q: "1", body: "hello", method: "POST", cookie: "a=b", left: [] });
      expect(sent[0]).toBe("https://app.example/seen?q=1");
      const away = await passOn(new Request(`https://artist.${DOMAIN}/away`), ENV, send);
      expect([away.status, away.headers.get("location")]).toEqual([302, "/elsewhere"]);
      // a front door with another secret is not believed
      const wrong = await passOn(new Request(`https://artist.${DOMAIN}/seen`), { ...ENV, DNS_SYNC_SECRET: "another-secret-0123456789abcdef0123" }, send);
      expect(((await wrong.json()) as { host: string }).host).not.toBe(`artist.${DOMAIN}`);
    } finally {
      server.close();
      if (before === undefined) delete process.env.DNS_SYNC_SECRET; else process.env.DNS_SYNC_SECRET = before;
    }
  });

  it("is never served an answer kept for another store, and always uses https", async () => {
    let init: RequestInit = {};
    await passOn(new Request(`https://artist.${DOMAIN}/`), ENV, async (_url: string, given: RequestInit) => { init = given; return new Response("ok"); });
    expect(init.cache).toBe("no-store");
    expect(init.redirect).toBe("manual");
    const plain = await passOn(new Request(`http://artist.${DOMAIN}/a?b=c`), ENV, async () => { throw new Error("not asked"); });
    expect([plain.status, plain.headers.get("location")]).toEqual([308, `https://artist.${DOMAIN}/a?b=c`]);
  });

  it("gets a plain message when the app is away or the door is not set up", async () => {
    const away = await passOn(new Request(`https://artist.${DOMAIN}/`), ENV, async () => { throw new Error("down: secret detail"); });
    expect(away.status).toBe(502);
    expect(await away.text()).not.toContain("secret detail");
    expect((await passOn(new Request(`https://artist.${DOMAIN}/`), {}, async () => new Response("x"))).status).toBe(500);
  });
});

type Row = Record<string, unknown> & { type: string; name: string; content: string };
const TODAY: Record<string, Record<string, unknown[]>> = {
  [DOMAIN]: { MX: [{ exchange: "MX00.mail.example", priority: 10 }], TXT: [["v=spf1 ", "include:mail.example ~all"]], A: ["203.0.113.5"] },
  [`s1-ionos._domainkey.${DOMAIN}`]: { CNAME: ["s1.dkim.mail.example"], TXT: [["followed through the alias"]] },
  [`_dmarc.${DOMAIN}`]: { CNAME: ["dmarc.mail.example"] },
};
const resolver = {
  resolve: async (name: string, type: string) => {
    const rows = TODAY[name]?.[type];
    if (!rows) throw Object.assign(new Error("none"), { code: "ENODATA" });
    return rows;
  },
};

function cloudflare(more: { zone?: boolean; status?: string; records?: Row[]; routes?: unknown[]; seen?: string | null } = {}) {
  const records = [...(more.records ?? [])];
  const routes = [...(more.routes ?? [])] as Array<Record<string, unknown>>;
  const calls: string[] = [];
  const uploads: FormData[] = [];
  const send = async (url: string, init: RequestInit = {}) => {
    const { hostname, pathname } = new URL(url);
    if (hostname !== "api.cloudflare.com") {
      if (!more.seen) throw new Error("no answer");
      return Response.json({ app: "max-booster", host: more.seen });
    }
    const method = init.method ?? "GET";
    calls.push(`${method} ${pathname.replace("/client/v4", "")}`);
    const ok = (result: unknown) => Response.json({ success: true, result, result_info: { total_pages: 1 } });
    if (pathname.endsWith("/zones")) return ok(more.zone === false ? [] : [{ id: "z1", status: more.status ?? "pending", account: { id: "a1" }, name_servers: ["one.ns.example", "two.ns.example"] }]);
    if (pathname.endsWith("/dns_records")) { if (method === "POST") records.push(JSON.parse(String(init.body))); return ok(records); }
    if (pathname.endsWith("/routes")) { if (method === "POST") routes.push(JSON.parse(String(init.body))); return ok(routes); }
    if (pathname.includes("/scripts/")) { uploads.push(init.body as FormData); return ok({}); }
    throw new Error(`unexpected ${method} ${pathname}`);
  };
  return { send, records, routes, calls, uploads };
}
const run = async (world: ReturnType<typeof cloudflare>, env: Record<string, string> = SETTINGS) => {
  const lines: string[] = [];
  const result = await setUp({ env, send: world.send, resolver, say: (line: string) => lines.push(line) });
  return { result, text: lines.join("\n") };
};

describe("setting it up", () => {
  it("copies the domain's mail records, leads store names to the door, and names the nameservers", async () => {
    const world = cloudflare();
    const { result, text } = await run(world);
    expect(result).toBe("waiting for the nameservers");
    expect(text).toContain("one.ns.example");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("example-token");
    expect(world.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "MX", name: DOMAIN, content: "mx00.mail.example", priority: 10 }),
      expect.objectContaining({ type: "TXT", name: DOMAIN, content: "v=spf1 include:mail.example ~all" }),
      expect.objectContaining({ type: "CNAME", name: `s1-ionos._domainkey.${DOMAIN}`, proxied: false }),
      expect.objectContaining({ type: "A", name: `*.${DOMAIN}`, proxied: true }),
    ]));
    // what an alias leads to is not copied beside it
    expect(world.records.filter((row) => row.name.startsWith("s1-ionos"))).toHaveLength(1);
    expect(world.routes).toEqual([{ pattern: `*.${DOMAIN}/*`, script: "store-front-door" }]);
    const metadata = JSON.parse(await (world.uploads[0].get("metadata") as Blob).text());
    expect(metadata.bindings).toContainEqual({ type: "secret_text", name: "DNS_SYNC_SECRET", text: SECRET });
    expect(await (world.uploads[0].get("worker.mjs") as Blob).text()).toBe(readFileSync("scripts/front-door/worker.mjs", "utf8"));
  });

  it("run again, adds nothing twice and never changes or deletes a record", async () => {
    const world = cloudflare();
    await run(world);
    const count = world.records.length;
    await run(world);
    expect(world.records).toHaveLength(count);
    expect(world.routes).toHaveLength(1);
    expect(world.calls.filter((call) => /^(DELETE|PATCH)/.test(call) || /^PUT .*dns_records/.test(call))).toEqual([]);
  });

  it("after the move, checks the result from outside", async () => {
    expect((await run(cloudflare({ status: "active", seen: `address-check.${DOMAIN}` }))).result).toBe("working");
    expect((await run(cloudflare({ status: "active", seen: "app.example" }))).result).toBe("note not accepted");
    expect((await run(cloudflare({ status: "active", seen: null }))).result).toBe("no answer yet");
  });

  it("stops, in plain words, rather than guess", async () => {
    await expect(run(cloudflare({ zone: false }))).rejects.toThrow(/Add a domain/);
    await expect(run(cloudflare({ records: [{ type: "A", name: `*.${DOMAIN}`, content: "203.0.113.9", proxied: false }] }))).rejects.toThrow(/leads elsewhere/);
    await expect(run(cloudflare({ routes: [{ pattern: `*.${DOMAIN}/*`, script: "someone-elses" }] }))).rejects.toThrow(/Another program/);
    expect(() => readSettings({ ...SETTINGS, CLOUDFLARE_API_TOKEN: "" })).toThrow(/CLOUDFLARE_API_TOKEN/);
    expect(() => readSettings({ ...SETTINGS, DNS_SYNC_SECRET: "short" })).toThrow(/[0-9a-f]{64}/);
    expect(() => readSettings({ ...SETTINGS, APP_URL: `https://app.${DOMAIN}` })).toThrow(/circles/);
    // a DNS hiccup must not be read as "there is no mail record"
    const broken = { resolve: async () => { throw Object.assign(new Error("x"), { code: "ETIMEOUT" }); } };
    await expect(recordsToday(DOMAIN, broken)).rejects.toThrow(/Nothing was changed/);
  });

  it("a name that already leads somewhere at the new place is left alone", () => {
    const there = [{ type: "A", name: `www.${DOMAIN}`, content: "203.0.113.1" }, { type: "TXT", name: DOMAIN, content: '"v=spf1 a" " b"' }];
    expect(missingRecords([
      { type: "CNAME", name: `www.${DOMAIN}`, content: "old.example" }, { type: "TXT", name: DOMAIN, content: "v=spf1 a b" },
    ], there)).toEqual([]);
  });
});
