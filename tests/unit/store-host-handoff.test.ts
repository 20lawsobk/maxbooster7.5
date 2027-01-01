/**
 * The DNS system's own front door passes every request on to the app at the
 * app's own address. Whoever hosts the app writes its own "forwarded host" at
 * its entrance, so the store's name travels in a note the front door signs
 * with the secret it shares with the app. The app takes the name from that
 * note only, and only when the signature is right and fresh.
 */
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { handedOver, storeHostHandoff, storeHostProof } from "../../server/middleware/storeHostHandoff";
import { plainAddress, plainHost, storeHostNote } from "../../tls-proxy/src/storeHostNote";

// Example values only: no real domain, address or secret is written in the code.
const SECRET = "example-shared-secret-0123456789abcdef";
const STORE = "artist-store.stores.example";
const VISITOR = "198.51.100.7";
const NOW = 1_800_000_000_000;
const read = (file: string) => readFileSync(file, "utf8");

/** What the front door sends, in the shape the app reads it. */
function note(host = STORE, visitor: string | undefined = VISITOR, secret = SECRET, nowMs = NOW) {
  const sent = storeHostNote(host, visitor, secret, nowMs);
  return { host: sent["x-store-host"], visitor: sent["x-store-visitor"], proof: sent["x-store-proof"], sent };
}

describe("the front door's note and the app's check agree", () => {
  it("a note the front door writes is accepted by the app, name and visitor both", () => {
    expect(handedOver(note(), SECRET, NOW)).toEqual({ host: STORE, visitor: VISITOR });
    // as the proxy really sees them: mixed case with a port, and an IPv4 visitor in IPv6 clothing
    expect(handedOver(note("Artist-Store.Stores.Example:443", "::ffff:198.51.100.7"), SECRET, NOW))
      .toEqual({ host: STORE, visitor: VISITOR });
    expect(handedOver(note(STORE, "2001:db8::7"), SECRET, NOW)).toEqual({ host: STORE, visitor: "2001:db8::7" });
    // an artist's own domain is handed over the same way
    expect(handedOver(note("www.artist.example"), SECRET, NOW)?.host).toBe("www.artist.example");
  });

  it("both sides compute the very same signature", () => {
    const at = Math.floor(NOW / 1000);
    expect(note().proof).toBe(storeHostProof(STORE, VISITOR, SECRET, at));
    expect(note(STORE, "").proof).toBe(storeHostProof(STORE, "", SECRET, at));
  });

  it("a visitor whose address is unknown is left out, and the name still counts", () => {
    const sent = note(STORE, "not an address");
    expect(sent.sent).not.toHaveProperty("x-store-visitor");
    expect(handedOver(sent, SECRET, NOW)).toEqual({ host: STORE, visitor: null });
  });

  it("the clocks may differ by a few minutes, not more", () => {
    for (const minutes of [-4, 0, 4]) expect(handedOver(note(), SECRET, NOW + minutes * 60_000)?.host).toBe(STORE);
    for (const minutes of [-6, 6, 60, 24 * 60]) expect(handedOver(note(), SECRET, NOW + minutes * 60_000)).toBeNull();
  });
});

describe("a note that is not the front door's changes nothing", () => {
  const good = note();
  it.each([
    ["signed with another secret", note(STORE, VISITOR, "another-shared-secret-0123456789abcdef"), SECRET],
    ["the app has no secret", good, undefined],
    ["the app's secret is too short to be one", note(STORE, VISITOR, "short"), "short"],
    ["a different name than the one signed", { ...good, host: "other-store.stores.example" }, SECRET],
    ["a different visitor than the one signed", { ...good, visitor: "198.51.100.99" }, SECRET],
    ["the visitor removed after signing", { ...good, visitor: undefined }, SECRET],
    ["no signature", { ...good, proof: undefined }, SECRET],
    ["a signature without its time", { ...good, proof: String(good.proof).split(".")[1] }, SECRET],
    ["a signature with a made-up time", { ...good, proof: `1800000123.${String(good.proof).split(".")[1]}` }, SECRET],
    ["a made-up signature", { ...good, proof: `${Math.floor(NOW / 1000)}.${"0".repeat(64)}` }, SECRET],
    ["the header sent twice", { ...good, host: `${STORE}, ${STORE}` }, SECRET],
    ["a visitor that is not an address", { ...good, visitor: "someone" }, SECRET],
  ] as const)("%s", (_what, sent, secret) => {
    expect(handedOver(sent, secret, NOW)).toBeNull();
  });

  it.each([
    "Artist-Store.Stores.Example", "stores", "localhost", "203.0.113.10", "a..stores.example", "-a.stores.example",
    "a b.stores.example", "a.stores.example/x", "a.stores.example:443", `${"a".repeat(64)}.stores.example`, "",
  ])("a name the front door would never send (%s), even correctly signed", (host) => {
    const at = Math.floor(NOW / 1000);
    expect(handedOver({ host, visitor: VISITOR, proof: storeHostProof(host, VISITOR, SECRET, at) }, SECRET, NOW)).toBeNull();
  });
});

