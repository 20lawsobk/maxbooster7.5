import { describe, expect, it, vi } from "vitest";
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
  it.each([
    ["completed", "Withdrawal Completed", "completed"],
    ["failed", "Withdrawal Failed", "failed"],
    ["cancelled", "Withdrawal Cancelled", "cancelled"],
  ])("persists one %s notification for a terminal withdrawal", async (state, title, status) => {
    const { repository, client, statements } = makeRepository(state);

    await repository.notifyTerminalWithdrawal("wd_test_1");

    const insert = statements.find(({ sql }) => sql.includes("INSERT INTO notifications"));
    expect(insert).toBeDefined();
    expect(insert?.params?.[1]).toBe(title);
    expect(insert?.params?.[3]).toBe("/royalties?tab=payouts#payout-history");
    expect(JSON.parse(String(insert?.params?.[4]))).toMatchObject({
      actionLabel: "View payout history",
      payoutId: "wd_test_1",
      sourceKind: "royalty",
      status,
      dedupeKey: `stripe_withdrawal:wd_test_1:${status}`,
    });
    expect(client.query).toHaveBeenCalledWith(
      "COMMIT",
    );
  });

  it("does not duplicate an already persisted terminal notification", async () => {
    const { repository, statements } = makeRepository("completed", true);

    await repository.notifyTerminalWithdrawal("wd_test_1");

    expect(statements.some(({ sql }) => sql.includes("INSERT INTO notifications"))).toBe(false);
    const update = statements.find(({ sql }) => sql.includes("UPDATE notifications"));
    expect(update?.params).toEqual([
      "notification-1",
      "/royalties?tab=payouts#payout-history",
      JSON.stringify({ actionLabel: "View payout history", sourceKind: "royalty" }),
    ]);
  });

  it("routes marketplace withdrawal alerts to marketplace payout history", async () => {
    const { repository, statements } = makeRepository("completed", false, "marketplace");

    await repository.notifyTerminalWithdrawal("wd_test_1");

    const insert = statements.find(({ sql }) => sql.includes("INSERT INTO notifications"));
    expect(insert?.params?.[3]).toBe("/marketplace?tab=sales#payout-history");
    expect(JSON.parse(String(insert?.params?.[4]))).toMatchObject({
      sourceKind: "marketplace",
      actionLabel: "View payout history",
    });
  });

  it("does not notify while the withdrawal is nonterminal", async () => {
    const { repository, statements } = makeRepository("awaiting");

    await repository.notifyTerminalWithdrawal("wd_test_1");

    expect(statements.some(({ sql }) => sql.includes("notifications"))).toBe(false);
  });
});
