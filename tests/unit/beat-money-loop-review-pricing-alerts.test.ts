import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  sendNotificationMock,
  activateCampaignMock,
  insertValuesSpy,
} = vi.hoisted(() => ({
  sendNotificationMock: vi.fn(async () => ({ delivered: true, emailSent: false, browserSent: false })),
  activateCampaignMock: vi.fn(async () => ({
    success: true,
    message: "Posted to instagram",
    results: {
      postsCreated: 1,
      platformsUsed: ["instagram"],
      postIds: { instagram_1: "post-1" },
      calendarEntries: [],
      errors: [],
    },
  })),
  insertValuesSpy: vi.fn(),
}));

vi.mock("../../server/services/notificationService.js", () => ({
  notificationService: {
    send: sendNotificationMock,
  },
}));

vi.mock("../../server/db.js", () => {
  const makeInsertChain = () => ({
    values: vi.fn((vals: unknown) => {
      insertValuesSpy(vals);
      return {
        onConflictDoNothing: vi.fn(() => ({ returning: vi.fn(async () => [{ id: "row-1" }]) })),
        onConflictDoUpdate: vi.fn(async () => undefined),
        returning: vi.fn(async () => [{ id: "row-1" }]),
      };
    }),
  });
  const makeUpdateChain = () => ({
    set: vi.fn(() => ({
      where: vi.fn(() => ({
        returning: vi.fn(async () => [{ id: "row-1", status: "awaiting_sale" }]),
      })),
    })),
  });
  return {
    db: {
      insert: vi.fn(() => makeInsertChain()),
      update: vi.fn(() => makeUpdateChain()),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => []),
            orderBy: vi.fn(() => ({ limit: vi.fn(async () => []) })),
          })),
          orderBy: vi.fn(() => ({ limit: vi.fn(async () => []) })),
        })),
      })),
      transaction: vi.fn(async (callback: (tx: any) => unknown) =>
        callback({
          insert: vi.fn(() => makeInsertChain()),
          update: vi.fn(() => makeUpdateChain()),
        }),
      ),
    },
    pool: { connect: vi.fn() },
  };
});

import {
  isSocialTokenOrConnectionError,
  notifySocialConnectionIssue,
  resetSocialConnectionAlertCooldowns,
  advertisingDispatchService,
} from "../../server/services/advertisingDispatchService.js";
import {
  beatMoneyLoopService,
  buildBeatLicenseTiers,
  normalizeBeatMoneyLoopSettings,
  DEFAULT_BML_SETTINGS,
} from "../../server/services/beatMoneyLoopService.js";

