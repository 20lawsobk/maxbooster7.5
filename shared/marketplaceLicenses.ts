/**
 * Canonical beat-license catalog.
 *
 * The client and the server must price a license with the same numbers. Before
 * this module, the marketplace card, the checkout service and the discovery
 * feed each carried their own multiplier table (exclusive was 20x, 5x and 10x
 * in different places, and "unlimited" existed only on the client). That made
 * the displayed price differ from the amount Stripe charged.
 *
 * Every price is integer cents at the boundary. Multipliers apply to the base
 * beat price, which is the `priceCents` column on the listing.
 */

export const MARKETPLACE_LICENSE_TYPES = [
  "basic",
  "premium",
  "unlimited",
  "exclusive",
] as const;

export type MarketplaceLicenseType =
  (typeof MARKETPLACE_LICENSE_TYPES)[number];

export const MARKETPLACE_LICENSE_MULTIPLIERS: Readonly<
  Record<MarketplaceLicenseType, number>
> = {
  basic: 1,
  premium: 2,
  unlimited: 5,
  exclusive: 20,
};

export const MARKETPLACE_LICENSE_LABELS: Readonly<
  Record<MarketplaceLicenseType, string>
> = {
  basic: "Basic",
  premium: "Premium",
  unlimited: "Unlimited",
  exclusive: "Exclusive",
};

export interface MarketplaceLicenseOption {
  type: string;
  label: string;
  /** Price in dollars, before any active tier discount. */
  price: number;
  /** Price in dollars after an active tier discount, or null. */
  discountPrice?: number | null;
  discountType?: string | null;
  discountExpiresAt?: string | Date | null;
  isActive?: boolean;
}

export interface MarketplaceLicenseTierInput {
  id?: string;
  licenseType: string;
  label?: string | null;
  priceCents: number;
  discountType?: string | null;
  discountPercent?: number | null;
  discountPriceCents?: number | null;
  discountExpiresAt?: string | Date | null;
  isActive?: boolean;
}

export function isMarketplaceLicenseType(
  value: unknown,
): value is MarketplaceLicenseType {
  return (
    typeof value === "string" &&
    (MARKETPLACE_LICENSE_TYPES as readonly string[]).includes(value)
  );
}

export function getMarketplaceLicenseMultiplier(
  licenseType: string,
): number | null {
  return isMarketplaceLicenseType(licenseType)
    ? MARKETPLACE_LICENSE_MULTIPLIERS[licenseType]
    : null;
}

export function toCents(value: number): number {
  return Math.round(value * 100);
}

/** Default catalog for a listing that has no per-license tier rows. */
export function buildMarketplaceLicenseOptions(
  priceCents: number,
): MarketplaceLicenseOption[] {
  const base = Math.max(0, Math.round(priceCents)) / 100;
  return MARKETPLACE_LICENSE_TYPES.map((type) => ({
    type,
    label: MARKETPLACE_LICENSE_LABELS[type],
    price: Math.round(base * MARKETPLACE_LICENSE_MULTIPLIERS[type] * 100) / 100,
    isActive: true,
  }));
}

function discountIsActive(
  expiresAt: string | Date | null | undefined,
  nowMs: number,
): boolean {
  if (!expiresAt) return true;
  const expires = new Date(expiresAt).getTime();
  return Number.isFinite(expires) ? expires > nowMs : false;
}

/**
 * Unit price the buyer pays for a tier. An expired discount is ignored; a
 * missing or non-finite discount falls back to the list price.
 */
export function activeTierUnitCents(
  tier: MarketplaceLicenseTierInput,
  nowMs: number = Date.now(),
): number {
  const list = Math.max(0, Math.round(Number(tier.priceCents) || 0));
  const discounted = tier.discountPriceCents;
  if (
    discounted == null ||
    !Number.isFinite(Number(discounted)) ||
    Number(discounted) < 0 ||
    !discountIsActive(tier.discountExpiresAt, nowMs)
  ) {
    return list;
  }
  return Math.min(list, Math.round(Number(discounted)));
}

/**
 * Resolve the license options a listing exposes. Active tier rows win; the
 * default multiplier catalog is the fallback. The two callers that render and
 * charge a price both use this function, so they cannot drift.
 */
export function resolveMarketplaceLicenses(
  priceCents: number,
  tiers: readonly MarketplaceLicenseTierInput[] | null | undefined,
  nowMs: number = Date.now(),
): { licenses: MarketplaceLicenseOption[]; hasLicenseTiers: boolean } {
  const activeTiers = (tiers ?? []).filter(
    (tier) => tier?.isActive !== false && Number.isFinite(Number(tier?.priceCents)),
  );
  if (activeTiers.length === 0) {
    return {
      licenses: buildMarketplaceLicenseOptions(priceCents),
      hasLicenseTiers: false,
    };
  }
  return {
    hasLicenseTiers: true,
    licenses: activeTiers.map((tier) => {
      const listCents = Math.max(0, Math.round(Number(tier.priceCents) || 0));
      const unitCents = activeTierUnitCents(tier, nowMs);
      const discounted = unitCents < listCents;
      return {
        type: tier.licenseType,
        label: tier.label || tier.licenseType,
        price: listCents / 100,
        discountPrice: discounted ? unitCents / 100 : null,
        discountType: tier.discountType ?? null,
        discountExpiresAt: tier.discountExpiresAt ?? null,
        isActive: true,
      };
    }),
  };
}
