/**
 * A store's public address: {name}.{store domain} (the STOREFRONT_SUBDOMAIN setting),
 * for example artist-store.stores.example. It is handed out only while that
 * address is known to reach this app; otherwise the link is the store's page
 * on the app, which always works.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

import {
  STORE_ADDRESS_CHECK_PATH,
  StoreAddresses,
  WHOLE_DOMAIN_LABEL,
  storeAddressCheckAnswer,
  storeLabel,
} from "../../server/services/storeAddress";
import { getStorefrontPathUrl } from "../../server/config/storefrontUrls";
import { originValidation } from "../../server/middleware/requestValidation";

// An example domain. The real one is the STOREFRONT_SUBDOMAIN setting, never written in the code.
const DOMAIN = "stores.example";
const PAGE = (slug: string) => getStorefrontPathUrl(slug);

/** The public internet, as far as these tests go: which addresses reach the app. */
function world({ domain = DOMAIN as string | null, pageLinksOnly = false } = {}) {
  const state = { domain, pageLinksOnly, reaching: new Set<string>(), asked: [] as string[], broken: false };
  const clock = { now: 1_800_000_000_000 };
  const addresses = new StoreAddresses({
    domain: () => state.domain,
    pageLinksOnly: () => state.pageLinksOnly,
    now: () => clock.now,
    ask: async (host) => {
      state.asked.push(host);
      if (state.broken) throw new Error("getaddrinfo ENOTFOUND");
      return state.reaching.has(host) || state.reaching.has(`*.${host.split(".").slice(1).join(".")}`);
    },
  });
  /** Lets the checks that were put in line finish. */
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
  return { state, clock, addresses, settle, minutes: (n: number) => { clock.now += n * 60_000; } };
}
/** A store whose name is its slug, as every store is created; `more` overrides any part. */
const store = (more: Record<string, unknown> = {}) => {
  const slug = (more.slug as string | undefined) ?? "artist-store";
  return { slug, subdomain: slug, isSubdomainActive: true, ...more };
};

describe("the name a store has under the store domain", () => {
  it("is the store's own name while that name is switched on, and nothing otherwise", () => {
    expect(storeLabel(store())).toBe("artist-store");
    expect(storeLabel(store({ subdomain: "b-side", isSubdomainActive: true }))).toBe("b-side");
    expect(storeLabel(store({ subdomain: " B-Side ", isSubdomainActive: true }))).toBe("b-side");
    // The slug is not an address: the router sends a visitor by store name only.
    expect(storeLabel(store({ subdomain: "b-side", isSubdomainActive: false }))).toBeNull();
    expect(storeLabel(store({ subdomain: null, isSubdomainActive: true }))).toBeNull();
    expect(storeLabel({ slug: "artist-store" })).toBeNull();
  });

  it("is never something that cannot be a host name", () => {
    for (const bad of ["-lead", "trail-", "under_score", "dot.ted", "space d", "a".repeat(64), "", WHOLE_DOMAIN_LABEL]) {
      expect(storeLabel(store({ slug: bad })), bad).toBeNull();
      expect(storeLabel(store({ subdomain: bad, isSubdomainActive: true })), bad).toBeNull();
    }
    expect(storeLabel(store({ slug: "a".repeat(63) }))).toBe("a".repeat(63));
  });

  it("a store with no name keeps its page link even when the whole domain is connected", async () => {
    const w = world();
    w.state.reaching.add(`*.${DOMAIN}`);
    w.addresses.url(store());
    await w.settle();
    expect(w.addresses.url(store())).toBe(`https://artist-store.${DOMAIN}`);
    expect(w.addresses.url(store({ subdomain: null, isSubdomainActive: false }))).toBe(PAGE("artist-store"));
    expect(w.addresses.url(store({ subdomain: "b-side", isSubdomainActive: false }))).toBe(PAGE("artist-store"));
  });
});

