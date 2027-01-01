import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  STORE_DOMAIN_SETTINGS, appOrigin, appUrl, isPlatformOrigin, ownReplitOrigins, platformDomain, platformZone, storeDomainIn,
  platformAddress, platformAddressOrNone, requirePlatformDomain, requirePlatformMachine, securityTxt, senderEmail, supportLink,
} from "../../server/config/appAddress.js";

const APP = "https://maxbooster.replit.app";

describe("the app's own addresses", () => {
  it("come from settings, with only the app's own address as a fallback", () => {
    expect(appOrigin({})).toBe(APP);
    expect(appOrigin({ APP_URL: "https://music.example/some/path" })).toBe("https://music.example");
    expect(appOrigin({ APP_URL: "javascript:alert(1)", DOMAIN: "not an address" })).toBe(APP);
    expect(appUrl("/dashboard", {})).toBe(`${APP}/dashboard`);
  });

  it("read where store addresses live from STOREFRONT_SUBDOMAIN, written as the shape of an address", () => {
    // "*.domain": the star is the store's name. A plain domain means the same.
    for (const value of ["*.stores.example", "stores.example", " *.Stores.Example ", "https://*.stores.example/", "*.stores.example."]) {
      expect(platformDomain({ STOREFRONT_SUBDOMAIN: value }), value).toBe("stores.example");
      expect(storeDomainIn(value), value).toBe("stores.example");
    }
    // It is read before BASE_DOMAIN, which is what is used when it is not set.
    expect(platformDomain({ STOREFRONT_SUBDOMAIN: "*.shop.example", BASE_DOMAIN: "stores.example" })).toBe("shop.example");
    expect(platformDomain({ STOREFRONT_SUBDOMAIN: "", BASE_DOMAIN: "stores.example" })).toBe("stores.example");
    expect(platformDomain({ BASE_DOMAIN: "*.stores.example" })).toBe("stores.example");
    expect(platformZone({ STOREFRONT_SUBDOMAIN: "*.shop.example" })).toBe("shop.example");
    expect(STORE_DOMAIN_SETTINGS).toEqual(["STOREFRONT_SUBDOMAIN", "BASE_DOMAIN"]);
  });

  it("a STOREFRONT_SUBDOMAIN that holds no domain is not used, and never switches addresses on by itself", () => {
    for (const value of ["artist-store", "*", "*.", "*.*.stores.example", "store-*.stores.example", "{name}.stores.example", "*.localhost",
      "*.maxbooster.replit.app", "*.x.replit.dev", "*.stores.invalid", "* .stores.example", "a..example"]) {
      expect(storeDomainIn(value), value).toBeNull();
      expect(platformDomain({ STOREFRONT_SUBDOMAIN: value }), value).toBeNull();
      expect(platformDomain({ STOREFRONT_SUBDOMAIN: value, BASE_DOMAIN: "stores.example" }), value).toBe("stores.example");
    }
  });

  it("trust store addresses named by STOREFRONT_SUBDOMAIN, and never a look-alike", () => {
    const on = { STOREFRONT_SUBDOMAIN: "*.stores.example", BASE_DOMAIN: "other.example" };
    for (const origin of ["https://stores.example", "https://artist.stores.example"]) expect(isPlatformOrigin(origin, on)).toBe(true);
    for (const origin of ["https://other.example", "https://artist.other.example", "https://evilstores.example", "https://stores.example.evil.test"]) {
      expect(isPlatformOrigin(origin, on)).toBe(false);
    }
  });

  it("switch the platform domain off when BASE_DOMAIN is not set", () => {
    for (const value of [undefined, "", "  ", "localhost", "maxbooster.replit.app", "x.replit.dev", "bad_name.example", "a..example"]) {
      expect(platformDomain({ BASE_DOMAIN: value })).toBeNull();
    }
    expect(platformZone({})).toBe("stores.invalid");
    expect(platformDomain({ BASE_DOMAIN: " https://Stores.Example/ " })).toBe("stores.example");
  });

  it("trust a platform domain only while it is set, and never a look-alike", () => {
    const on = { BASE_DOMAIN: "stores.example" };
    for (const origin of ["https://stores.example", "https://artist.stores.example"]) {
      expect(isPlatformOrigin(origin, on)).toBe(true);
      expect(isPlatformOrigin(origin, {})).toBe(false);
    }
    for (const origin of ["http://stores.example", "https://evilstores.example", "https://stores.example.evil.test", "https://stores.example:8443", "null", ""]) {
      expect(isPlatformOrigin(origin, on)).toBe(false);
    }
  });

  it("trust this app's Replit addresses, not every site hosted on Replit", () => {
    const own = ownReplitOrigins({ REPLIT_DOMAINS: "one.replit.app, two.example", REPLIT_DEV_DOMAIN: "work.replit.dev" });
    expect(own).toEqual([APP, "https://one.replit.app", "https://two.example", "https://work.replit.dev"]);
    expect(own).not.toContain("https://somebody-else.replit.app");
  });

  it("never invent a sender, and lead support to Max", () => {
    expect(senderEmail({})).toBe("");
    expect(senderEmail({ SENDGRID_FROM_EMAIL: "a@music.example" })).toBe("a@music.example");
    expect(supportLink(undefined, {})).toBe(`${APP}/help?ask=I%20need%20support`);
  });

  it("publish a security contact that has not expired", () => {
    const now = new Date("2027-03-01T00:00:00Z");
    const file = securityTxt(now, { APP_URL: "https://music.example" });
    expect(file).toContain("Contact: https://music.example/help?ask=");
    expect(new Date(/^Expires: (.+)$/m.exec(file)![1]).getTime()).toBeGreaterThan(now.getTime());
  });

  it("refuse domain setup while there is no platform domain", () => {
    vi.stubEnv("STOREFRONT_SUBDOMAIN", "");
    vi.stubEnv("BASE_DOMAIN", "");
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));
    const next = vi.fn();
    requirePlatformDomain({ method: "POST" }, { status }, next);
    expect(status).toHaveBeenCalledWith(503);
    expect(next).not.toHaveBeenCalled();
    vi.stubEnv("BASE_DOMAIN", "stores.example");
    requirePlatformDomain({ method: "POST" }, { status }, next);
    expect(next).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
  });
});

