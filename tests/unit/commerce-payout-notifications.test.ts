import { beforeEach, describe, expect, it, vi } from "vitest";
const { sendMock } = vi.hoisted(() => ({ sendMock: vi.fn(async () => ({ delivered: true })) }));
vi.mock("../../server/services/notificationService.js", () => ({
  notificationService: { send: sendMock },
}));
import { CommerceRepository } from "../../server/services/commerce/repository";

function makeRepository(
  state: string,
  existingNotification = false,
  sourceKind: "marketplace" | "royalty" = "royalty",
) {
  const operation = {
    id: "wd_test_1",
    kind: "withdrawal",
    user_id: "creator-1",
    currency: "usd",
    amount_cents: 4250,
    state,
    payload: { sourceKind },
  };
  const statements: { sql: string; params?: unknown[] }[] = [];
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      statements.push({ sql, params });
      if (sql.includes("SELECT * FROM commerce_operations")) return { rows: [operation] };
      if (sql.includes("SELECT id FROM notifications")) {
        return { rows: existingNotification ? [{ id: "notification-1" }] : [] };
      }
      return { rows: [] };
    }),
    release: vi.fn(),
  };
  const pool = {
    connect: vi.fn(async () => client),
    query: vi.fn(),
  };
  return { repository: new CommerceRepository(pool as any), client, statements };
}

describe("CommerceRepository.notifyTerminalWithdrawal", () => {
  beforeEach(() => sendMock.mockClear());

  it.each([
    ["completed", "Withdrawal Completed", "completed"],
    ["failed", "Withdrawal Failed", "failed"],
    ["cancelled", "Withdrawal Cancelled", "cancelled"],
  ])("persists one %s notification for a terminal withdrawal", async (state, title, status) => {
    const { repository, client, statements } = makeRepository(state);

    await repository.notifyTerminalWithdrawal("wd_test_1");

    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({
      type: "payout",
      title,
      link: "/royalties?tab=payouts#payout-history",
      metadata: expect.objectContaining({
      actionLabel: "View payout history",
      payoutId: "wd_test_1",
      sourceKind: "royalty",
      status,
      dedupeKey: `stripe_withdrawal:wd_test_1:${status}`,
      }),
    }));
    expect(statements.some(({ sql }) => sql.includes("notifications"))).toBe(false);
    expect(client.query).toHaveBeenCalledWith(
      "COMMIT",
    );
  });

  it("retries delivery from the persisted terminal payout state", async () => {
    const { repository } = makeRepository("completed", true);
    sendMock.mockClear();
    await repository.notifyTerminalWithdrawal("wd_test_1");

    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({
        payoutId: "wd_test_1",
        status: "completed",
        dedupeKey: "stripe_withdrawal:wd_test_1:completed",
      }),
    }));
  });

  it("routes marketplace withdrawal alerts to marketplace payout history", async () => {
    const { repository, statements } = makeRepository("completed", false, "marketplace");

    await repository.notifyTerminalWithdrawal("wd_test_1");

    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({
      link: "/marketplace?tab=sales#payout-history",
      metadata: expect.objectContaining({
      sourceKind: "marketplace",
      actionLabel: "View payout history",
      }),
    }));
  });

  it("does not notify while the withdrawal is nonterminal", async () => {
    const { repository, statements } = makeRepository("awaiting");

    await repository.notifyTerminalWithdrawal("wd_test_1");

    expect(statements.some(({ sql }) => sql.includes("notifications"))).toBe(false);
    expect(sendMock).not.toHaveBeenCalled();
  });
});
