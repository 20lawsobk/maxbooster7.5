import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  insert: vi.fn(),
  delete: vi.fn(),
  transaction: vi.fn(),
  syncPlatformData: vi.fn(),
  audit: vi.fn(),
  queue: [] as unknown[],
  inserts: [] as Array<{ table: unknown; values: unknown; conflict: unknown }>,
}));

vi.mock("../../db.js", () => ({
  db: {
    select: mocks.select,
    insert: mocks.insert,
    delete: mocks.delete,
    transaction: mocks.transaction,
  },
}));

vi.mock("@shared/schema", () => ({
  socialAccounts: {
    id: "socialAccounts.id",
    userId: "socialAccounts.userId",
    platform: "socialAccounts.platform",
    platformUserId: "socialAccounts.platformUserId",
    accessToken: "socialAccounts.accessToken",
    followerCount: "socialAccounts.followerCount",
    isActive: "socialAccounts.isActive",
  },
  socialAnalyticsPreferences: {
    userId: "socialAnalyticsPreferences.userId",
    collectionEnabled: "socialAnalyticsPreferences.collectionEnabled",
  },
  socialAnalyticsSources: {
    userId: "socialAnalyticsSources.userId",
    platform: "socialAnalyticsSources.platform",
    accountHash: "socialAnalyticsSources.accountHash",
    nextAllowedAt: "socialAnalyticsSources.nextAllowedAt",
  },
  socialAnalyticsSnapshots: {
    id: "socialAnalyticsSnapshots.id",
    userId: "socialAnalyticsSnapshots.userId",
    platform: "socialAnalyticsSnapshots.platform",
    accountHash: "socialAnalyticsSnapshots.accountHash",
    bucketStart: "socialAnalyticsSnapshots.bucketStart",
    capturedAt: "socialAnalyticsSnapshots.capturedAt",
    expiresAt: "socialAnalyticsSnapshots.expiresAt",
  },
}));

vi.mock("drizzle-orm", () => ({
  and: vi.fn(() => ({})),
  desc: vi.fn(() => ({})),
  eq: vi.fn(() => ({})),
  inArray: vi.fn(() => ({})),
  isNotNull: vi.fn(() => ({})),
  lte: vi.fn(() => ({})),
  ne: vi.fn(() => ({})),
}));

vi.mock("../socialSyncService.js", () => ({
  syncPlatformData: mocks.syncPlatformData,
}));

vi.mock("../../safety/auditLogger.js", () => ({
  audit: mocks.audit,
}));

vi.mock("../../logger.js", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

function setupSelectResults(results: unknown[]) {
  mocks.queue = [...results];
  mocks.select.mockImplementation(() => {
    const query = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      for: vi.fn().mockReturnThis(),
      limit: vi.fn(() => Promise.resolve(mocks.queue.shift())),
      then: (
        resolve: (value: unknown) => unknown,
        reject: (reason: unknown) => unknown,
      ) => Promise.resolve(mocks.queue.shift()).then(resolve, reject),
    };
    return query;
  });
}

function setupInsert() {
  mocks.insert.mockImplementation((table: unknown) => {
    const record: { table: unknown; values: unknown; conflict: unknown } = {
      table,
      values: undefined,
      conflict: undefined,
    };
    mocks.inserts.push(record);
    const chain = {
      values: vi.fn((values: unknown) => {
        record.values = values;
        return chain;
      }),
      onConflictDoUpdate: vi.fn((conflict: unknown) => {
        record.conflict = conflict;
        return Promise.resolve();
      }),
    };
    return chain;
  });
}

