/**
 * A store's name: the first part of its own address, name.<store domain>.
 * Every screen that picks or changes one goes through the same rule: the store
 * must be the artist's own, the name must be allowed and free, no name ever
 * leads to two stores, and the store's link follows the name it was given.
 * Real domains are offered only when they would really be registered.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../server/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock("../../server/db.js", () => ({ db: {}, pool: {} }));

import {
  StoreNameError,
  StoreNames,
  refusedStoreName,
  storeNameProblem,
  type NamedStore,
  type StoreNameBook,
} from "../../server/services/storeName";
import { WHOLE_DOMAIN_LABEL } from "../../server/services/storeAddress";
import { domainRegistration, requireDomainRegistration } from "../../server/config/appAddress";

// An example domain. The real one is the BASE_DOMAIN setting, never written in the code.
const DOMAIN = "stores.example";
const read = (file: string) => readFileSync(file, "utf8");

/** Where names are kept, as plain lists: the stores, and the two tables the router reads. */
function book(stores: NamedStore[], more: { listed?: Record<string, string>; routed?: Record<string, string>; claimed?: Record<string, string> } = {}) {
  const listed = { ...more.listed };
  const routed = { ...more.routed };
  const claimed = { ...more.claimed };
  const renames: string[] = [];
  const names: StoreNameBook = {
    store: async (id) => stores.find((store) => store.id === id) ?? null,
    holders: async (name, address) => [...new Set([
      ...stores.filter((store) => store.subdomain === name).map((store) => store.id),
      ...(listed[address] ? [listed[address]] : []),
      ...(routed[address] ? [routed[address]] : []),
    ])],
    claimant: async (address) => claimed[address] ?? null,
    rename: async (store, name, address, earlier) => {
      if (stores.some((other) => other.id !== store.id && other.subdomain === name)) {
        throw Object.assign(new Error("duplicate key"), { code: "23505" });
      }
      for (const old of earlier) { delete listed[old]; delete routed[old]; }
      store.subdomain = name;
      store.isSubdomainActive = true;
      listed[address] = store.id;
      routed[address] = store.id;
      renames.push(`${store.id}:${name}`);
    },
  };
  return { names, listed, routed, renames };
}
const shop = (more: Partial<NamedStore> = {}): NamedStore => ({
  id: "store-a", userId: "artist-a", slug: "artist-store", subdomain: "artist-store", isSubdomainActive: true, ...more,
});
const service = (names: StoreNameBook, live: string[] = [], domain: string | null = DOMAIN) =>
  new StoreNames(names, () => domain, (store) =>
    live.includes(store.subdomain) ? `https://${store.subdomain}.${DOMAIN}` : `https://app.example/storefront/${store.slug}`);
const refusal = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { return error as StoreNameError; }
  throw new Error("it was not refused");
};

describe("which names a store may have", () => {
  it("accepts an ordinary name", () => {
    for (const name of ["artist-store", "b-side", "abc", "a1b2", "x".repeat(30)]) expect(storeNameProblem(name), name).toBeNull();
    expect(storeNameProblem("  Artist-Store ")).toBeNull();
  });

  it("refuses names that cannot be an address or that belong to the platform", () => {
    for (const name of ["", "ab", "x".repeat(31), "-lead", "trail-", "two--hyphens", "under_score", "dot.ted", "space d", "émile"]) {
      expect(storeNameProblem(name), name).toBeTypeOf("string");
    }
    for (const name of ["www", "api", "admin", "mail", "ns1", "login", "support", "checkout", "maxbooster", WHOLE_DOMAIN_LABEL]) {
      expect(storeNameProblem(name), name).toMatch(/reserved/);
    }
  });
});

