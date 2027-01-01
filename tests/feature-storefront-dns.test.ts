/**
 * Feature coverage: Storefront (Per-Artist), Storefront Domains,
 * DNS Manager, Domain Registrar
 */
import { createHmac } from "node:crypto";
import { describe, it, expect } from "vitest";
import { provisionFixtureEntitlement } from "./helpers-http-fixture";

const BASE = process.env.TEST_BASE_URL || "http://localhost:5000";

const testUser = {
  birthdate: "1990-01-01",
  email: `feat_sf_${Date.now()}@maxbooster-test.invalid`,
  password: process.env.PASSWORD as string,
  firstName: "Feature",
  lastName: "Storefront",
};

let authCookies = "";
let csrfToken = "";
let storefrontId = "";
let storefrontSlug = "";

async function api(method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (authCookies) headers["Cookie"] = authCookies;
  if (csrfToken && !["GET", "HEAD"].includes(method.toUpperCase()))
    headers["x-csrf-token"] = csrfToken;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
    redirect: "manual",
  });
  const setCookie = res.headers.getSetCookie?.() ?? [];
  if (setCookie.length) {
    const map = new Map<string, string>();
    for (const c of authCookies.split("; ")) {
      const i = c.indexOf("=");
      if (i > 0) map.set(c.slice(0, i), c.slice(i + 1));
    }
    for (const c of setCookie) {
      const pair = c.split(";")[0];
      const i = pair.indexOf("=");
      if (i > 0) {
        const k = pair.slice(0, i);
        const v = pair.slice(i + 1);
        map.set(k, v);
        if (k === "csrf-token") csrfToken = v;
      }
    }
    authCookies = Array.from(map.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
  let json: unknown;
  try {
    json = JSON.parse(await res.text());
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

describe("Feature: Storefront, Storefront Domains, DNS Manager, Domain Registrar", () => {
  it("setup: register and login test user", async () => {
    const registered = await api("POST", "/api/auth/register", testUser);
    expect(registered.status).toBe(200);
    await provisionFixtureEntitlement(testUser.email);
    const r = await api("POST", "/api/auth/login", {
      email: testUser.email,
      password: testUser.password,
    });
    expect(r.status).toBe(200);
    expect(authCookies).toContain("sessionId=");
    const session = await api("GET", "/api/auth/me");
    expect(session.status).toBe(200);
    expect(session.json).toMatchObject({ email: testUser.email });
    // Ensure CSRF token is fetched so subsequent POST/PUT/DELETE calls include it
    await api("GET", "/api/csrf-token");
  });

  // ── STOREFRONT ─────────────────────────────────────────────────────────────
  describe("Per-Artist Storefront", () => {
    it("GET /api/storefront/templates returns available templates (public)", async () => {
      const r = await fetch(`${BASE}/api/storefront/templates`, {
        signal: AbortSignal.timeout(10000),
      });
      expect(r.status).toBe(200);
      const body = (await r.json()) as unknown;
      expect(body).toBeTruthy();
    });

    it("GET /api/storefront/my returns current user storefront", async () => {
      const r = await api("GET", "/api/storefront/my");
      expect([200, 404]).toContain(r.status);
    });

    it("GET /api/storefront/suggest-url returns URL suggestions", async () => {
      const r = await api("GET", "/api/storefront/suggest-url");
      expect(r.status).toBe(200);
    });

    it("GET /api/storefront/generate-slug generates a URL slug", async () => {
      // Requires ?name= query param and authentication
      const r = await api(
        "GET",
        "/api/storefront/generate-slug?name=TestArtistName",
      );
      expect(r.status).toBe(200);
      const body = r.json as Record<string, unknown>;
      expect(body.slug ?? body).toBeTruthy();
    });

    it("GET /api/storefront/check-domain checks domain availability (public)", async () => {
      const r = await fetch(
        `${BASE}/api/storefront/check-domain?domain=testdomain-unique-xyz.com`,
        { signal: AbortSignal.timeout(10000) },
      );
      expect(r.status).toBe(200);
    });

    it("POST /api/storefront/create creates a storefront", async () => {
      const slug = `testartist-${Date.now()}`;
      const r = await api("POST", "/api/storefront/create", {
        name: "Test Artist Store",
        slug,
        templateId: "default",
        theme: "dark",
        description: "Official merch and music store",
        genre: "hip-hop",
      });
      expect([200, 201, 409]).toContain(r.status);
      if ([200, 201].includes(r.status)) {
        const body = r.json as Record<string, unknown>;
        storefrontId = (body.id ?? body.storefront?.id) as string;
        storefrontSlug = (body.slug ?? body.storefront?.slug ?? slug) as string;
      }
    });

    it("GET /api/storefront/:slug retrieves storefront by slug (public)", async () => {
      expect(storefrontSlug, "A prior create/upload step must have succeeded").toBeTruthy();
      const r = await fetch(`${BASE}/api/storefront/${storefrontSlug}`, {
        signal: AbortSignal.timeout(10000),
      });
      expect([200, 404]).toContain(r.status);
    });

    it("GET /api/storefront/public/:slug retrieves public storefront", async () => {
      expect(storefrontSlug, "A prior create/upload step must have succeeded").toBeTruthy();
      const r = await fetch(`${BASE}/api/storefront/public/${storefrontSlug}`, {
        signal: AbortSignal.timeout(10000),
      });
      expect([200, 404]).toContain(r.status);
    });

    it("PUT /api/storefront/:id/customize customizes the storefront", async () => {
      expect(storefrontId, "A prior create/upload step must have succeeded").toBeTruthy();
      const r = await api("PUT", `/api/storefront/${storefrontId}/customize`, {
        theme: "light",
        primaryColor: "#FF6B35",
        fontFamily: "Inter",
        bannerText: "Welcome to my official store!",
      });
      expect([200, 204]).toContain(r.status);
    });

    it("PATCH /api/storefront/:id/publish publishes the storefront", async () => {
      expect(storefrontId, "A prior create/upload step must have succeeded").toBeTruthy();
      const r = await api("PATCH", `/api/storefront/${storefrontId}/publish`, {
        isPublished: true,
      });
      expect([200, 204]).toContain(r.status);
      const published = await fetch(`${BASE}/api/storefront/public/${storefrontSlug}`, { signal: AbortSignal.timeout(10000) });
      expect(published.status).toBe(200);
      expect(await published.json()).toMatchObject({ id: storefrontId, isPublic: true });
    });

    it("GET /api/storefront/:storefrontId/listings returns storefront listings", async () => {
      expect(storefrontId, "A prior create/upload step must have succeeded").toBeTruthy();
      const r = await fetch(`${BASE}/api/storefront/${storefrontId}/listings`, {
        signal: AbortSignal.timeout(10000),
      });
      expect([200, 404]).toContain(r.status);
    });

    it("GET /api/storefront/check-subdomain/:sub checks subdomain availability", async () => {
      // Requires authentication — use api() helper
      const r = await api(
        "GET",
        `/api/storefront/check-subdomain/myuniquebrand${Date.now()}`,
      );
      expect(r.status).toBe(200);
    });

    it("POST /api/storefront/generate-subdomain generates a subdomain", async () => {
      // Requires `name` field (not `artistName`)
      const r = await api("POST", "/api/storefront/generate-subdomain", {
        name: "Test Artist",
      });
      expect(r.status).toBe(200);
    });

    // ── The store's own name (name.<store domain>), against the real database ──
    describe("a store's name", () => {
      const stamp = Date.now().toString(36);
      const first = `one-${stamp}`;
      const second = `two-${stamp}`;
      let storeDomain: string | null = null;
      const mine = async () => {
        const list = (await api("GET", "/api/storefront/my")).json as Array<Record<string, unknown>>;
        return list.find((store) => store.id === storefrontId) ?? {};
      };

      it("a store's name arrives through the front door's signed note, and through nothing unsigned", async () => {
        // The DNS system's own front door passes requests on at the app's own address and
        // says which name the visitor used in a note signed with the shared secret.
        const seenAs = async (headers: Record<string, string>) => {
          const reply = await fetch(`${BASE}/api/health/store-address`, { headers });
          expect(reply.status).toBe(200);
          return ((await reply.json()) as { host: string }).host;
        };
        const own = await seenAs({});
        const host = "address-check.stores.example.test";
        const at = Math.floor(Date.now() / 1000);
        expect(await seenAs({ "x-store-host": host })).toBe(own);
        expect(await seenAs({ "x-store-host": host, "x-store-proof": `${at}.${"0".repeat(64)}` })).toBe(own);
        // The sealed run knows the fixture secret, so it can sign the way the front door does.
        if (process.env.MAXBOOSTER_ISOLATED_FIXTURE_TOKEN) {
          const sign = (secret: string) => `${at}.${createHmac("sha256", secret).update(`${at}\n${host}\n`).digest("hex")}`;
          expect(await seenAs({ "x-store-host": host, "x-store-proof": sign("sealed-run-front-door-secret-0123456789") })).toBe(host);
          expect(await seenAs({ "x-store-host": host, "x-store-proof": sign("some-other-secret-0123456789abcdef") })).toBe(own);
        }
      });

      it("the settings say which domain store addresses are on", async () => {
        const r = await api("GET", "/api/domain-registrar/config");
        expect(r.status).toBe(200);
        const config = r.json as Record<string, unknown>;
        storeDomain = (config.platformDomain as string | null) ?? null;
        // STOREFRONT_SUBDOMAIN is written "*.domain"; what the app uses is the plain domain.
        expect(String(storeDomain ?? "")).not.toMatch(/[*/:\s]/);
        // In the sealed run that setting names the store domain and BASE_DOMAIN names another: the first one wins.
        if (process.env.MAXBOOSTER_ISOLATED_FIXTURE_TOKEN) expect(storeDomain).toBe("stores.example.test");
        expect(typeof config.registration).toBe("boolean");
        // a new domain is never offered unless the address for own domains is set too
        if (config.machineConnected !== true) expect(config.registration).toBe(false);
        // "Connected" is measured, not read from a setting: which parts of the DNS system answer.
        const system = config.dnsSystem as Record<string, unknown>;
        for (const part of ["addressSet", "nameserver", "names", "handedOver", "front", "inApp", "webEntrance"]) {
          expect(typeof system?.[part], part).toBe("boolean");
        }
        expect(JSON.stringify(system)).not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/);
        if (config.machineConnected === true) {
          expect([system.nameserver, system.names, system.front]).toEqual([true, true, true]);
        }
        // The sealed run saves an address where nothing can answer: the setting alone switches nothing on.
        if (process.env.MAXBOOSTER_ISOLATED_FIXTURE_TOKEN) {
          expect(system.addressSet).toBe(true);
          expect(config.machineConnected).toBe(false);
          expect(config.available).toBe(false);
        }
      });

      it("a new store was given a name of its own", async () => {
        expect(storefrontId, "A prior create step must have succeeded").toBeTruthy();
        const store = await mine();
        expect(store.isSubdomainActive).toBe(true);
        expect(String(store.subdomain)).toMatch(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
      });

      it("with store addresses off every step is refused plainly; otherwise a free name is reported free", async () => {
        const r = await api("POST", "/api/storefront-domains/managed/check", { desiredLabel: first, storefrontId });
        if (!storeDomain) {
          expect(r.status).toBe(503);
          return;
        }
        expect(r.status).toBe(200);
        expect(r.json).toMatchObject({ ok: true, available: true, domain: `${first}.${storeDomain}` });
      });

      it("reserved and malformed names are refused", async () => {
        if (!storeDomain) return;
        for (const desiredLabel of ["admin", "www", "address-check", "ab", "-lead", "two--hyphens", "dot.ted"]) {
          const r = await api("POST", "/api/storefront-domains/managed/reserve", { storefrontId, desiredLabel });
          expect(r.status, desiredLabel).toBe(400);
        }
      });

      it("a store that does not exist cannot be named", async () => {
        if (!storeDomain) return;
        const r = await api("POST", "/api/storefront-domains/managed/reserve", {
          storefrontId: "00000000-0000-4000-8000-000000000000", desiredLabel: first,
        });
        expect(r.status).toBe(404);
      });

      it("the store takes the name, and its link follows the rule", async () => {
        if (!storeDomain) return;
        const r = await api("POST", "/api/storefront-domains/managed/reserve", { storefrontId, desiredLabel: first });
        expect(r.status).toBe(201);
        const body = r.json as Record<string, unknown>;
        expect(body).toMatchObject({ ok: true, label: first, domain: `${first}.${storeDomain}` });
        // The link handed out is the own address only when it is live, else the store's page.
        expect(body.publicUrl).toBe(body.live ? `https://${first}.${storeDomain}` : (await mine()).publicUrl);
        expect(await mine()).toMatchObject({ subdomain: first, isSubdomainActive: true });
      });

      it("saving the same name again is fine, and the name is now taken for everyone else", async () => {
        if (!storeDomain) return;
        const again = await api("POST", "/api/storefront-domains/managed/reserve", { storefrontId, desiredLabel: first });
        expect(again.status).toBe(201);
        const forMe = await api("POST", "/api/storefront-domains/managed/check", { desiredLabel: first, storefrontId });
        expect(forMe.json).toMatchObject({ available: true });
        const forOthers = await api("POST", "/api/storefront-domains/managed/check", { desiredLabel: first });
        expect(forOthers.json).toMatchObject({ available: false });
      });

      it("the DNS tab's claim gives the store a new name and lets the earlier one go", async () => {
        if (!storeDomain) return;
        const r = await api("POST", "/api/domain-registrar/claim", { domain: `${second}.${storeDomain}`, storefrontId });
        expect(r.status).toBe(201);
        expect(r.json).toMatchObject({ ok: true, storeName: true, domain: `${second}.${storeDomain}` });
        expect(await mine()).toMatchObject({ subdomain: second, isSubdomainActive: true });
        const earlier = await api("POST", "/api/storefront-domains/managed/check", { desiredLabel: first });
        expect(earlier.json).toMatchObject({ available: true });
        // without a store, or with one that is not there, nothing is claimed
        expect((await api("POST", "/api/domain-registrar/claim", { domain: `${first}.${storeDomain}` })).status).toBe(400);
        expect((await api("POST", "/api/domain-registrar/claim", {
          domain: `${first}.${storeDomain}`, storefrontId: "00000000-0000-4000-8000-000000000000",
        })).status).toBe(404);
      });

      it("a domain that would not really be registered is not registered", async () => {
        if (!storeDomain) return;
        const config = (await api("GET", "/api/domain-registrar/config")).json as Record<string, unknown>;
        if (config.registration === true) return;
        const r = await api("POST", "/api/domain-registrar/claim", { domain: `never-registered-${stamp}.com`, storefrontId });
        expect(r.status).toBe(503);
        expect(["REGISTRATION_OFF", "PLATFORM_ADDRESS_OFF", "DNS_SYSTEM_NOT_ANSWERING"]).toContain((r.json as Record<string, unknown>).code);
        const found = await api("GET", `/api/domain-registrar/search?name=never-registered-${stamp}`);
        expect(found.json).toMatchObject({ ok: true, results: [], registration: false });
        const mineNow = (await api("GET", "/api/domain-registrar/my-domains")).json as { domains?: unknown[] };
        expect(mineNow.domains ?? []).toEqual([]);
      });

      it("a plain store update cannot set a name or switch an own domain on", async () => {
        if (!storeDomain) return;
        const r = await api("PUT", `/api/storefront/${storefrontId}/customize`, {
          subdomain: "www", customDomain: "unverified.example", isCustomDomainActive: true,
        });
        expect([200, 400]).toContain(r.status);
        const store = await mine();
        expect(store.subdomain).toBe(second);
        expect(store.isCustomDomainActive).not.toBe(true);
        expect(store.customDomain ?? null).toBeNull();
      });
    });

    it("DELETE /api/storefront/:id removes the storefront", async () => {
      expect(storefrontId, "A prior create/upload step must have succeeded").toBeTruthy();
      const r = await api("DELETE", `/api/storefront/${storefrontId}`);
      expect([200, 204]).toContain(r.status);
    });

    it("GET /api/storefront/my without auth → 401", async () => {
      const r = await fetch(`${BASE}/api/storefront/my`, {
        signal: AbortSignal.timeout(8000),
      });
      expect([401, 403]).toContain(r.status);
    });
  });

  // ── STOREFRONT DOMAINS ─────────────────────────────────────────────────────
  describe("Storefront Domains", () => {
    it("GET /api/storefront-domains/search searches available domains (public)", async () => {
      // Route uses ?name= (domain label without TLD), not ?q=
      const r = await fetch(
        `${BASE}/api/storefront-domains/search?name=testband`,
        { signal: AbortSignal.timeout(12000) },
      );
      expect([200, 400, 503]).toContain(r.status);
    });

    it("POST /api/storefront-domains/managed/check checks managed domain availability (public)", async () => {
      // CSRF middleware blocks unauthenticated POSTs with 403; use api() to include the token
      const r = await api("POST", "/api/storefront-domains/managed/check", {
        label: `testcheck${Date.now()}`,
      });
      expect([200, 400, 403]).toContain(r.status);
    });

    it("POST /api/storefront-domains/platform/check checks platform domain (public)", async () => {
      // CSRF middleware blocks unauthenticated POSTs with 403; use api() to include the token
      const r = await api("POST", "/api/storefront-domains/platform/check", {
        domain: "testartist.maxbooster.io",
      });
      // 503: no registry is connected, so a new domain is not offered at all.
      expect([200, 400, 403, 404, 503]).toContain(r.status);
    });

    it("GET /api/storefront-domains/dns/status returns DNS infrastructure status", async () => {
      const r = await api("GET", "/api/storefront-domains/dns/status");
      expect([200, 503]).toContain(r.status);
    });

    it("GET /api/storefront-domains/propagation returns propagation info", async () => {
      // Requires ?domain= query param; without it the endpoint returns 400
      const r = await fetch(
        `${BASE}/api/storefront-domains/propagation?domain=testartist.max-booster.com`,
        { signal: AbortSignal.timeout(10000) },
      );
      expect([200, 400, 500, 503]).toContain(r.status);
    });
  });

  // ── DNS MANAGER ───────────────────────────────────────────────────────────
  describe("DNS Manager", () => {
    let zoneId = "";

    it("GET /api/dns-manager/info returns DNS system info (public)", async () => {
      const r = await fetch(`${BASE}/api/dns-manager/info`, {
        signal: AbortSignal.timeout(10000),
      });
      expect(r.status).toBe(200);
      const body = (await r.json()) as Record<string, unknown>;
      expect(body).toBeTruthy();
    });

    it("GET /api/dns-manager/usage returns DNS usage stats", async () => {
      const r = await api("GET", "/api/dns-manager/usage");
      expect(r.status).toBe(200);
    });

    it("GET /api/dns-manager/zones returns user DNS zones", async () => {
      const r = await api("GET", "/api/dns-manager/zones");
      expect(r.status).toBe(200);
    });

    it("POST /api/dns-manager/zones creates a DNS zone", async () => {
      const domain = `testzone-${Date.now()}.example.invalid`;
      const r = await api("POST", "/api/dns-manager/zones", {
        domain,
        provider: "internal",
      });
      expect(r.status).toBe(200);
      if ([200, 201].includes(r.status)) {
        const body = r.json as Record<string, unknown>;
        zoneId = (body.id ?? body.zone?.id) as string;
      }
    });

    it("GET /api/dns-manager/zones/:zoneId/records lists zone records", async () => {
      expect(zoneId, "A prior create/upload step must have succeeded").toBeTruthy();
      const r = await api("GET", `/api/dns-manager/zones/${zoneId}/records`);
      expect([200, 404]).toContain(r.status);
    });

    it("POST /api/dns-manager/zones/:zoneId/records adds a DNS record", async () => {
      expect(zoneId, "A prior create/upload step must have succeeded").toBeTruthy();
      const r = await api("POST", `/api/dns-manager/zones/${zoneId}/records`, {
        type: "A",
        name: "@",
        value: "93.184.216.34",
        ttl: 300,
      });
      expect([200, 201, 400, 404]).toContain(r.status);
    });

    it("DELETE /api/dns-manager/zones/:zoneId removes zone", async () => {
      expect(zoneId, "A prior create/upload step must have succeeded").toBeTruthy();
      const r = await api("DELETE", `/api/dns-manager/zones/${zoneId}`);
      expect([200, 204, 404]).toContain(r.status);
    });

    it("GET /api/dns-manager/zones without auth → 401", async () => {
      const r = await fetch(`${BASE}/api/dns-manager/zones`, {
        signal: AbortSignal.timeout(8000),
      });
      expect([401, 403]).toContain(r.status);
    });
  });

  // ── DOMAIN REGISTRAR ──────────────────────────────────────────────────────
  describe("Domain Registrar", () => {
    it("GET /api/domain-registrar/config returns registrar configuration (public)", async () => {
      const r = await fetch(`${BASE}/api/domain-registrar/config`, {
        signal: AbortSignal.timeout(10000),
      });
      expect(r.status).toBe(200);
      const body = (await r.json()) as Record<string, unknown>;
      expect(body).toBeTruthy();
    });

    it("GET /api/domain-registrar/search searches domain availability (public)", async () => {
      // Route uses ?name= (the bare domain label, no TLD), not ?domain=
      const r = await fetch(
        `${BASE}/api/domain-registrar/search?name=testunique${Date.now()}`,
        { signal: AbortSignal.timeout(12000) },
      );
      expect([200, 503]).toContain(r.status);
    });

    it("GET /api/domain-registrar/whois/:domain returns WHOIS data (public)", async () => {
      const r = await fetch(`${BASE}/api/domain-registrar/whois/example.com`, {
        signal: AbortSignal.timeout(12000),
      });
      expect([200, 404, 503]).toContain(r.status);
    });

    it("GET /api/domain-registrar/my-domains returns user registered domains", async () => {
      const r = await api("GET", "/api/domain-registrar/my-domains");
      expect(r.status).toBe(200);
    });

    it("GET /api/domain-registrar/contacts returns user contact profiles", async () => {
      const r = await api("GET", "/api/domain-registrar/contacts");
      expect([200, 401, 404]).toContain(r.status);
    });

    it("GET /api/domain-registrar/my-domains without auth → 401", async () => {
      const r = await fetch(`${BASE}/api/domain-registrar/my-domains`, {
        signal: AbortSignal.timeout(8000),
      });
      expect([401, 403]).toContain(r.status);
    });

    it("GET /api/domain-registrar/contacts without auth → 401", async () => {
      const r = await fetch(`${BASE}/api/domain-registrar/contacts`, {
        signal: AbortSignal.timeout(8000),
      });
      expect([401, 403]).toContain(r.status);
    });
  });
});