describe("social analytics collection worker", () => {
  beforeEach(() => {
    mocks.inserts = [];
    mocks.syncPlatformData.mockReset();
    mocks.delete.mockReset();
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) =>
      callback({
        select: mocks.select,
        insert: mocks.insert,
        delete: mocks.delete,
      }),
    );
    mocks.audit.mockResolvedValue("audit-id");
    setupInsert();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("does not call a provider when collection consent is disabled", async () => {
    setupSelectResults([[{ collectionEnabled: false }], []]);
    const { collectSocialAnalyticsAccount } = await import(
      "../socialAnalyticsCollectionAgent.js"
    );

    const result = await collectSocialAnalyticsAccount({
      userId: "owner",
      socialAccountId: "account",
      accountHash: "hash",
      platform: "twitter",
    });

    expect(result.status).toBe("consent_or_connection_inactive");
    expect(mocks.syncPlatformData).not.toHaveBeenCalled();
    expect(mocks.inserts).toHaveLength(0);
  });

  it("persists a 429 hold without storing metrics or immediately retrying", async () => {
    const account = {
      id: "account-id",
      userId: "owner",
      platform: "twitter",
      platformUserId: "creator-id",
      accessToken: "encrypted-token",
      followerCount: 20,
      isActive: true,
    };
    const { hashAnalyticsAccount } = await import(
      "../socialAnalyticsCollectionAgent.js"
    );
    const accountHash = hashAnalyticsAccount({
      userId: account.userId,
      platform: account.platform,
      socialAccountId: account.id,
      platformUserId: account.platformUserId,
    });
    setupSelectResults([
      [{ collectionEnabled: true }],
      [account],
      [{ failureCount: 0, nextAllowedAt: null }],
      [{ collectionEnabled: true }],
      [{ id: account.id }],
    ]);
    mocks.syncPlatformData.mockResolvedValue({
      twitter: {
        providerReadSucceeded: false,
        awarenessMetrics: {},
        providerStatus: 429,
        retryAfterMs: 60_000,
      },
    });
    const fixedNow = new Date("2026-02-01T12:00:00.000Z");
    const { collectSocialAnalyticsAccount } = await import(
      "../socialAnalyticsCollectionAgent.js"
    );

    const result = await collectSocialAnalyticsAccount(
      {
        userId: account.userId,
        socialAccountId: account.id,
        accountHash,
        platform: account.platform,
      },
      fixedNow,
    );

    expect(result).toEqual({ status: "rate_limited", platform: "x" });
    expect(mocks.syncPlatformData).toHaveBeenCalledWith(
      "owner",
      "twitter",
      expect.objectContaining({
        persistProfile: false,
        socialAccountId: "account-id",
        requestIntervalMs: 1000,
      }),
    );
    expect(mocks.inserts).toHaveLength(1);
    expect(mocks.inserts[0].values).toMatchObject({
      status: "rate_limited",
      lastFailureCode: "rate_limited",
      nextAllowedAt: new Date(fixedNow.getTime() + 60_000),
      nextCollectionAt: new Date(fixedNow.getTime() + 60_000),
    });
    expect(mocks.inserts[0].values).not.toHaveProperty("metrics");
    expect(JSON.stringify(mocks.inserts)).not.toContain("creator-id");
  });

  it("stores only normalized counters and schedules the next read by audience size", async () => {
    const account = {
      id: "account-id",
      userId: "owner",
      platform: "twitter",
      platformUserId: "creator-id",
      accessToken: "encrypted-token",
      followerCount: 20,
      isActive: true,
    };
    const { hashAnalyticsAccount } = await import(
      "../socialAnalyticsCollectionAgent.js"
    );
    const accountHash = hashAnalyticsAccount({
      userId: account.userId,
      platform: account.platform,
      socialAccountId: account.id,
      platformUserId: account.platformUserId,
    });
    setupSelectResults([
      [{ collectionEnabled: true }],
      [account],
      [{ failureCount: 0, nextAllowedAt: null }],
      [{ collectionEnabled: true }],
      [{ id: account.id }],
    ]);
    mocks.syncPlatformData.mockResolvedValue({
      twitter: {
        providerReadSucceeded: true,
        awarenessMetrics: {
          followers: 20_000,
          posts: 25,
          profile_url: "https://private.example/profile",
          access_token: "must-not-persist",
        },
      },
    });
    const fixedNow = new Date("2026-02-01T12:00:00.000Z");
    const { collectSocialAnalyticsAccount } = await import(
      "../socialAnalyticsCollectionAgent.js"
    );

    const result = await collectSocialAnalyticsAccount(
      {
        userId: account.userId,
        socialAccountId: account.id,
        accountHash,
        platform: account.platform,
      },
      fixedNow,
    );

    expect(result.status).toBe("collected");
    expect(mocks.inserts).toHaveLength(2);
    const snapshot = mocks.inserts.find((item) => item.values && "metrics" in item.values);
    expect(snapshot?.values).toMatchObject({
      userId: "owner",
      platform: "x",
      accountHash,
      sourceType: "official_api",
      metrics: { followers: 20_000, posts: 25 },
      expiresAt: new Date(fixedNow.getTime() + 30 * 24 * 60 * 60 * 1000),
    });
    expect(JSON.stringify(snapshot?.values)).not.toContain("must-not-persist");
    const state = mocks.inserts.find((item) => item.values && "status" in item.values);
    expect(state?.values).toMatchObject({
      status: "collected",
      nextCollectionAt: new Date(fixedNow.getTime() + 24 * 60 * 60 * 1000),
    });
  });

  it("does not persist a result if consent is withdrawn during collection", async () => {
    const account = {
      id: "account-id",
      userId: "owner",
      platform: "twitter",
      platformUserId: "creator-id",
      accessToken: "encrypted-token",
      followerCount: 20,
      isActive: true,
    };
    const { hashAnalyticsAccount } = await import(
      "../socialAnalyticsCollectionAgent.js"
    );
    const accountHash = hashAnalyticsAccount({
      userId: account.userId,
      platform: account.platform,
      socialAccountId: account.id,
      platformUserId: account.platformUserId,
    });
    setupSelectResults([
      [{ collectionEnabled: true }],
      [account],
      [{ failureCount: 0, nextAllowedAt: null }],
      [{ collectionEnabled: false }],
      [{ collectionEnabled: false }],
    ]);
    mocks.syncPlatformData.mockImplementation(
      async (
        _userId: string,
        _platform: string,
        options: { consentCheck: () => Promise<boolean> },
      ) => {
        const stillConsented = await options.consentCheck();
        return {
          twitter: {
            providerReadSucceeded: stillConsented,
            awarenessMetrics: stillConsented ? { followers: 20 } : {},
          },
        };
      },
    );
    const { collectSocialAnalyticsAccount } = await import(
      "../socialAnalyticsCollectionAgent.js"
    );

    const result = await collectSocialAnalyticsAccount({
      userId: account.userId,
      socialAccountId: account.id,
      accountHash,
      platform: account.platform,
    });

    expect(result.status).toBe("consent_or_connection_inactive");
    expect(mocks.inserts).toHaveLength(0);
  });

  it("deletes stored snapshots and source state when consent is withdrawn", async () => {
    const deleteWhere = vi.fn().mockResolvedValue([]);
    mocks.delete.mockReturnValue({ where: deleteWhere });
    const { setSocialAnalyticsConsent } = await import(
      "../socialAnalyticsCollectionAgent.js"
    );

    await setSocialAnalyticsConsent("owner", false);

    expect(mocks.inserts[0].values).toMatchObject({
      userId: "owner",
      collectionEnabled: false,
    });
    expect(mocks.delete).toHaveBeenCalledTimes(2);
    expect(deleteWhere).toHaveBeenCalledTimes(2);
  });
});
