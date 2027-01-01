import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  getStorefrontPathUrl,
  STOREFRONT_APP_ORIGIN,
} from "../../server/config/storefrontUrls.js";

// A store's page on the app: the link that always works. Whether a store is
// given this link or its own address on the store domain is decided in
// server/services/storeAddress.ts (tests/unit/store-address.test.ts).
describe("a store's page on the app", () => {
  it("is the deployed app's slug route, on no other domain", () => {
    const url = getStorefrontPathUrl("artist-name");

    expect(url).toBe(`${STOREFRONT_APP_ORIGIN}/storefront/artist-name`);
    expect(url).not.toMatch(/https:\/\/artist-name\./);
  });

  it("escapes slugs while keeping them on the existing route", () => {
    expect(getStorefrontPathUrl("artist name")).toBe(
      `${STOREFRONT_APP_ORIGIN}/storefront/artist%20name`,
    );
  });

  it("never builds a name.domain link itself: that is the store address rule's job", () => {
    const source = readFileSync("server/config/storefrontUrls.ts", "utf8");
    const code = source.split("\n").filter((line) => !/^\s*(?:\*|\/\*|\/\/)/.test(line)).join("\n");
    expect(code).not.toMatch(/BASE_DOMAIN|platformDomain|\$\{[a-z]+\}\./i);
  });
});