describe("Beat Money Loop — Review mode, Day-1 pricing tiers & token alerts", () => {
  beforeEach(() => {
    sendNotificationMock.mockClear();
    activateCampaignMock.mockClear();
    insertValuesSpy.mockClear();
    resetSocialConnectionAlertCooldowns();
  });

  it("normalizes Day-1 fallback price and license multipliers within safe bounds", () => {
    const normalized = normalizeBeatMoneyLoopSettings({
      reviewBeforePost: true,
      fallbackBasePrice: 19.99,
      licenseMultipliers: {
        basic: 1,
        premium: 3,
        unlimited: 6,
        exclusive: 20,
      },
    });
    expect(normalized.reviewBeforePost).toBe(true);
    expect(normalized.fallbackBasePrice).toBe(19.99);
    expect(normalized.licenseMultipliers).toEqual({
      basic: 1,
      premium: 3,
      unlimited: 6,
      exclusive: 20,
    });

    const clamped = normalizeBeatMoneyLoopSettings({
      fallbackBasePrice: 1,
      licenseMultipliers: { basic: 0.1, exclusive: 999 },
    });
    expect(clamped.fallbackBasePrice).toBe(9.99);
    expect(clamped.licenseMultipliers.basic).toBe(0.5);
    expect(clamped.licenseMultipliers.exclusive).toBe(100);
  });

  it("persists settings and uses the configured base price when no market history exists", async () => {
    const svc = beatMoneyLoopService as any;
    const originalGetSettings = svc.getSettings;
    const settings = {
      ...DEFAULT_BML_SETTINGS,
      fallbackBasePrice: 18.5,
      licenseMultipliers: { ...DEFAULT_BML_SETTINGS.licenseMultipliers },
    };
    svc.getSettings = vi.fn(async () => settings);

    try {
      const price = await svc._competitivePrice("trap");
      expect(price).toBe(18.5);
    } finally {
      svc.getSettings = originalGetSettings;
    }

    const saved = await svc.updateSettings({
      fallbackBasePrice: 18.5,
      licenseMultipliers: {
        basic: 1,
        premium: 3,
        unlimited: 7,
        exclusive: 20,
      },
    });
    expect(saved.fallbackBasePrice).toBe(18.5);
    expect(saved.licenseMultipliers).toEqual({
      basic: 1,
      premium: 3,
      unlimited: 7,
      exclusive: 20,
    });
    expect(insertValuesSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "beat_money_loop.settings",
        value: expect.objectContaining({
          fallbackBasePrice: 18.5,
          licenseMultipliers: saved.licenseMultipliers,
        }),
      }),
    );
  });

  it("builds monotonic 4-tier license options from Day-1 base price and multipliers", () => {
    const tiers = buildBeatLicenseTiers(19.99, {
      basic: 1,
      premium: 2.5,
      unlimited: 5,
      exclusive: 15,
    });
    expect(tiers.map((t) => t.licenseType)).toEqual([
      "basic",
      "premium",
      "unlimited",
      "exclusive",
    ]);
    expect(tiers[0].price).toBe(19.99);
    expect(tiers[0].priceCents).toBe(1999);
    expect(tiers[1].price).toBe(49.98);
    expect(tiers[2].price).toBe(99.95);
    expect(tiers[3].price).toBe(299.85);
    expect(tiers[2].fileFormats).toContain("stems");
  });

  it("holds campaigns in pending_review and skips auto-dispatch when reviewBeforePost is enabled", async () => {
    const svc = beatMoneyLoopService as any;
    const origGetSettings = svc.getSettings;
    const origRequireAdmin = svc._requireAdminId;
    const origCaption = svc._generateMaxCoreCaption;
    const origRender = svc._renderAdVideo;
    const origActivate = advertisingDispatchService.activateCampaign;
    process.env.APP_URL = "https://maxbooster.replit.app";

    svc.getSettings = vi.fn(async () => ({
      ...DEFAULT_BML_SETTINGS,
      reviewBeforePost: true,
    }));
    svc._requireAdminId = vi.fn(async () => "admin-1");
    svc._generateMaxCoreCaption = vi.fn(async () => ({
      text: "New beat preview caption",
      source: "maxcore",
    }));
    svc._renderAdVideo = vi.fn(async () => ({
      absPath: "/tmp/preview-ad.mp4",
      storageUrl: "https://maxbooster.replit.app/api/storage/file/users/admin-1/ad.mp4",
    }));
    advertisingDispatchService.activateCampaign = activateCampaignMock as any;

    try {
      const outcome = await svc._launchCampaign({
        cycleId: "cycle-1",
        beatId: "beat-1",
        listingId: "listing-1",
        scan: { genre: "trap", mood: "dark", tempo: 140, hooks: [] },
        price: 19.99,
        title: "Midnight Trap",
        previewAbsPath: "/tmp/preview.wav",
        previewUrl: "/api/marketplace/audio/preview.wav",
        artworkUrl: "/api/storage/public/cover.png",
        artworkAbsPath: "/tmp/cover.png",
      });
      expect(outcome.posted).toBe(false);
      expect(outcome.pendingReview).toBe(true);
      expect(outcome.campaignId).toBe("row-1");
      expect(activateCampaignMock).not.toHaveBeenCalled();
    } finally {
      svc.getSettings = origGetSettings;
      svc._requireAdminId = origRequireAdmin;
      svc._generateMaxCoreCaption = origCaption;
      svc._renderAdVideo = origRender;
      advertisingDispatchService.activateCampaign = origActivate;
    }
  });

  it("detects expired/disconnected social token errors and deduplicates in-app notifications", async () => {
    expect(isSocialTokenOrConnectionError("Instagram OAuth token expired (401)")).toBe(true);
    expect(isSocialTokenOrConnectionError("No social media accounts connected")).toBe(true);
    expect(isSocialTokenOrConnectionError("Video render timed out")).toBe(false);

    const first = await notifySocialConnectionIssue({
      userId: "admin-1",
      platforms: ["instagram"],
      reason: "OAuth access token expired (401)",
      source: "beat_money_loop",
      campaignId: "camp-1",
    });
    expect(first).toBe(true);
    expect(sendNotificationMock).toHaveBeenCalledTimes(1);
    expect(sendNotificationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "admin-1",
        type: "system",
        link: "/settings#social-connections",
        title: expect.stringContaining("Instagram"),
      }),
    );

    // Second alert for the same user+platform within cooldown is deduplicated
    const duplicate = await notifySocialConnectionIssue({
      userId: "admin-1",
      platforms: ["instagram"],
      reason: "OAuth access token expired (401)",
      source: "beat_money_loop",
      campaignId: "camp-2",
    });
    expect(duplicate).toBe(false);
    expect(sendNotificationMock).toHaveBeenCalledTimes(1);

    // Different platform still notifies immediately
    const tiktok = await notifySocialConnectionIssue({
      userId: "admin-1",
      platforms: ["tiktok"],
      reason: "invalid_grant token revoked",
      source: "advertising_dispatch",
      campaignId: "camp-2",
    });
    expect(tiktok).toBe(true);
    expect(sendNotificationMock).toHaveBeenCalledTimes(2);
  });
});