describe("the link handed out for a store", () => {
  it("is name.domain once the whole store domain reaches the app", async () => {
    const w = world();
    w.state.reaching.add(`*.${DOMAIN}`);
    // not known yet: the page on the app, and the check is put in line
    expect(w.addresses.url(store())).toBe(PAGE("artist-store"));
    await w.settle();
    expect(w.addresses.url(store())).toBe("https://artist-store.stores.example");
    expect(w.addresses.url(store({ subdomain: "b-side", isSubdomainActive: true }))).toBe("https://b-side.stores.example");
    // one check covers every store
    expect(w.state.asked.filter((host) => host === `${WHOLE_DOMAIN_LABEL}.${DOMAIN}`)).toHaveLength(1);
    expect(w.addresses.status()).toMatchObject({ domain: DOMAIN, wholeDomainServing: true });
  });

  it("stays the page on the app while the store domain is not connected", async () => {
    const w = world();
    expect(w.addresses.url(store())).toBe(PAGE("artist-store"));
    await w.settle();
    expect(w.addresses.url(store())).toBe(PAGE("artist-store"));
    expect(w.addresses.status()).toMatchObject({ domain: DOMAIN, wholeDomainServing: false });
  });

  it("is a single store's own address when only that address was connected", async () => {
    const w = world();
    w.state.reaching.add(`artist-store.${DOMAIN}`);
    // first the whole domain is asked; single addresses only once that is known to be no
    for (let round = 0; round < 2; round++) {
      w.addresses.url(store());
      w.addresses.url(store({ slug: "other-store" }));
      await w.settle();
    }
    expect(w.state.asked).toEqual([`${WHOLE_DOMAIN_LABEL}.${DOMAIN}`, `artist-store.${DOMAIN}`, `other-store.${DOMAIN}`]);
    expect(w.addresses.url(store())).toBe("https://artist-store.stores.example");
    expect(w.addresses.url(store({ slug: "other-store" }))).toBe(PAGE("other-store"));
  });

  it("is the page on the app when store addresses are off, or the store has no usable name", async () => {
    const off = world({ domain: null });
    off.state.reaching.add(`*.${DOMAIN}`);
    expect(off.addresses.url(store())).toBe(PAGE("artist-store"));
    await off.settle();
    expect(off.addresses.url(store())).toBe(PAGE("artist-store"));
    expect(off.state.asked).toEqual([]);
    expect(off.addresses.status()).toEqual({ domain: null, wholeDomainServing: false, checkedAt: null });

    const forced = world({ pageLinksOnly: true });
    forced.state.reaching.add(`*.${DOMAIN}`);
    forced.addresses.url(store());
    await forced.settle();
    expect(forced.addresses.url(store())).toBe(PAGE("artist-store"));
    expect(forced.state.asked).toEqual([]);

    const w = world();
    w.state.reaching.add(`*.${DOMAIN}`);
    w.addresses.url(store());
    await w.settle();
    expect(w.addresses.url(store({ slug: "under_score" }))).toBe(PAGE("under_score"));
  });

  it("goes back to the page on the app when the address stops answering, and returns when it answers again", async () => {
    const w = world();
    w.state.reaching.add(`*.${DOMAIN}`);
    w.addresses.url(store());
    await w.settle();
    expect(w.addresses.url(store())).toBe("https://artist-store.stores.example");

    // one missed answer does not take a working address away
    w.state.reaching.clear();
    w.minutes(11);
    w.addresses.url(store());
    await w.settle();
    expect(w.addresses.url(store())).toBe("https://artist-store.stores.example");
    // a second one in a row does
    w.minutes(4);
    w.addresses.url(store());
    await w.settle();
    expect(w.addresses.url(store())).toBe(PAGE("artist-store"));

    // (and a single address is then asked about afresh, not trusted from before)
    await w.settle();
    expect(w.addresses.url(store())).toBe(PAGE("artist-store"));

    w.state.reaching.add(`*.${DOMAIN}`);
    w.minutes(4);
    w.addresses.url(store());
    await w.settle();
    expect(w.addresses.url(store())).toBe("https://artist-store.stores.example");
  });

  it("an address that cannot be asked at all is not serving, and nothing throws", async () => {
    const w = world();
    w.state.broken = true;
    expect(await w.addresses.check(WHOLE_DOMAIN_LABEL)).toBe(false);
    expect(w.addresses.url(store())).toBe(PAGE("artist-store"));
    await w.settle();
    expect(w.addresses.url(store())).toBe(PAGE("artist-store"));
  });

  it("does not ask again while an answer is fresh, and never asks for more than a few at once", async () => {
    const w = world();
    for (let i = 0; i < 50; i++) w.addresses.url(store());
    await w.settle();
    for (let i = 0; i < 50; i++) w.addresses.url(store());
    await w.settle();
    expect(w.state.asked.sort()).toEqual([`${WHOLE_DOMAIN_LABEL}.${DOMAIN}`, `artist-store.${DOMAIN}`].sort());
    // many stores at once: the line is bounded, nothing is lost for good
    for (let i = 0; i < 1_000; i++) w.addresses.url(store({ slug: `store-${i}` }));
    await w.settle();
    expect(w.state.asked.length).toBeLessThanOrEqual(2 + 204);
  });

  it("what was learned about one store domain is not carried over to another", async () => {
    const w = world();
    w.state.reaching.add(`*.${DOMAIN}`);
    w.addresses.url(store());
    await w.settle();
    expect(w.addresses.url(store())).toBe("https://artist-store.stores.example");
    w.state.domain = "shops.example";
    expect(w.addresses.url(store())).toBe(PAGE("artist-store"));
    await w.settle();
    expect(w.addresses.url(store())).toBe(PAGE("artist-store"));
    w.state.reaching.add("*.shops.example");
    w.minutes(4);
    w.addresses.url(store());
    await w.settle();
    expect(w.addresses.url(store())).toBe("https://artist-store.shops.example");
  });
});

