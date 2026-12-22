import { describe, expect, it } from "vitest";
import {
  getStripeConnectSetupStatus,
  requireStripeConnectAccountLinkUrl,
} from "../../client/src/lib/stripeConnectUrl";
import { getMarketplaceInitialTab } from "../../client/src/lib/marketplaceRouteState";
import { getRoyaltiesInitialTab } from "../../client/src/lib/royaltiesRouteState";

describe("Stripe Connect onboarding URL", () => {
  it("accepts an HTTPS Stripe Connect account link", () => {
    expect(
      requireStripeConnectAccountLinkUrl(
        "https://connect.stripe.com/setup/s/acct_test/secret",
      ),
    ).toBe("https://connect.stripe.com/setup/s/acct_test/secret");
  });

  it("accepts the Express login link used to resume an existing payout account", () => {
    expect(
      requireStripeConnectAccountLinkUrl(
        "https://connect.stripe.com/express/acct_test_creator/login",
      ),
    ).toBe("https://connect.stripe.com/express/acct_test_creator/login");
  });

  it.each([
    undefined,
    null,
    "",
    "not a URL",
    "http://connect.stripe.com/setup",
    "https://example.com/setup",
    "https://connect.stripe.com.evil.example/setup",
    "https://user:pass@connect.stripe.com/setup",
  ])("rejects an invalid or untrusted link: %s", (value) => {
    expect(() => requireStripeConnectAccountLinkUrl(value)).toThrow(
      "Stripe did not return a valid Connect onboarding link.",
    );
  });

  it.each([
    ["?setup=complete", "complete"],
    ["?tab=payouts&setup=refresh", "refresh"],
    ["?setup=unknown", null],
    ["", null],
  ] as const)("reads the supported setup return state from %s", (search, status) => {
    expect(getStripeConnectSetupStatus(search)).toBe(status);
  });
});

describe("Marketplace Stripe return navigation", () => {
  it.each(["complete", "refresh"])(
    "opens Analytics after a Stripe %s return",
    (setup) => {
      expect(getMarketplaceInitialTab(`?tab=sales&setup=${setup}`)).toBe(
        "sales",
      );
    },
  );

  it("honors the Analytics tab link and otherwise starts on browse", () => {
    expect(getMarketplaceInitialTab("?tab=sales")).toBe("sales");
    expect(getMarketplaceInitialTab("")).toBe("browse");
  });
});

describe("Royalties Stripe return navigation", () => {
  it.each(["complete", "refresh"])(
    "opens Payouts after a Stripe %s return",
    (setup) => {
      expect(
        getRoyaltiesInitialTab(`?tab=payouts&setup=${setup}`),
      ).toBe("payouts");
    },
  );

  it("honors the Payouts tab link and otherwise starts on overview", () => {
    expect(getRoyaltiesInitialTab("?tab=payouts")).toBe("payouts");
    expect(getRoyaltiesInitialTab("")).toBe("overview");
  });
});
