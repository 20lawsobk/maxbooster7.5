import { describe, expect, it, vi } from "vitest";
import { CommerceRepository } from "../../server/services/commerce/repository";

function makeRepository(state: string, existingNotification = false) {
  const operation = {
    id: "wd_test_1",
    kind: "withdrawal",
    user_id: "creator-1",
    currency: "usd",
    amount_cents: 4250,
    state,
    payload: { sourceKind: "royalty" },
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
    expect(JSON.parse(String(insert?.params?.[3]))).toMatchObject({
      payoutId: "wd_test_1",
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
  });

  it("does not notify while the withdrawal is nonterminal", async () => {
    const { repository, statements } = makeRepository("awaiting");

    await repository.notifyTerminalWithdrawal("wd_test_1");

    expect(statements.some(({ sql }) => sql.includes("notifications"))).toBe(false);
  });
});
