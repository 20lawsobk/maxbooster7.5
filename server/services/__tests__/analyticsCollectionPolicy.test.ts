import { describe, expect, it } from "vitest";
import {
  collectionIntervalMs,
  deriveSnapshotAnalytics,
  evaluateAnalyticsSourcePolicy,
  normalizeAnalyticsMetrics,
} from "../analyticsCollectionPolicy.js";
import { hashAnalyticsAccount } from "../socialAnalyticsCollectionAgent.js";

describe("analytics collection source policy", () => {
  const authorizedApi = {
    kind: "official_api" as const,
    registered: true,
    collectionConsent: true,
    userAuthorized: true,
  };

  it("allows only an opted-in, registered, user-authorized official API", () => {
    expect(evaluateAnalyticsSourcePolicy(authorizedApi)).toEqual({
      allowed: true,
    });
    expect(
      evaluateAnalyticsSourcePolicy({
        ...authorizedApi,
        collectionConsent: false,
      }),
    ).toMatchObject({ allowed: false, reason: "collection_not_consented" });
    expect(
      evaluateAnalyticsSourcePolicy({
        ...authorizedApi,
        userAuthorized: false,
      }),
    ).toMatchObject({ allowed: false, reason: "api_access_not_authorized" });
  });

  it("fails closed for unregistered, login-gated, private, or policy-unknown feeds", () => {
    const publicFeed = {
      kind: "rss_feed" as const,
      registered: true,
      collectionConsent: true,
      requiresLogin: false,
      publicData: true,
      robotsAllowed: true,
      termsAllowed: true,
    };
    expect(evaluateAnalyticsSourcePolicy(publicFeed)).toEqual({ allowed: true });
    expect(
      evaluateAnalyticsSourcePolicy({ ...publicFeed, registered: false }),
    ).toMatchObject({ allowed: false, reason: "source_not_registered" });
    expect(
      evaluateAnalyticsSourcePolicy({ ...publicFeed, requiresLogin: true }),
    ).toMatchObject({ allowed: false, reason: "login_required" });
    expect(
      evaluateAnalyticsSourcePolicy({
        kind: "rss_feed",
        registered: true,
        collectionConsent: true,
        publicData: true,
        robotsAllowed: true,
        termsAllowed: true,
      }),
    ).toMatchObject({ allowed: false, reason: "login_required" });
    expect(
      evaluateAnalyticsSourcePolicy({
        ...publicFeed,
        robotsAllowed: undefined,
      }),
    ).toMatchObject({ allowed: false, reason: "robots_denied_or_unknown" });
    expect(
      evaluateAnalyticsSourcePolicy({
        ...publicFeed,
        termsAllowed: undefined,
      }),
    ).toMatchObject({ allowed: false, reason: "terms_denied_or_unknown" });
    expect(
      evaluateAnalyticsSourcePolicy({ ...publicFeed, privateData: true }),
    ).toMatchObject({ allowed: false, reason: "private_data" });
  });

  it("defers instead of retrying when a provider is rate-limiting", () => {
    expect(
      evaluateAnalyticsSourcePolicy({
        ...authorizedApi,
        rateLimited: true,
      }),
    ).toEqual({
      allowed: false,
      disposition: "defer",
      reason: "rate_limited",
    });
  });
});

describe("analytics collection normalization and cadence", () => {
  it("keeps only finite, non-negative allowlisted metrics", () => {
    expect(
      normalizeAnalyticsMetrics({
        followers: 10,
        views: 3.5,
        email: "not a metric",
        comments: -1,
        shares: Number.NaN,
      }),
    ).toEqual({ followers: 10, views: 3.5 });
  });

  it("uses the requested 12h, 24h, and 48h audience bands", () => {
    expect(collectionIntervalMs(1_000_000)).toBe(12 * 60 * 60 * 1000);
    expect(collectionIntervalMs(10_000)).toBe(24 * 60 * 60 * 1000);
    expect(collectionIntervalMs(9_999)).toBe(48 * 60 * 60 * 1000);
  });

  it("derives growth and posting cadence only from two real snapshots", () => {
    const earlier = {
      capturedAt: new Date("2026-01-01T00:00:00Z"),
      metrics: { followers: 100, posts: 10 },
    };
    const later = {
      capturedAt: new Date("2026-01-08T00:00:00Z"),
      metrics: { followers: 110, posts: 17 },
    };
    expect(deriveSnapshotAnalytics(later, earlier)).toEqual({
      audienceGrowthPercent: 10,
      postsPerWeek: 7,
    });
    expect(deriveSnapshotAnalytics(earlier)).toEqual({
      audienceGrowthPercent: null,
      postsPerWeek: null,
    });
  });

  it("hashes account identifiers without exposing the input values", () => {
    const hash = hashAnalyticsAccount({
      userId: "private-user",
      platform: "twitter",
      socialAccountId: "internal-account-id",
      platformUserId: "external-creator-id",
    });
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(hash).not.toContain("private-user");
    expect(hash).not.toContain("external-creator-id");
    expect(
      hashAnalyticsAccount({
        userId: "private-user",
        platform: "x",
        socialAccountId: "internal-account-id",
        platformUserId: "external-creator-id",
      }),
    ).toBe(hash);
  });
});