describe("giving a store a name", () => {
  it("the store takes the name, its earlier name is let go, and the link follows", async () => {
    const a = shop();
    const b = book([a], { listed: { [`artist-store.${DOMAIN}`]: "store-a" }, routed: { [`artist-store.${DOMAIN}`]: "store-a" } });
    const change = await service(b.names, ["b-side"]).change({ userId: "artist-a", storefrontId: "store-a", name: " B-Side " });
    expect(change).toEqual({ name: "b-side", address: `https://b-side.${DOMAIN}`, link: `https://b-side.${DOMAIN}`, live: true });
    expect(a.subdomain).toBe("b-side");
    expect(b.listed).toEqual({ [`b-side.${DOMAIN}`]: "store-a" });
    expect(b.routed).toEqual({ [`b-side.${DOMAIN}`]: "store-a" });
  });

  it("while the address is not connected the link stays the store's page", async () => {
    const b = book([shop()]);
    const change = await service(b.names).change({ userId: "artist-a", storefrontId: "store-a", name: "b-side" });
    expect(change.live).toBe(false);
    expect(change.link).toBe("https://app.example/storefront/artist-store");
    expect(change.address).toBe(`https://b-side.${DOMAIN}`);
  });

  it("a store that has been switched off its name, or never had one, gets one", async () => {
    const a = shop({ subdomain: null, isSubdomainActive: false });
    await service(book([a]).names).change({ userId: "artist-a", storefrontId: "store-a", name: "b-side" });
    expect(a).toMatchObject({ subdomain: "b-side", isSubdomainActive: true });
  });

  it("nobody can name a store that is not theirs", async () => {
    const a = shop();
    const b = book([a]);
    const error = await refusal(service(b.names).change({ userId: "someone-else", storefrontId: "store-a", name: "b-side" }));
    expect(error).toBeInstanceOf(StoreNameError);
    expect([error.status, error.code]).toEqual([403, "NOT_YOUR_STORE"]);
    expect((await refusal(service(b.names).change({ userId: "artist-a", storefrontId: "no-such-store", name: "b-side" }))).status).toBe(404);
    expect((await refusal(service(b.names).change({ userId: "artist-a", storefrontId: "", name: "b-side" }))).status).toBe(400);
    expect((await refusal(service(b.names).change({ userId: "", storefrontId: "store-a", name: "b-side" }))).status).toBe(403);
    expect(a.subdomain).toBe("artist-store");
    expect(b.renames).toEqual([]);
  });

  it.each([
    ["another store's name", {}],
    ["a name another store reserved", { listed: { [`other.${DOMAIN}`]: "store-b" } }],
    ["an address the router already sends to another store", { routed: { [`other.${DOMAIN}`]: "store-b" } }],
    ["an address another account claimed", { claimed: { [`other.${DOMAIN}`]: "artist-b" } }],
  ])("%s cannot be taken", async (what, tables) => {
    const a = shop();
    const others = what === "another store's name"
      ? [shop({ id: "store-b", userId: "artist-b", slug: "other", subdomain: "other" })]
      : [shop({ id: "store-b", userId: "artist-b", slug: "second", subdomain: "second" })];
    const b = book([a, ...others], tables);
    const error = await refusal(service(b.names).change({ userId: "artist-a", storefrontId: "store-a", name: "other" }));
    expect([error.status, error.code]).toEqual([409, "NAME_TAKEN"]);
    expect(a.subdomain).toBe("artist-store");
    expect(b.renames).toEqual([]);
  });

  it("a switched-off name of another store is still that store's", async () => {
    const b = book([shop(), shop({ id: "store-b", userId: "artist-b", slug: "other", subdomain: "other", isSubdomainActive: false })]);
    expect((await refusal(service(b.names).change({ userId: "artist-a", storefrontId: "store-a", name: "other" }))).status).toBe(409);
  });

  it("two artists asking at the same moment: one gets it, the other is told it is taken", async () => {
    const a = shop();
    const b = book([a]);
    b.names.rename = async () => { throw Object.assign(new Error("duplicate key value"), { code: "23505" }); };
    const error = await refusal(service(b.names).change({ userId: "artist-a", storefrontId: "store-a", name: "b-side" }));
    expect([error.status, error.code]).toEqual([409, "NAME_TAKEN"]);
  });

  it("any other failure is not dressed up as a taken name", async () => {
    const b = book([shop()]);
    b.names.rename = async () => { throw new Error("connection lost"); };
    await expect(service(b.names).change({ userId: "artist-a", storefrontId: "store-a", name: "b-side" })).rejects.toThrow("connection lost");
  });

  it("a name the account claimed itself, and the store's own name again, are fine", async () => {
    const a = shop();
    const b = book([a], { claimed: { [`b-side.${DOMAIN}`]: "artist-a" }, listed: { [`artist-store.${DOMAIN}`]: "store-a" } });
    await service(b.names).change({ userId: "artist-a", storefrontId: "store-a", name: "b-side" });
    await service(b.names).change({ userId: "artist-a", storefrontId: "store-a", name: "b-side" });
    expect(a.subdomain).toBe("b-side");
    expect(b.listed).toEqual({ [`b-side.${DOMAIN}`]: "store-a" });
  });

  it("reserved and malformed names are refused before anything is looked up", async () => {
    const b = book([shop()]);
    b.names.store = async () => { throw new Error("looked up"); };
    for (const name of ["www", "admin", WHOLE_DOMAIN_LABEL, "ab", "-x-", "a.b"]) {
      const error = await refusal(service(b.names).change({ userId: "artist-a", storefrontId: "store-a", name }));
      expect([error.status, error.code], name).toEqual([400, "NAME_NOT_ALLOWED"]);
    }
  });

  it("with store addresses switched off, a name is not changed", async () => {
    const a = shop();
    const error = await refusal(service(book([a]).names, [], null).change({ userId: "artist-a", storefrontId: "store-a", name: "b-side" }));
    expect([error.status, error.code]).toEqual([503, "PLATFORM_DOMAIN_OFF"]);
    expect(a.subdomain).toBe("artist-store");
  });
});

