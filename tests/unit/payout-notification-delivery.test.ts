import { beforeEach, describe, expect, it, vi } from "vitest";

const { sendMock, sendPushMock, store } = vi.hoisted(() => ({
  sendMock: vi.fn(),
  sendPushMock: vi.fn(async () => ({ sent: 1 })),
  store: {
    row: null as any,
    insertCount: 0,
    preferences: { inApp: false, email: true, push: false } as any,
  },
}));

vi.mock("resend", () => ({
  Resend: vi.fn().mockImplementation(function () {
    return { emails: { send: sendMock } };
  }),
}));

vi.mock("../../server/config/env.js", () => ({
  env: { RESEND_API_KEY: "test-key", SENDGRID_FROM_EMAIL: "noreply@test.com" },
}));

vi.mock("../../server/db", () => ({
  db: {
    query: {
      users: {
        findFirst: vi.fn(async () => ({
          id: "creator-1",
          email: "creator@example.com",
          notificationSettings: store.preferences,
        })),
      },
    },
    select: vi.fn(() => ({
      from: () => ({ where: () => ({ limit: async () => [] }) }),
    })),
    transaction: vi.fn(async (callback: (tx: any) => unknown) => {
      const query = {
        from: () => query,
        where: () => query,
        for: () => query,
        limit: async () => store.row ? [{ ...store.row }] : [],
      };
      const tx = {
        execute: vi.fn(async () => undefined),
        select: vi.fn(() => query),
        insert: vi.fn(() => ({
          values: (values: any) => ({
            returning: async () => {
              store.insertCount += 1;
              store.row = { id: "notification-1", ...values };
              return [{ ...store.row }];
            },
          }),
        })),
        update: vi.fn(() => ({
          set: (values: any) => ({
            where: async () => {
              store.row = { ...store.row, ...values };
            },
          }),
        })),
      };
      return callback(tx);
    }),
  },
}));

vi.mock("../../server/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../server/services/webPushService.js", () => ({
  webPushService: {
    isReady: vi.fn(() => true),
    sendRichToUser: sendPushMock,
  },
}));

vi.mock("../../server/services/notificationDigestService.js", () => ({
  enqueueNotificationDigest: vi.fn(async () => false),
}));

vi.mock("../../server/services/smsNotificationService.js", () => ({
  sendSmsNotification: vi.fn(async () => ({ accepted: false, state: "not_eligible" })),
}));

const payoutAlert = {
  userId: "creator-1",
  type: "payout",
  title: "Withdrawal Completed",
  message: "Your withdrawal has completed.",
  link: "/marketplace?tab=sales#payout-history",
  metadata: {
    payoutId: "wd_1",
    status: "completed",
    dedupeKey: "stripe_withdrawal:wd_1:completed",
  },
};

describe("payout notification delivery", () => {
  beforeEach(() => {
    vi.resetModules();
    sendMock.mockReset();
    sendPushMock.mockReset().mockResolvedValue({ sent: 1 });
    store.row = null;
    store.insertCount = 0;
    store.preferences = { inApp: false, email: true, push: false };
  });

  it("honors saved channel preferences and suppresses provider-retry duplicates", async () => {
    sendMock.mockResolvedValue({ data: { id: "email-1" }, error: null });
    const { notificationService } = await import("../../server/services/notificationService.js");

    await expect(notificationService.send(payoutAlert)).resolves.toMatchObject({
      emailSent: true,
      browserSent: false,
    });
    await expect(notificationService.send(payoutAlert)).resolves.toMatchObject({
      emailSent: true,
      browserSent: false,
    });

    expect(store.insertCount).toBe(1);
    expect(store.row.isRead).toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][1]).toEqual({
      idempotencyKey: "payout-alert:stripe_withdrawal:wd_1:completed:email",
    });
    expect(sendPushMock).not.toHaveBeenCalled();
  });

  it("delivers in-app and push only when those saved channels are enabled", async () => {
    store.preferences = { inApp: true, email: false, push: true };
    const { notificationService } = await import("../../server/services/notificationService.js");

    await expect(notificationService.send(payoutAlert)).resolves.toMatchObject({
      delivered: true,
      emailSent: false,
      browserSent: true,
    });
    await expect(notificationService.send(payoutAlert)).resolves.toMatchObject({
      browserSent: true,
    });

    expect(store.row.isRead).toBe(false);
    expect(sendMock).not.toHaveBeenCalled();
    expect(sendPushMock).toHaveBeenCalledTimes(1);
    expect(sendPushMock.mock.calls[0][1].tag)
      .toBe("payout-stripe_withdrawal:wd_1:completed");
  });

  it("retries a confirmed failed email without changing the payout result", async () => {
    sendMock
      .mockResolvedValueOnce({
        data: null,
        error: { name: "validation_error", message: "Rejected" },
      })
      .mockResolvedValueOnce({ data: { id: "email-2" }, error: null });
    const { notificationService } = await import("../../server/services/notificationService.js");

    await expect(notificationService.send(payoutAlert)).rejects.toThrow(
      /Payout notification delivery failed/,
    );
    await expect(notificationService.send(payoutAlert)).resolves.toMatchObject({
      emailSent: true,
    });

    expect(store.insertCount).toBe(1);
    expect(store.row.metadata.status).toBe("completed");
    expect(store.row.metadata.delivery.email.status).toBe("accepted");
    expect(sendMock).toHaveBeenCalledTimes(2);
  });
});
