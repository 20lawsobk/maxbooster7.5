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
  stripeAccountsCreateLoginLink,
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
  stripeAccountsCreateLoginLink: vi.fn(),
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
      createLoginLink: stripeAccountsCreateLoginLink,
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
    stripeAccountsCreateLoginLink.mockResolvedValue({
      url: "https://connect.stripe.com/express/acct_test_creator/login",
    });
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

  it("opens the hosted Express dashboard for an existing submitted account with due requirements", async () => {
    limit.mockResolvedValueOnce([{ stripeConnectedAccountId: "acct_test_creator" }]);
    stripeAccountsRetrieve.mockResolvedValueOnce({
      id: "acct_test_creator",
      type: "express",
      details_submitted: true,
      payouts_enabled: false,
      capabilities: { transfers: "active" },
      requirements: {
        currently_due: ["external_account"],
        past_due: ["business_profile.url"],
        disabled_reason: "requirements.past_due",
      },
    });

    const url = await instantPayoutService.createAccountLink(
      "creator-1",
      "https://app.test/marketplace?setup=refresh",
      "https://app.test/marketplace?setup=complete",
    );

    expect(url).toBe(
      "https://connect.stripe.com/express/acct_test_creator/login",
    );
    expect(stripeAccountsRetrieve).toHaveBeenCalledWith("acct_test_creator");
    expect(stripeAccountsCreateLoginLink).toHaveBeenCalledWith(
      "acct_test_creator",
    );
    expect(stripeAccountLinksCreate).not.toHaveBeenCalled();
  });

  it("keeps onboarding links for an existing Express account that has not submitted details", async () => {
    limit.mockResolvedValueOnce([{ stripeConnectedAccountId: "acct_test_creator" }]);
    stripeAccountsRetrieve.mockResolvedValueOnce({
      id: "acct_test_creator",
      type: "express",
      details_submitted: false,
    });

    const url = await instantPayoutService.createAccountLink(
      "creator-1",
      "https://app.test/marketplace?setup=refresh",
      "https://app.test/marketplace?setup=complete",
    );

    expect(url).toBe("https://connect.stripe.test/onboard");
    expect(stripeAccountLinksCreate).toHaveBeenCalledWith({
      account: "acct_test_creator",
      refresh_url: "https://app.test/marketplace?setup=refresh",
      return_url: "https://app.test/marketplace?setup=complete",
      type: "account_onboarding",
    });
    expect(stripeAccountsCreateLoginLink).not.toHaveBeenCalled();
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

  it("creates an Express dashboard login link only for the verified owner's account", async () => {
    limit.mockResolvedValueOnce([{ stripeConnectedAccountId: "acct_test_creator" }]);
    stripeAccountsRetrieve.mockResolvedValueOnce({
      details_submitted: true,
      payouts_enabled: true,
      capabilities: { transfers: "active" },
      requirements: { currently_due: [], pending_verification: [] },
    });

    await expect(
      instantPayoutService.getExpressDashboardLink("creator-1"),
    ).resolves.toEqual({
      url: "https://connect.stripe.com/express/acct_test_creator/login",
    });
    expect(stripeAccountsCreateLoginLink).toHaveBeenCalledWith(
      "acct_test_creator",
    );
  });

  it("does not create an Express dashboard link for an unverified account", async () => {
    limit.mockResolvedValueOnce([{ stripeConnectedAccountId: "acct_test_creator" }]);
    stripeAccountsRetrieve.mockResolvedValueOnce({
      details_submitted: true,
      payouts_enabled: false,
      capabilities: { transfers: "active" },
      requirements: { currently_due: ["external_account"] },
    });

    await expect(
      instantPayoutService.getExpressDashboardLink("creator-1"),
    ).resolves.toEqual({ error: "No verified Stripe account found" });
    expect(stripeAccountsCreateLoginLink).not.toHaveBeenCalled();
  });

  it("accepts only Stripe-hosted Express dashboard URLs", async () => {
    const { requireStripeExpressDashboardUrl } = await import(
      "../../client/src/lib/stripeConnectUrl"
    );
    const validUrl = "https://connect.stripe.com/express/acct_test_creator/login";
    expect(requireStripeExpressDashboardUrl(validUrl)).toBe(validUrl);
    expect(() =>
      requireStripeExpressDashboardUrl("https://attacker.example/express/login"),
    ).toThrow(/valid Express dashboard link/);
    expect(() =>
      requireStripeExpressDashboardUrl("https://connect.stripe.com/oauth/authorize"),
    ).toThrow(/valid Express dashboard link/);
  });

  it("leaves refresh and return handling to the same onboarding link flow", async () => {
    const [apiRoutes, marketplaceRoutes, payoutRoutes, payoutDashboard, royalties] = await Promise.all([
      readFile(new URL("../../server/routes.ts", import.meta.url), "utf8"),
      readFile(new URL("../../server/routes/marketplace.ts", import.meta.url), "utf8"),
      readFile(new URL("../../server/routes/payouts.ts", import.meta.url), "utf8"),
      readFile(new URL("../../client/src/components/marketplace/PayoutDashboard.tsx", import.meta.url), "utf8"),
      readFile(new URL("../../client/src/pages/Royalties.tsx", import.meta.url), "utf8"),
    ]);
    expect(apiRoutes).toContain("/royalties?tab=payouts&setup=refresh");
    expect(apiRoutes).toContain("/royalties?tab=payouts&setup=complete");
    expect(apiRoutes).toContain('"/api/royalties/payout-balance"');
    expect(apiRoutes).toContain('requestCommercePayout(');
    expect(apiRoutes).toContain('"royalty",');
    expect(marketplaceRoutes).toContain("instantPayoutService.createAccountLink");
    expect(payoutRoutes).toContain("createAccountLink(");
    expect(payoutRoutes).toContain('router.use(requireAuth)');
    expect(payoutRoutes).toContain('router.get("/dashboard"');
    expect(payoutRoutes).toContain('getExpressDashboardLink(\n      req.user.id');
    expect(payoutDashboard).toContain('apiRequest("GET", "/api/payouts/dashboard")');
    expect(payoutDashboard).toContain('data-testid="button-stripe-express-dashboard"');
    expect(payoutDashboard).toContain('apiRequest("POST", "/api/payouts/setup", {})');
    expect(payoutDashboard).toContain("onClick={() => setupStripeMutation.mutate()}");
    expect(royalties).toContain('apiRequest("GET", "/api/payouts/dashboard")');
    expect(royalties).toContain('data-testid="button-stripe-express-dashboard"');
    expect(royalties).toContain('"/api/royalties/connect-stripe"');
    expect(royalties).toContain("onClick={() => connectStripeMutation.mutate()}");
    expect(payoutDashboard).toContain("getStripePayoutOutcome(");
    expect(royalties).toContain("getStripePayoutOutcome(");
    for (const source of [apiRoutes, marketplaceRoutes, payoutRoutes]) {
      expect(source).toContain("normalizeStripeConnectSetupError(error)");
      expect(source).toContain("stripeConnectSetupFailureBody(failure)");
    }
  });
});

describe("Stripe payout status copy", () => {
  it.each([
    ["pending", "pending", "Payout pending"],
    ["awaiting", "pending", "Payout pending"],
    ["retry", "pending", "Payout pending"],
    ["completed", "completed", "Payout completed"],
    ["failed", "failed", "Payout failed"],
    ["cancelled", "failed", "Payout failed"],
  ] as const)("labels %s as %s", async (state, expectedStatus, expectedTitle) => {
    const { getStripePayoutOutcome } = await import(
      "../../client/src/lib/stripePayoutOutcome"
    );
    expect(getStripePayoutOutcome(state).status).toBe(expectedStatus);
    expect(getStripePayoutOutcome(state).title).toBe(expectedTitle);
  });

  it("does not describe a queued provider retry as completed", async () => {
    const { getStripePayoutOutcome } = await import(
      "../../client/src/lib/stripePayoutOutcome"
    );
    expect(
      getStripePayoutOutcome(
        "retry",
        "Payout is reserved and will retry after the provider error is resolved",
        "Stripe is temporarily unavailable",
      ),
    ).toMatchObject({
      status: "pending",
      title: "Payout pending",
      description: "Stripe is temporarily unavailable",
    });
  });
});