describe("asking whether a name is free", () => {
  const stores = () => [shop(), shop({ id: "store-b", userId: "artist-b", slug: "other", subdomain: "other" })];

  it("says yes, no, and why", async () => {
    const names = service(book(stores(), { listed: { [`kept.${DOMAIN}`]: "store-b" } }).names);
    expect(await names.available("b-side")).toEqual({ available: true, name: "b-side", address: `b-side.${DOMAIN}` });
    expect(await names.available("other")).toMatchObject({ available: false, error: "That name is already taken." });
    expect(await names.available("kept")).toMatchObject({ available: false });
    expect(await names.available("www")).toMatchObject({ available: false, address: null });
    // a store's own name is free for that store, and only for it
    expect((await names.available("artist-store", "store-a")).available).toBe(true);
    expect((await names.available("artist-store", "store-b")).available).toBe(false);
    expect((await names.available("artist-store")).available).toBe(false);
  });

  it("a new store still gets a free name while store addresses are off", async () => {
    const names = service(book(stores()).names, [], null);
    expect(await names.free("brand-new")).toBe(true);
    expect(await names.free("other")).toBe(false);
    expect(await names.free("www")).toBe(false);
    expect((await names.available("brand-new")).available).toBe(false);
  });
});

describe("a refusal is answered in the artist's words", () => {
  it("with its status and code, and only for name refusals", () => {
    const sent: unknown[] = [];
    const res = { status: (code: number) => ({ json: (body: unknown) => sent.push([code, body]) }) };
    expect(refusedStoreName(new StoreNameError(409, "NAME_TAKEN", "That name is already taken."), res)).toBe(true);
    expect(sent).toEqual([[409, { ok: false, error: "That name is already taken.", code: "NAME_TAKEN" }]]);
    expect(refusedStoreName(new Error("boom"), res)).toBe(false);
    expect(sent).toHaveLength(1);
  });
});

describe("registering a real domain", () => {
  it("is offered only when a registry would really register it", () => {
    expect(domainRegistration({})).toBe(false);
    expect(domainRegistration({ REGISTRAR_PROVIDER: "maxbooster" })).toBe(false);
    expect(domainRegistration({ REGISTRAR_PROVIDER: "epp" })).toBe(false);
    expect(domainRegistration({ REGISTRAR_PROVIDER: "epp", EPP_HOST: "registry.example", EPP_USERNAME: "u" })).toBe(false);
    expect(domainRegistration({ REGISTRAR_PROVIDER: " EPP ", EPP_HOST: "registry.example", EPP_USERNAME: "u", EPP_PASSWORD: "p" })).toBe(true);
  });

  it("the guard refuses the step, in plain words, and lets reads through", () => {
    const sent: unknown[] = [];
    const res = { status: (code: number) => ({ json: (body: unknown) => sent.push([code, body]) }) };
    let passed = 0;
    requireDomainRegistration({ method: "POST" }, res, () => { passed++; });
    requireDomainRegistration({ method: "GET" }, res, () => { passed++; });
    expect(passed).toBe(domainRegistration() ? 2 : 1);
    if (!domainRegistration()) expect(sent[0]).toMatchObject([503, { ok: false, code: "REGISTRATION_OFF" }]);
  });
});

