import { beforeEach, describe, expect, it, vi } from "vitest";

const { queryMock } = vi.hoisted(() => ({
  queryMock: vi.fn(async () => ({ rows: [] })),
}));

vi.mock("../../server/db.js", () => ({
  pool: { query: queryMock },
}));

vi.mock("../../server/services/emailService.js", () => ({
  emailService: { sendOnce: vi.fn() },
}));

describe("notification digest idempotency", () => {
  beforeEach(() => queryMock.mockClear());

  it("uses one durable digest row for retries of the same payout outcome", async () => {
    const { enqueueNotificationDigest } = await import(
      "../../server/services/notificationDigestService.js"
    );
    const alert = {
      userId: "creator-1",
      type: "payout",
      title: "Withdrawal Completed",
      message: "Your withdrawal completed.",
    };
    const preferences = { email: { enabled: true, frequency: "daily" } };

    await enqueueNotificationDigest(alert, preferences, "creator-1:payout:wd-1:completed");
    await enqueueNotificationDigest(alert, preferences, "creator-1:payout:wd-1:completed");

    const firstId = queryMock.mock.calls[0][1]?.[0];
    expect(firstId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(queryMock.mock.calls[1][1]?.[0]).toBe(firstId);
    expect(String(queryMock.mock.calls[0][0])).toContain("ON CONFLICT(id) DO NOTHING");
  });
});
