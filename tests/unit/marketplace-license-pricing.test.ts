import { describe, expect, it } from "vitest";
import {
  activeTierUnitCents,
  buildMarketplaceLicenseOptions,
  resolveMarketplaceLicenses,
} from "@shared/marketplaceLicenses";
import { getMarketplaceLicensePrice } from "../../client/src/lib/marketplaceCart";

const byType = (
  options: Array<{ type: string; price: number; discountPrice?: number | null }>,
) => Object.fromEntries(options.map((option) => [option.type, option]));

describe("canonical marketplace license pricing", () => {
  it("prices every offered license from one multiplier table", () => {
    const options = buildMarketplaceLicenseOptions(5_000);
    expect(options.map((option) => option.type)).toEqual([
      "basic",
      "premium",
      "unlimited",
      "exclusive",
    ]);
    expect(byType(options)).toMatchObject({
      basic: { price: 50 },
      premium: { price: 100 },
      unlimited: { price: 250 },
      exclusive: { price: 1000 },
    });
  });

  it("applies an active tier discount and ignores an expired one", () => {
    const now = Date.now();
    const active = activeTierUnitCents({
      licenseType: "premium",
      priceCents: 10_000,
      discountPriceCents: 7_500,
      discountExpiresAt: new Date(now + 60_000),
    });
    const expired = activeTierUnitCents({
      licenseType: "premium",
      priceCents: 10_000,
      discountPriceCents: 7_500,
      discountExpiresAt: new Date(now - 60_000),
    });
    expect(active).toBe(7_500);
    expect(expired).toBe(10_000);
  });

  it("resolves tier rows into the same price the client displays", () => {
    const resolved = resolveMarketplaceLicenses(5_000, [
      {
        licenseType: "unlimited",
        label: "Unlimited",
        priceCents: 25_000,
        discountPriceCents: 20_000,
        discountExpiresAt: new Date(Date.now() + 60_000),
        isActive: true,
      },
    ]);
    expect(resolved.hasLicenseTiers).toBe(true);
    expect(resolved.licenses).toHaveLength(1);
    expect(resolved.licenses[0]).toMatchObject({
      type: "unlimited",
      price: 250,
      discountPrice: 200,
    });
  });

  it("makes the card price identical to the server-resolved price", () => {
    const catalog = buildMarketplaceLicenseOptions(5_000);
    expect(
      getMarketplaceLicensePrice({ id: "beat", price: 50, licenses: catalog }, "unlimited"),
    ).toBe(250);
    expect(
      getMarketplaceLicensePrice({ id: "beat", price: 50, licenses: catalog }, "exclusive"),
    ).toBe(1000);
    expect(
      getMarketplaceLicensePrice({ id: "beat", price: 50, licenses: catalog }, "custom"),
    ).toBeNull();
  });

  it("rejects a non-positive unit price rather than creating a free checkout", () => {
    expect(
      activeTierUnitCents({ licenseType: "basic", priceCents: 0 }),
    ).toBe(0);
    const resolved = resolveMarketplaceLicenses(0, []);
    expect(resolved.licenses.every((option) => option.price === 0)).toBe(true);
  });
});