describe("every way to name a store goes through the one rule", () => {
  const claim = () => {
    const routes = read("server/routes/domainRegistrar.ts");
    return routes.slice(routes.indexOf('router.post("/claim"'), routes.indexOf("// ── List user's domains"));
  };

  it("the DNS tab's claim: a name on the store domain is a store name, and needs only the store domain", () => {
    const route = claim();
    expect(route).toContain('router.post("/claim", async (req, res) => {');
    const storeName = route.slice(0, route.indexOf("if (!platformAddress())"));
    expect(storeName).toContain("storeNames.change({ userId, storefrontId, name })");
    expect(storeName).toContain("refusedStoreName(nameError, res)");
    // it no longer writes the name where the router never looks, nor on a store it did not check
    expect(route).not.toMatch(/customDomain|isCustomDomainActive|\.update\(storefronts\)/);
  });

  it("the DNS tab's claim: any other domain needs the address and a real registration", () => {
    const route = claim();
    const after = route.slice(route.indexOf("if (!platformAddress())"));
    expect(after.indexOf('code: "PLATFORM_ADDRESS_OFF"')).toBeGreaterThan(-1);
    expect(after.indexOf('code: "DNS_SYSTEM_NOT_ANSWERING"')).toBeGreaterThan(after.indexOf('code: "PLATFORM_ADDRESS_OFF"'));
    expect(after.indexOf('code: "REGISTRATION_OFF"')).toBeGreaterThan(after.indexOf('code: "DNS_SYSTEM_NOT_ANSWERING"'));
    expect(after.indexOf("registrar.registerDomain(")).toBeGreaterThan(after.indexOf('code: "REGISTRATION_OFF"'));
  });

  it("the search offers no domain that could not be registered", () => {
    const routes = read("server/routes/domainRegistrar.ts");
    const search = routes.slice(routes.indexOf('router.get("/search"'), routes.indexOf("router.use(requireAuth);"));
    expect(search.indexOf("results: [], registration: false")).toBeGreaterThan(-1);
    expect(search.indexOf("results: [], registration: false")).toBeLessThan(search.indexOf("checkDomainAvailability(raw"));
    // "Can be registered" also needs Max Booster's own DNS system to be answering, as measured.
    expect(routes).toContain("registration: system.live && domainRegistration(),");
    expect(search).toContain("if (!dnsSystem.state().live || !domainRegistration()) {");
  });

  it("the store editor's check and reservation", () => {
    const controller = read("server/modules/domains/domain.controller.ts");
    expect(controller).toContain("storeNames.available(desiredLabel, storefrontId)");
    expect(controller).toContain("storeNames.change({");
    expect(controller).not.toContain("RESERVED_SUBDOMAIN_LABELS");
    const routes = read("server/routes/storefrontDomains.ts");
    expect(routes).toContain('router.post("/managed/check", requirePlatformDomain, checkManaged);');
    expect(routes).toContain('router.post("/managed/reserve", requirePlatformDomain, reserveManaged);');
  });

  it("a whole new domain for a store is registered for real, or not offered", () => {
    const routes = read("server/routes/storefrontDomains.ts");
    expect(routes).toContain('router.post("/platform/check", requirePlatformMachine, requireDomainRegistration,');
    expect(routes).toContain('router.post("/platform/claim", requirePlatformMachine, requireDomainRegistration,');
    const route = routes.slice(routes.indexOf('router.post("/platform/claim"'));
    expect(route.indexOf("getRegistrarProvider().registerDomain(")).toBeGreaterThan(-1);
    expect(route.indexOf("getRegistrarProvider().registerDomain(")).toBeLessThan(route.indexOf("await db.transaction("));
  });

  it("creating a store and updating one", () => {
    const stores = read("server/services/storefrontService.ts");
    expect(stores).toContain("return storeNameProblem(subdomain) === null && storeNameOf(subdomain) === subdomain;");
    expect(stores).toContain("if (await storeNames.free(candidate)) return candidate;");
    expect(stores).toContain("await storeNames.change({ userId, storefrontId, name });");
    expect(stores).not.toContain("sanitizedUpdates.subdomain");
  });

  it("a deleted store lets go of its name, and what a deleted store left behind blocks nobody", () => {
    const stores = read("server/services/storefrontService.ts");
    const remove = stores.slice(stores.indexOf("  async deleteStorefront("), stores.indexOf("  async getTemplates("));
    expect(remove.indexOf("await releaseStoreAddresses(tx, storefrontId);")).toBeGreaterThan(-1);
    expect(remove.indexOf("await releaseStoreAddresses(tx, storefrontId);")).toBeLessThan(remove.indexOf("tx.delete(storefronts)"));
    const names = read("server/services/storeName.ts");
    expect(names).toContain("not exists (select 1 from ${storefronts} where ${storefronts.id} = ${storefrontId})");
    expect(names).toContain("const living = await db.select({ id: storefronts.id }).from(storefronts).where(inArray(storefronts.id, ids));");
    expect(names).toContain("and(eq(storefrontHosts.host, address), storeIsGone(storefrontHosts.storefrontId))");
    expect(names).toContain("and(eq(storefrontDomains.domain, address), storeIsGone(storefrontDomains.storefrontId))");
  });

  it("a plain store update never sets a name or switches an own domain on", () => {
    const routes = read("server/routes/storefront.ts");
    expect(routes).toContain('for (const field of ["subdomain", "customDomain", "isCustomDomainActive", "userId"] as const) {');
    const ownDomain = routes.slice(routes.indexOf('router.put("/:storefrontId/custom-domain"'));
    expect(ownDomain).toContain('existingDomain[0]?.status === "active"');
    expect(ownDomain).not.toContain("isCustomDomainActive: isCustomDomainActive ?? false");
  });
});