describe("the check route", () => {
  it("says which host the app saw, so a proxy that drops the store's name is caught", () => {
    expect(storeAddressCheckAnswer("Artist-Store.Stores.Example")).toEqual({ app: "max-booster", host: "artist-store.stores.example" });
    expect(storeAddressCheckAnswer("artist-store.stores.example:443").host).toBe("artist-store.stores.example");
    expect(storeAddressCheckAnswer(undefined).host).toBe("");
    expect(STORE_ADDRESS_CHECK_PATH).toBe("/api/health/store-address");
  });

  it("answers before sign-in, sessions and administrator-only mode, on every host", () => {
    const boot = readFileSync("server/index.ts", "utf8");
    const fastPath = boot.slice(boot.indexOf("// Fast-path health endpoint"), boot.indexOf("const httpServer = createServer(app);"));
    expect(fastPath).toContain('req.path === STORE_ADDRESS_CHECK_PATH && req.method === "GET"');
    expect(fastPath).toContain("res.json(storeAddressCheckAnswer(req.hostname))");
    expect(fastPath).toContain('res.setHeader("Cache-Control", "no-store")');
  });
});

describe("a store page opened on its own address can act", () => {
  const send = (request: Record<string, unknown>) => {
    const res = { status: vi.fn(), json: vi.fn() };
    res.status.mockReturnValue(res);
    const next = vi.fn();
    originValidation({ method: "POST", path: "/api/storefront/store-1/like", body: {}, get: () => undefined, ip: "203.0.113.9", ...request } as never,
      res as never, next);
    return { res, next };
  };
  // The store domain comes from STOREFRONT_SUBDOMAIN, written as the shape of a store's address.
  beforeEach(() => { vi.unstubAllEnvs(); vi.stubEnv("BASE_DOMAIN", ""); vi.stubEnv("STOREFRONT_SUBDOMAIN", `*.${DOMAIN}`); });

  it("through the certificate proxy, a request from the address it arrived on is same-origin", () => {
    // the proxy sends the app's own host name and the store's in X-Forwarded-Host (what req.hostname reads)
    const { res, next } = send({ headers: { host: "maxbooster.replit.app", origin: "https://artist-store.stores.example" }, hostname: "artist-store.stores.example" });
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it("connected directly, it is same-origin as before", () => {
    const { next } = send({ secure: true, headers: { host: "artist-store.stores.example", origin: "https://artist-store.stores.example" }, hostname: "artist-store.stores.example" });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["another store's address", "https://other-store.stores.example", "artist-store.stores.example"],
    ["a look-alike domain", "https://artist-store.stores.example.evil.example", "artist-store.stores.example.evil.example"],
    ["a domain that is not the store domain", "https://artist-store.shops.example", "artist-store.shops.example"],
    ["plain http", "http://artist-store.stores.example", "artist-store.stores.example"],
    ["another port", "https://artist-store.stores.example:8443", "artist-store.stores.example"],
  ])("%s is refused", (_name, origin, hostname) => {
    const { res, next } = send({ headers: { host: "maxbooster.replit.app", origin }, hostname });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("with store addresses off, nothing extra is accepted", () => {
    vi.stubEnv("STOREFRONT_SUBDOMAIN", "");
    const { res } = send({ headers: { host: "maxbooster.replit.app", origin: "https://artist-store.stores.example" }, hostname: "artist-store.stores.example" });
    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe("every store link comes from this one rule", () => {
  const read = (file: string) => readFileSync(file, "utf8");

  it("the store service and the subdomain reservation ask it", () => {
    const service = read("server/services/storefrontService.ts");
    const method = service.slice(service.indexOf("  getStorefrontUrl("));
    expect(method).toContain("return storefrontPublicUrl(storefront);");
    expect(method).not.toMatch(/return `https:/);
    // A name that was just given: the link follows it, through the same rule.
    expect(read("server/services/storeName.ts")).toContain("this.linkFor({ slug: store.slug, subdomain: name, isSubdomainActive: true })");
    expect(read("server/services/storeName.ts")).toMatch(/linkFor: \(store: \{[^}]+\}\) => string = storefrontPublicUrl/);
    expect(read("server/modules/domains/domain.controller.ts")).toContain("publicUrl: change.link");
  });

  it("no domain is written into it", () => {
    const rule = read("server/services/storeAddress.ts");
    const code = rule.split("\n").filter((line) => !/^\s*(?:\*|\/\*|\/\/)/.test(line)).join("\n");
    expect(code.match(/[a-z0-9-]+\.(?:com|net|org|shop|app|io|example)\b/gi) ?? []).toEqual([]);
    expect(rule).toContain('import { platformDomain } from "../config/appAddress.js";');
  });
});