describe("the platform's DNS machine", () => {
  it("has no built-in address: it is the DNS_SERVER_IP setting or nothing", () => {
    expect(platformAddress({})).toBeNull();
    expect(platformAddress({ DNS_SERVER_IP: " 203.0.113.10 " })).toBe("203.0.113.10");
    for (const bad of ["", "0.0.0.0", "203.0.113", "203.0.113.256", "203.0.113.10.1", "machine.example", "2001:db8::1", "203.0.113.x"]) {
      expect(platformAddress({ DNS_SERVER_IP: bad }), bad).toBeNull();
    }
    // code that always needs a value gets "no address", never somebody's machine
    expect(platformAddressOrNone({})).toBe("0.0.0.0");
    expect(platformAddressOrNone({ DNS_SERVER_IP: "203.0.113.10" })).toBe("203.0.113.10");
  });

  it("refuses the steps that point a domain at the machine while its address is not set", () => {
    const attempt = () => {
      const json = vi.fn();
      const status = vi.fn(() => ({ json }));
      const next = vi.fn();
      requirePlatformMachine({ method: "POST" }, { status }, next);
      return { json, status, next };
    };
    vi.stubEnv("STOREFRONT_SUBDOMAIN", "");
    vi.stubEnv("BASE_DOMAIN", "");
    vi.stubEnv("DNS_SERVER_IP", "203.0.113.10");
    expect(attempt().json).toHaveBeenCalledWith(expect.objectContaining({ code: "PLATFORM_DOMAIN_OFF" }));

    vi.stubEnv("BASE_DOMAIN", "stores.example");
    vi.stubEnv("DNS_SERVER_IP", "");
    const off = attempt();
    expect(off.status).toHaveBeenCalledWith(503);
    expect(off.json).toHaveBeenCalledWith(expect.objectContaining({ ok: false, code: "PLATFORM_ADDRESS_OFF" }));
    expect(off.next).not.toHaveBeenCalled();

    vi.stubEnv("DNS_SERVER_IP", "203.0.113.10");
    const on = attempt();
    expect(on.next).toHaveBeenCalledTimes(1);
    expect(on.status).not.toHaveBeenCalled();

    // reading is never refused; a store name under the domain needs no machine of its own
    const json = vi.fn(), status = vi.fn(() => ({ json })), next = vi.fn();
    vi.stubEnv("DNS_SERVER_IP", "");
    requirePlatformMachine({ method: "GET" }, { status }, next);
    requirePlatformDomain({ method: "POST" }, { status }, next);
    expect(next).toHaveBeenCalledTimes(2);
    vi.unstubAllEnvs();
  });
});

describe("source code", () => {
  it("names no domain the business may not control", () => {
    // The demo account's login name and old database defaults are not links or trust rules.
    let found = "";
    try {
      found = execFileSync("git", ["grep", "--no-index", "--exclude-standard", "-nEI", "max-?booster\\.(com|ai|io)", "--", "server", "client", "scripts", "capacitor.config.json", "vite.config.ts"], { encoding: "utf8" });
    } catch (error) {
      if ((error as { status?: number }).status !== 1) throw error; // 1 = nothing found
    }
    expect(found.split("\n").filter((line) => line && !line.includes("demo@maxbooster.ai"))).toEqual([]);
  });
});