describe("the DNS tab", () => {
  const tab = read("client/src/components/marketplace/StorefrontDnsZoneManager.tsx");
  const entry = tab.slice(tab.indexOf("export function StorefrontDnsZoneManager"), tab.indexOf("function StoreAddressCard"));

  it("opens with the store domain alone and always shows the store's own address", () => {
    expect(entry).toContain("if (!storeDomain) return <CustomAddressesOff />;");
    expect(entry).not.toContain("if (!domain) return");
    expect(entry.indexOf("<StoreAddressCard")).toBeGreaterThan(-1);
    expect(entry.indexOf("<StoreAddressCard")).toBeLessThan(entry.indexOf("{domain ? ("));
  });

  it("shows own-domain tools only while one can be connected, and registration only while it is real", () => {
    expect(entry).toContain("<DomainHub {...props} registration={registration} />");
    expect(tab).toContain('useState(registration ? "search" : "mine")');
    expect(tab.match(/\{registration && \(/g)?.length).toBe(4);
    const hook = read("client/src/hooks/usePlatformDomain.tsx");
    expect(hook).toContain("domain: ownDomains ? storeDomain : null,");
    expect(hook).toContain("registration: ownDomains && data?.registration === true,");
  });

  it("names a store through the checked route, and never writes an address out", () => {
    const card = tab.slice(tab.indexOf("function StoreAddressCard"), tab.indexOf("function DomainHub("));
    expect(card).toContain('"/api/storefront-domains/managed/check"');
    expect(card).toContain('"/api/storefront-domains/managed/reserve"');
    expect(card).toContain("const live = ownAddress !== null && link === ownAddress;");
    expect(tab).not.toMatch(/https:\/\/[a-z0-9-]+\.replit\.app/);
    expect(tab).not.toContain("claimDomain.mutate(`${searchName}.${PLATFORM_DOMAIN}`)");
  });

  it("the store editor shows the same: store name always, the rest only when it can work", () => {
    const editor = read("client/src/components/marketplace/StorefrontBuilder.tsx");
    expect(editor).toContain("{storeDomain && <div");
    expect(editor).toContain("{platformDomain && registration && <div");
    expect(editor).toContain("storefront={selectedStorefront}");
    expect(editor).not.toContain("legacy routing record");
    expect(editor).not.toContain('id="subdomain-toggle"');
  });
});
