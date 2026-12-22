import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  poolQuery,
  accountRetrieve,
  reserve,
  execute,
  getOperation,
} = vi.hoisted(() => ({
  poolQuery: vi.fn(),
  accountRetrieve: vi.fn(),
  reserve: vi.fn(),
  execute: vi.fn(),
  getOperation: vi.fn(),
}));

vi.mock("../../server/db", () => ({
  pool: { query: poolQuery },
}));
vi.mock("../../server/services/commerce/runtime", () => ({
  commerceRepository: { reserve, get: getOperation },
  commerceEngine: () => ({ execute }),
  commerceStripe: () => ({ accounts: { retrieve: accountRetrieve } }),
}));

import { requestCommercePayout } from "../../server/services/commerce/payouts";

describe("source-scoped Stripe payout requests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    poolQuery.mockResolvedValue({ rows: [{ stripe_connected_account_id: "acct_test_1" }] });
    accountRetrieve.mockResolvedValue({
      details_submitted: true,
      payouts_enabled: true,
      capabilities: { transfers: "active" },
    });
    reserve.mockResolvedValue({
      id: "wd_test_1",
      state: "pending",
      amount_cents: 5000,
    });
    getOperation.mockResolvedValue({
      id: "wd_test_1",
      state: "retry",
      error: "Stripe is temporarily unavailable",
    });
    execute.mockRejectedValue(new Error("Stripe is temporarily unavailable"));
  });

  it("binds a royalty withdrawal to the owner's verified Connect account and royalty source", async () => {
    const result = await requestCommercePayout(
      "creator-1",
      50,
      "usd",
      "royalty-key-1",
      "royalty",
    );

    expect(reserve).toHaveBeenCalledWith(
      "creator-1",
      5000,
      "usd",
      "royalty-key-1",
      "acct_test_1",
      "royalty",
    );
    expect(poolQuery).toHaveBeenCalledWith(
      expect.stringContaining("WHERE id=$1"),
      ["creator-1"],
    );
    expect(execute).toHaveBeenCalledWith("wd_test_1");
    expect(result).toMatchObject({
      success: true,
      payoutId: "wd_test_1",
      state: "retry",
      error: "Stripe is temporarily unavailable",
    });
  });

  it("uses the marketplace ledger when a marketplace payout omits its source kind", async () => {
    const result = await requestCommercePayout(
      "creator-1",
      50,
      "usd",
      "marketplace-key-1",
    );

    expect(reserve).toHaveBeenCalledWith(
      "creator-1",
      5000,
      "usd",
      "marketplace-key-1",
      "acct_test_1",
      "marketplace",
    );
    expect(result).toMatchObject({ payoutId: "wd_test_1", state: "retry" });
  });

  it("blocks withdrawal and reserves nothing when required Stripe capabilities are missing", async () => {
    accountRetrieve.mockResolvedValueOnce({
      details_submitted: true,
      payouts_enabled: false,
      capabilities: { transfers: "active" },
    });

    await expect(
      requestCommercePayout("creator-1", 50, "usd", "royalty-key-2", "royalty"),
    ).rejects.toThrow("missing payouts capability");
    expect(reserve).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("blocks withdrawal when Stripe still has required onboarding information", async () => {
    accountRetrieve.mockResolvedValueOnce({
      details_submitted: true,
      payouts_enabled: true,
      capabilities: { transfers: "active" },
      requirements: { currently_due: ["external_account"] },
    });

    await expect(
      requestCommercePayout("creator-1", 50, "usd", "royalty-key-due", "royalty"),
    ).rejects.toThrow("Stripe needs additional information");
    expect(reserve).not.toHaveBeenCalled();
  });

  it("reuses a previously completed operation without sending another payout", async () => {
    reserve.mockResolvedValueOnce({
      id: "wd_existing",
      state: "completed",
      amount_cents: 5000,
    });
    getOperation.mockResolvedValueOnce({
      id: "wd_existing",
      state: "completed",
      provider_id: "po_existing",
    });

    const result = await requestCommercePayout(
      "creator-1",
      50,
      "usd",
      "royalty-key-3",
      "royalty",
    );

    expect(result).toMatchObject({ success: true, payoutId: "wd_existing", state: "completed" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("returns terminal failures so the user can start a fresh idempotent request", async () => {
    reserve.mockResolvedValueOnce({
      id: "wd_failed",
      state: "cancelled",
      amount_cents: 5000,
    });
    getOperation.mockResolvedValueOnce({
      id: "wd_failed",
      state: "cancelled",
    });

    const result = await requestCommercePayout(
      "creator-1",
      50,
      "usd",
      "royalty-key-failed",
      "royalty",
    );

    expect(result).toMatchObject({
      success: false,
      payoutId: "wd_failed",
      state: "cancelled",
    });
    expect(result.error).toContain("could not complete");
  });
});
