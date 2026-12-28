import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  sendNotificationMock,
  activateCampaignMock,
  insertValuesSpy,
  selectRowsQueue,
  planAdDeliveryMock,
  publishContentMock,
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
  selectRowsQueue: [] as unknown[][],
  planAdDeliveryMock: vi.fn(async () => ({
    success: true,
    plan: {
      strategy: "test",
      slots: [],
      blocked_platforms: [],
      deferred: false,
    },
    measurement: { signal_count: 0, source: "test" },
  })),
  publishContentMock: vi.fn(async () => []),
}));

vi.mock("../../server/services/notificationService.js", () => ({
  notificationService: {
    send: sendNotificationMock,
  },
}));

vi.mock("../../server/services/contentSafetyScreen.js", () => ({
  screenContent: vi.fn(async () => ({ allowed: true, severity: "none", categories: [] })),
}));
vi.mock("../../server/services/advertisingEngineService.js", () => ({
  measureAdDelivery: vi.fn(),
  planAdDelivery: planAdDeliveryMock,
}));

vi.mock("../../server/platform-apis.js", () => ({
  platformAPI: {
    publishContent: publishContentMock,
  },
}));

vi.mock("../../server/db.js", () => {
  const makeSelectChain = () => {
    const rows = selectRowsQueue.shift() ?? [];
    const chain: any = {};
    chain.from = vi.fn(() => chain);
    chain.where = vi.fn(() => chain);
    chain.limit = vi.fn(async () => rows);
    chain.orderBy = vi.fn(() => chain);
    chain.then = (
      resolve: (value: unknown[]) => unknown,
      reject?: (reason: unknown) => unknown,
    ) => Promise.resolve(rows).then(resolve, reject);
    return chain;
  };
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
      select: vi.fn(makeSelectChain),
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
    sendNotificationMock
      .mockReset()
      .mockResolvedValue({ delivered: true, emailSent: false, browserSent: false });
    activateCampaignMock.mockClear();
    insertValuesSpy.mockClear();
    selectRowsQueue.length = 0;
    planAdDeliveryMock.mockReset().mockResolvedValue({
      success: true,
      plan: {
        strategy: "test",
        slots: [],
        blocked_platforms: [],
        deferred: false,
      },
      measurement: { signal_count: 0, source: "test" },
    });
    publishContentMock.mockReset().mockResolvedValue([]);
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

    // The persisted-notification query also suppresses repeats after the
    // process-local cooldown has been reset.
    resetSocialConnectionAlertCooldowns();
    selectRowsQueue.push([{ id: "existing-alert" }]);
    const durableDuplicate = await notifySocialConnectionIssue({
      userId: "admin-1",
      platforms: ["instagram"],
      reason: "OAuth access token expired (401)",
      source: "beat_money_loop",
      campaignId: "camp-3",
    });
    expect(durableDuplicate).toBe(false);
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

  it("alerts the affected platform when an active social profile has an expired token", async () => {
    selectRowsQueue.push(
      [{
        id: "campaign-bml-expired",
        userId: "admin-1",
        status: "draft",
        platform: "instagram",
        metadata: { source: "beat-money-loop" },
      }],
      [{ id: "creative-1", campaignId: "campaign-bml-expired" }],
      [],
      [{ platform: "instagram" }],
      [],
    );

    const outcome = await advertisingDispatchService.activateCampaign(
      "campaign-bml-expired",
      "admin-1",
    );

    expect(outcome).toMatchObject({
      success: false,
      message: "No social media accounts connected",
    });
    expect(sendNotificationMock).toHaveBeenCalledTimes(1);
    expect(sendNotificationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringContaining("Instagram"),
        message: expect.stringContaining("Beat Money Loop"),
        link: "/settings#social-connections",
        metadata: expect.objectContaining({
          source: "beat_money_loop",
          platforms: ["instagram"],
          campaignId: "campaign-bml-expired",
        }),
      }),
    );
    expect(planAdDeliveryMock).not.toHaveBeenCalled();
  });

  it("alerts when an ordinary campaign has no connected social profiles", async () => {
    selectRowsQueue.push(
      [{
        id: "campaign-organic-empty",
        userId: "admin-1",
        status: "draft",
        platform: "instagram",
        metadata: {},
      }],
      [{ id: "creative-1", campaignId: "campaign-organic-empty" }],
      [],
      [],
      [],
    );

    const outcome = await advertisingDispatchService.activateCampaign(
      "campaign-organic-empty",
      "admin-1",
    );

    expect(outcome).toMatchObject({
      success: false,
      message: "No social media accounts connected",
      connectUrl: "/settings#social-connections",
    });
    expect(sendNotificationMock).toHaveBeenCalledTimes(1);
    expect(sendNotificationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringContaining("Instagram"),
        message: expect.stringContaining("Organic ad dispatch"),
        link: "/settings#social-connections",
        metadata: expect.objectContaining({
          source: "advertising_dispatch",
          platforms: ["instagram"],
          campaignId: "campaign-organic-empty",
        }),
      }),
    );
  });

  it("keeps the organic dispatch outcome when a provider OAuth alert cannot send", async () => {
    planAdDeliveryMock.mockResolvedValue({
      success: true,
      plan: {
        strategy: "test",
        slots: [{
          creative_id: "creative-1",
          platform: "instagram",
          score: 1,
          exploration: false,
          reason: "test slot",
        }],
        blocked_platforms: [],
        deferred: false,
      },
      measurement: { signal_count: 0, source: "test" },
    });
    publishContentMock.mockResolvedValue([{
      platform: "instagram",
      success: false,
      error: "Instagram OAuth access token expired (401)",
    }]);
    sendNotificationMock.mockRejectedValueOnce(
      new Error("notification storage unavailable"),
    );
    selectRowsQueue.push(
      [{
        id: "campaign-organic-oauth",
        userId: "admin-1",
        status: "draft",
        platform: "instagram",
        metadata: {},
        organicMetrics: {},
        aiOptimizations: {},
      }],
      [{
        id: "creative-1",
        campaignId: "campaign-organic-oauth",
        description: "New release",
        variants: {},
        performance: {},
      }],
      [{ platform: "instagram" }],
      [],
      [],
    );

    const outcome = await advertisingDispatchService.activateCampaign(
      "campaign-organic-oauth",
      "admin-1",
    );

    expect(outcome).toMatchObject({
      success: true,
      results: {
        postsCreated: 0,
        platformsUsed: ["instagram"],
        errors: ["instagram: Instagram OAuth access token expired (401)"],
      },
    });
    expect(publishContentMock).toHaveBeenCalledTimes(2);
    expect(sendNotificationMock).toHaveBeenCalledTimes(1);
    expect(sendNotificationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringContaining("Instagram"),
        message: expect.stringContaining("Organic ad dispatch"),
        link: "/settings#social-connections",
        metadata: expect.objectContaining({
          source: "advertising_dispatch",
          platforms: ["instagram"],
          campaignId: "campaign-organic-oauth",
        }),
      }),
    );
  });
});
