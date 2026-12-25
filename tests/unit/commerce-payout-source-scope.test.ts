import { describe, expect, it, vi } from "vitest";
import { CommerceRepository } from "../../server/services/commerce/repository";
import { withdrawalView } from "../../server/services/commerce/readModels";

function makePool(options: {
  eligibleCents?: string;
  priorOperation?: Record<string, unknown> | null;
} = {}) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  let insertedOperation: Record<string, any> | null = null;
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    statements.push({ sql, params });
    if (sql.includes("SELECT id FROM commerce_sources LIMIT 0")) return { rows: [] };
    if (sql.includes("SELECT * FROM commerce_operations WHERE id=$1")) {
      if (options.priorOperation) return { rows: [options.priorOperation] };
      return { rows: insertedOperation ? [insertedOperation] : [] };
    }
    if (
      sql.includes("FROM commerce_allocations a JOIN commerce_sources s") &&
      sql.includes("AS cents")
    ) {
      return { rows: [{ cents: options.eligibleCents ?? "7000" }] };
    }
    if (sql.includes("FILTER(WHERE created_at")) {
      return { rows: [{ daily_count: 0, daily: "0", weekly: "0" }] };
    }
    if (sql.includes("SELECT created_at FROM users")) {
      return { rows: [{ created_at: new Date("2020-01-01T00:00:00.000Z") }] };
    }
    if (sql.includes("SELECT count(*)::int AS count")) return { rows: [{ count: 0 }] };
    if (sql.includes("SELECT a.* FROM commerce_allocations")) {
      return {
        rows: [{
          id: "royalty-source:creator",
          source_id: "royalty-source",
          amount_cents: 7000,
          reversed_cents: 0,
          drawn_cents: 0,
          currency: "usd",
        }],
      };
    }
    if (sql.includes("INSERT INTO commerce_operations")) {
      insertedOperation = {
        id: params[0],
        kind: "withdrawal",
        user_id: params[1],
        currency: params[2],
        amount_cents: params[3],
        payload: JSON.parse(String(params[4])),
        state: "pending",
        created_at: new Date(),
      };
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO commerce_journals")) return { rows: [{ id: params[0] }] };
    return { rows: [] };
  });
  const client = { query, release: vi.fn() };
  const pool = {
    query,
    connect: vi.fn(async () => client),
  };
  return { repository: new CommerceRepository(pool), statements, query };
}

describe("commerce payout source separation", () => {
  it("filters marketplace and royalty payout history by their stored source", async () => {
    const { repository, statements } = makePool();

    await repository.history("creator-1", 50, 0, "marketplace");
    await repository.history("creator-1", 50, 0, "royalty");

    const historyReads = statements.filter(({ sql }) =>
      sql.includes("SELECT * FROM commerce_operations WHERE user_id=$1 AND kind='withdrawal'"),
    );
    expect(historyReads).toHaveLength(2);
    expect(historyReads[0].sql).toContain("payload->>'sourceKind'=$4");
    expect(historyReads.map(({ params }) => params)).toEqual([
      ["creator-1", 50, 0, "marketplace"],
      ["creator-1", 50, 0, "royalty"],
    ]);
  });

  it.each([
    ["pending", "pending"],
    ["awaiting", "pending"],
    ["retry", "pending"],
    ["completed", "completed"],
    ["failed", "failed"],
    ["cancelled", "cancelled"],
    ["review", "review"],
  ])("exposes the durable %s withdrawal state as %s", (state, expectedStatus) => {
    const payout = withdrawalView({
      id: "withdrawal-1",
      user_id: "creator-1",
      amount_cents: 2500,
      currency: "usd",
      state,
      created_at: new Date("2026-01-01T00:00:00.000Z"),
    });

    expect(payout.status).toBe(expectedStatus);
    expect(payout.providerState).toBe(state);
  });

  it("reports settled royalty balances separately from marketplace funds", async () => {
    const { repository, statements } = makePool({ eligibleCents: "12000" });
    const balance = await repository.balance("creator-1", "usd", "royalty");

    expect(balance).toEqual({ available: 12000, reserved: 0, paid: 0, netEarnings: 12000 });
    expect(statements[0].sql).toContain("s.kind=ANY($3::text[])");
    expect(statements[0].params).toEqual(["creator-1", "usd", ["royalty"]]);
  });

  it("includes legacy merchant aliases in marketplace balance filters", async () => {
    const { repository, statements } = makePool();
    await repository.balance("creator-1", "usd", "marketplace");

    const allocationReads = statements.filter(({ sql }) =>
      sql.includes("FROM commerce_allocations a JOIN commerce_sources s"),
    );
    expect(allocationReads).toHaveLength(2);
    expect(allocationReads[0].sql).toContain("s.kind=ANY($3::text[])");
    expect(allocationReads.map(({ params }) => params)).toEqual([
      ["creator-1", "usd", ["marketplace", "merchant", "merch"]],
      ["creator-1", "usd", ["marketplace", "merchant", "merch"]],
    ]);
  });

  it("reserves only that user's eligible royalty allocations", async () => {
    const { repository, statements } = makePool({ eligibleCents: "7000" });
    const operation = await repository.reserve(
      "creator-1",
      5000,
      "usd",
      "royalty-request-1",
      "acct_test_1",
      "royalty",
    );

    const allocationSelect = statements.find(({ sql }) =>
      sql.includes("SELECT a.* FROM commerce_allocations"),
    );
    expect(allocationSelect?.sql).toContain("s.kind=ANY($3::text[])");
    expect(allocationSelect?.params).toEqual(["creator-1", "usd", ["royalty"]]);
    const storedOperation = statements.find(({ sql }) =>
      sql.includes("INSERT INTO commerce_operations"),
    );
    expect(JSON.parse(String(storedOperation?.params[4]))).toEqual({
      accountId: "acct_test_1",
      sourceKind: "royalty",
    });
    expect(operation.amount_cents).toBe(5000);
  });

  it("rejects amounts beyond the user's settled, unreserved source balance", async () => {
    const { repository } = makePool({ eligibleCents: "4000" });
    await expect(
      repository.reserve("creator-1", 5000, "usd", "too-large", "acct_test_1", "royalty"),
    ).rejects.toThrow("Insufficient funded unreserved balance");
  });

  it("rejects reusing an idempotency key for a different source ledger", async () => {
    const prior = {
      id: "wd_existing",
      amount_cents: 5000,
      currency: "usd",
      payload: { accountId: "acct_test_1", sourceKind: "marketplace" },
    };
    const { repository } = makePool({ priorOperation: prior });
    await expect(
      repository.reserve("creator-1", 5000, "usd", "same-key", "acct_test_1", "royalty"),
    ).rejects.toThrow("Idempotency key reused with different payout source");
  });
});
