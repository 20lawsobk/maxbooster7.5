import { beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";

const { poolQuery, getOperation, execute, retrievePayout, bankReturned, notifyTerminalWithdrawal } = vi.hoisted(() => ({
  poolQuery: vi.fn(),
  getOperation: vi.fn(),
  execute: vi.fn(),
  retrievePayout: vi.fn(),
  bankReturned: vi.fn(),
  notifyTerminalWithdrawal: vi.fn(),
}));

vi.mock("../../server/db", () => ({
  pool: { query: poolQuery },
}));
vi.mock("../../server/services/commerce/runtime", () => ({
  commerceRepository: { get: getOperation, bankReturned, notifyTerminalWithdrawal },
  commerceEngine: () => ({ execute }),
  commerceStripe: () => ({
    payouts: { retrieve: retrievePayout },
  }),
}));

import { handleCommercePayoutEvent } from "../../server/services/commerce/payouts";

function event(type: string, account = "acct_test_1"): Stripe.Event {
  return {
    id: "evt_test_1",
    type,
    account,
    data: {
      object: {
        id: "po_test_1",
        amount: 5000,
        status: type === "payout.paid" ? "paid" : "failed",
        metadata: { commerceOperation: "wd_test_1" },
      },
    },
  } as unknown as Stripe.Event;
}

describe("commerce payout webhook reconciliation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    poolQuery.mockResolvedValue({ rows: [] });
    notifyTerminalWithdrawal.mockResolvedValue(undefined);
    getOperation.mockResolvedValue({
      id: "wd_test_1",
      state: "awaiting",
      payload: { accountId: "acct_test_1", sourceKind: "royalty" },
    });
    execute.mockResolvedValue({ state: "completed" });
  });

  it("reconciles paid and failed events against the operation's connected account", async () => {
    await expect(handleCommercePayoutEvent(event("payout.paid"))).resolves.toBe(true);
    expect(poolQuery).toHaveBeenCalledWith(
      expect.stringContaining("lease_until=now()"),
      ["wd_test_1"],
    );
    expect(execute).toHaveBeenCalledWith("wd_test_1");
    expect(notifyTerminalWithdrawal).toHaveBeenCalledWith("wd_test_1");

    poolQuery.mockClear();
    execute.mockClear();
    await expect(handleCommercePayoutEvent(event("payout.failed"))).resolves.toBe(true);
    expect(execute).toHaveBeenCalledWith("wd_test_1");
    expect(notifyTerminalWithdrawal).toHaveBeenCalledTimes(2);
  });

  it("checks persisted terminal status after cancellation webhooks and duplicate deliveries", async () => {
    await expect(handleCommercePayoutEvent(event("payout.canceled"))).resolves.toBe(true);
    await expect(handleCommercePayoutEvent(event("payout.canceled"))).resolves.toBe(true);
    expect(notifyTerminalWithdrawal).toHaveBeenNthCalledWith(1, "wd_test_1");
    expect(notifyTerminalWithdrawal).toHaveBeenNthCalledWith(2, "wd_test_1");
  });

  it("rejects events for a different connected account", async () => {
    await expect(
      handleCommercePayoutEvent(event("payout.paid", "acct_unrelated")),
    ).rejects.toThrow("Payout event does not match its connected account");
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not acknowledge a payout when the reconciler fails", async () => {
    execute.mockRejectedValueOnce(new Error("provider status could not be confirmed"));
    await expect(handleCommercePayoutEvent(event("payout.failed"))).rejects.toThrow(
      "provider status could not be confirmed",
    );
  });
});
