import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  appOrigin, appUrl, isPlatformOrigin, ownReplitOrigins, platformDomain, platformZone,
  requirePlatformDomain, securityTxt, senderEmail, supportEmail, supportLink,
} from "../../server/config/appAddress.js";

const APP = "https://maxbooster.replit.app";

describe("the app's own addresses", () => {
  it("come from settings, with only the app's own address as a fallback", () => {
    expect(appOrigin({})).toBe(APP);
    expect(appOrigin({ APP_URL: "https://music.example/some/path" })).toBe("https://music.example");
    expect(appOrigin({ APP_URL: "javascript:alert(1)", DOMAIN: "not an address" })).toBe(APP);
    expect(appUrl("/dashboard", {})).toBe(`${APP}/dashboard`);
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

  it("never invent a sender or a support mailbox", () => {
    expect(senderEmail({})).toBe("");
    expect(senderEmail({ SENDGRID_FROM_EMAIL: "a@music.example" })).toBe("a@music.example");
    expect(supportEmail({ SUPPORT_EMAIL: "not an address" })).toBeNull();
    expect(supportLink({})).toBe(`${APP}/help`);
    expect(supportLink({ SUPPORT_EMAIL: "help@music.example" })).toBe("mailto:help@music.example");
  });

  it("publish a security contact that has not expired", () => {
    const now = new Date("2027-03-01T00:00:00Z");
    const file = securityTxt(now, { SUPPORT_EMAIL: "help@music.example" });
    expect(file).toContain("Contact: mailto:help@music.example\n");
    expect(new Date(/^Expires: (.+)$/m.exec(file)![1]).getTime()).toBeGreaterThan(now.getTime());
  });

  it("refuse domain setup while there is no platform domain", () => {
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