describe("the front door", () => {
  it("sends no note without a real shared secret", () => {
    expect(storeHostNote(STORE, VISITOR, undefined, NOW)).toEqual({});
    expect(storeHostNote(STORE, VISITOR, "", NOW)).toEqual({});
    expect(storeHostNote(STORE, VISITOR, "short", NOW)).toEqual({});
    expect(storeHostNote("", VISITOR, SECRET, NOW)).toEqual({});
  });

  it("writes the name and the address plainly", () => {
    expect(plainHost(" Store.Example. ")).toBe("store.example");
    expect(plainHost("Store.Example:443")).toBe("store.example");
    expect(plainAddress("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(plainAddress("2001:db8::1")).toBe("2001:db8::1");
    expect(plainAddress(undefined)).toBe("");
    expect(plainAddress("unix:/socket")).toBe("");
  });

  it("adds the note to pages and to live connections, and drops any note a visitor sent", () => {
    const proxy = read("tls-proxy/src/sniProxy.ts");
    expect(proxy).toContain('import { storeHostNote } from "./storeHostNote.js";');
    expect(proxy).toContain("Object.assign(headers, storeHostNote(originalHost, req.socket.remoteAddress));");
    expect(proxy).toContain("...Object.entries(storeHostNote(originalHost, socket.remoteAddress)).map(");
    for (const name of ["x-store-host", "x-store-visitor", "x-store-proof"]) {
      expect(proxy).toContain(`delete headers["${name}"];`);
    }
    expect(proxy.indexOf('delete headers["x-store-proof"];')).toBeLessThan(proxy.indexOf("Object.assign(headers, storeHostNote("));
  });
});

describe("the front door talks only to the app", () => {
  it("checks the app's certificate, for pages and for live connections alike", () => {
    const proxy = read("tls-proxy/src/sniProxy.ts");
    // The note is for the app's eyes only: an unchecked connection could be listened in on.
    expect(proxy).not.toContain("rejectUnauthorized");
    expect(proxy).toContain("tls.connect({ host: BACKEND_HOST, port: BACKEND_PORT, servername: BACKEND_HOST }, onOpen)");
  });

  it("assumes no host: where the app answers is a setting, and it will not start without it", () => {
    for (const file of ["tls-proxy/src/sniProxy.ts", "tls-proxy/src/index.ts", "tls-proxy/src/certStore.ts", "tls-proxy/src/storeHostNote.ts"]) {
      expect(read(file), file).not.toMatch(/replit/i);
    }
    const start = read("tls-proxy/src/index.ts");
    expect(start).toContain('"[fatal] BACKEND_HOST is required: the host name where the app itself answers"');
    expect(start).toContain("DNS_SYNC_SECRET is not set");
  });
});

describe("the app, asked through a real server", () => {
  const before = process.env.DNS_SYNC_SECRET;
  const servers: Array<{ close: () => void }> = [];
  const bases: Record<string, string> = {};

  beforeAll(async () => {
    process.env.DNS_SYNC_SECRET = SECRET;
    // Both ways an app can stand behind its host: trusting the hop in front of it, or not.
    for (const [name, trust] of [["trusting", true], ["not trusting", false]] as const) {
      const app = express();
      app.set("trust proxy", trust);
      app.use(storeHostHandoff);
      app.get("/seen", (req, res) => {
        res.json({
          hostname: req.hostname,
          ip: req.ip,
          left: Object.keys(req.headers).filter((header) => header.startsWith("x-store-")),
        });
      });
      const server = app.listen(0, "127.0.0.1");
      await new Promise((resolve) => server.once("listening", resolve));
      servers.push(server);
      bases[name] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }
  });

  afterAll(() => {
    for (const server of servers) server.close();
    if (before === undefined) delete process.env.DNS_SYNC_SECRET;
    else process.env.DNS_SYNC_SECRET = before;
  });

  const seen = async (base: string, headers: Record<string, string>) =>
    (await (await fetch(`${base}/seen`, { headers })).json()) as { hostname: string; ip: string; left: string[] };

  it.each(["trusting", "not trusting"])("a signed note makes the request the store's own (%s the hop in front)", async (name) => {
    // The host's entrance has written its own forwarded host, as it does in production.
    const answer = await seen(bases[name], { ...storeHostNote(STORE, VISITOR, SECRET), "x-forwarded-host": "app.host.example" });
    expect(answer.hostname).toBe(STORE);
    expect(answer.left).toEqual([]);
    if (name === "trusting") expect(answer.ip).toBe(VISITOR);
  });

  it.each(["trusting", "not trusting"])("an unsigned or forged note leaves the request as it was, and is not passed on (%s)", async (name) => {
    const plain = await seen(bases[name], {});
    const forged = await seen(bases[name], {
      "x-store-host": STORE, "x-store-visitor": VISITOR, "x-store-proof": `${Math.floor(Date.now() / 1000)}.${"0".repeat(64)}`,
    });
    const bare = await seen(bases[name], { "x-store-host": STORE });
    const wrongSecret = await seen(bases[name], storeHostNote(STORE, VISITOR, "another-shared-secret-0123456789abcdef"));
    for (const answer of [forged, bare, wrongSecret]) {
      expect(answer.hostname).toBe(plain.hostname);
      expect(answer.ip).toBe(plain.ip);
      expect(answer.left).toEqual([]);
    }
    expect(plain.hostname).toBe("127.0.0.1");
  });

  it("the app checks the note before anything else reads the host", () => {
    const boot = read("server/index.ts");
    const made = boot.indexOf("const app = express();");
    const handoff = boot.indexOf("app.use(storeHostHandoff);");
    expect(made).toBeGreaterThan(-1);
    expect(handoff).toBeGreaterThan(made);
    // nothing else is mounted between making the app and the hand-off check
    expect(boot.slice(made, handoff)).not.toMatch(/app\.(use|get|post|set)\(/);
    expect(handoff).toBeLessThan(boot.indexOf("app.use(securityMiddleware"));
    expect(handoff).toBeLessThan(boot.indexOf("storeAddressCheckAnswer(req.hostname)"));
  });
});
