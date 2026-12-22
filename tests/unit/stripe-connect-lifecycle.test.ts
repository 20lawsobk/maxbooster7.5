import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";

const {
  dbSelect,
  dbUpdate,
  limit,
  returning,
  stripeAccountsCreate,
  stripeAccountsRetrieve,
  stripeAccountLinksCreate,
  updateSet,
  updateWhere,
} = vi.hoisted(() => ({
  dbSelect: vi.fn(),
  dbUpdate: vi.fn(),
  limit: vi.fn(),
  returning: vi.fn(),
  stripeAccountsCreate: vi.fn(),
  stripeAccountsRetrieve: vi.fn(),
  stripeAccountLinksCreate: vi.fn(),
  updateSet: vi.fn(),
  updateWhere: vi.fn(),
}));

const selectChain = {
  from: vi.fn(() => selectChain),
  where: vi.fn(() => selectChain),
  limit,
};
const updateChain = {
  set: updateSet,
  where: updateWhere,
};
updateSet.mockReturnValue(updateChain);
updateWhere.mockReturnValue({ returning });
dbSelect.mockReturnValue(selectChain);
dbUpdate.mockReturnValue(updateChain);

vi.mock("../../server/db", () => ({
  db: { select: dbSelect, update: dbUpdate },
  pool: { query: vi.fn() },
}));
vi.mock("../../server/lib/stripeClient", () => ({
  getStripeSecretKey: () => "sk_test_isolated",
  createStripeClient: () => ({
    accounts: {
      create: stripeAccountsCreate,
      retrieve: stripeAccountsRetrieve,
    },
    accountLinks: { create: stripeAccountLinksCreate },
  }),
}));
vi.mock("../../server/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/safety/auditLogger", () => ({
  auditConfirmed: vi.fn(),
}));
vi.mock("../../server/services/commerce/runtime", () => ({
  commerceRepository: { balance: vi.fn(), get: vi.fn(), history: vi.fn() },
  commerceEngine: vi.fn(),
}));
vi.mock("../../server/services/commerce/payouts", () => ({
  requestCommercePayout: vi.fn(),
  payOrderBeneficiaries: vi.fn(),
}));
vi.mock("../../server/services/commerce/readModels", () => ({
  legacyReconciliation: vi.fn(),
  withdrawalView: vi.fn(),
  commercePayoutReport: vi.fn(),
}));

import { instantPayoutService } from "../../server/services/instantPayoutService";

describe("shared Stripe Connect onboarding lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbSelect.mockReturnValue(selectChain);
    dbUpdate.mockReturnValue(updateChain);
    updateSet.mockReturnValue(updateChain);
    updateWhere.mockReturnValue({ returning });
    stripeAccountsCreate.mockResolvedValue({ id: "acct_test_creator" });
    stripeAccountLinksCreate.mockResolvedValue({ url: "https://connect.stripe.test/onboard" });
  });

  it("creates one Express account and stores it only as the connected account", async () => {
    limit.mockResolvedValueOnce([{ email: "creator@example.test", stripeConnectedAccountId: null }]);
    returning.mockResolvedValueOnce([{ stripeConnectedAccountId: "acct_test_creator" }]);

    const url = await instantPayoutService.createAccountLink(
      "creator-1",
      "https://app.test/marketplace?setup=refresh",
      "https://app.test/marketplace?setup=complete",
    );

    expect(url).toBe("https://connect.stripe.test/onboard");
    expect(stripeAccountsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "express",
        capabilities: {
          transfers: { requested: true },
          card_payments: { requested: true },
        },
      }),
      { idempotencyKey: "connect-account:creator-1" },
    );
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({ stripeConnectedAccountId: "acct_test_creator" }),
    );
    expect(updateSet.mock.calls[0][0]).not.toHaveProperty("stripeCustomerId");
    expect(stripeAccountLinksCreate).toHaveBeenCalledWith({
      account: "acct_test_creator",
      refresh_url: "https://app.test/marketplace?setup=refresh",
      return_url: "https://app.test/marketplace?setup=complete",
      type: "account_onboarding",
    });
  });

  it("reports missing payout capabilities and Stripe requirements", async () => {
    limit.mockResolvedValueOnce([{ stripeConnectedAccountId: "acct_test_creator" }]);
    stripeAccountsRetrieve.mockResolvedValueOnce({
      details_submitted: true,
      payouts_enabled: false,
      capabilities: { transfers: "active" },
      requirements: {
        currently_due: ["external_account"],
        pending_verification: ["individual.verification.document"],
        disabled_reason: null,
      },
    });

    const result = await instantPayoutService.verifyStripeAccount("creator-1");

    expect(result).toMatchObject({
      verified: false,
      requiresOnboarding: false,
      missingCapabilities: ["payouts"],
      requirementsDue: ["external_account"],
      pendingVerification: ["individual.verification.document"],
    });
  });

  it("reports the same account as ready only when transfers and payouts are enabled", async () => {
    limit.mockResolvedValueOnce([{ stripeConnectedAccountId: "acct_test_creator" }]);
    stripeAccountsRetrieve.mockResolvedValueOnce({
      details_submitted: true,
      payouts_enabled: true,
      capabilities: { transfers: "active" },
      requirements: {
        currently_due: [],
        pending_verification: [],
        disabled_reason: null,
      },
    });

    await expect(instantPayoutService.verifyStripeAccount("creator-1")).resolves.toMatchObject({
      verified: true,
      accountId: "acct_test_creator",
      missingCapabilities: [],
    });
  });

  it("leaves refresh and return handling to the same onboarding link flow", async () => {
    const [apiRoutes, marketplaceRoutes, payoutRoutes] = await Promise.all([
      readFile(new URL("../../server/routes.ts", import.meta.url), "utf8"),
      readFile(new URL("../../server/routes/marketplace.ts", import.meta.url), "utf8"),
      readFile(new URL("../../server/routes/payouts.ts", import.meta.url), "utf8"),
    ]);
    expect(apiRoutes).toContain("/royalties?tab=payouts&setup=refresh");
    expect(apiRoutes).toContain("/royalties?tab=payouts&setup=complete");
    expect(apiRoutes).toContain('"/api/royalties/payout-balance"');
    expect(apiRoutes).toContain('requestCommercePayout(');
    expect(apiRoutes).toContain('"royalty",');
    expect(marketplaceRoutes).toContain("instantPayoutService.createAccountLink");
    expect(payoutRoutes).toContain("createAccountLink(");
    for (const source of [apiRoutes, marketplaceRoutes, payoutRoutes]) {
      expect(source).toContain("normalizeStripeConnectSetupError(error)");
      expect(source).toContain("stripeConnectSetupFailureBody(failure)");
    }
  });
});
