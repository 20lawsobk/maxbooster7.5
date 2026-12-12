import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  allocateAttributionCredit,
  attributionWeights,
  detectFatigue,
  evaluateExperiment,
  forecastSeries,
  requiredSampleSize,
  twoProportionZTest,
  wilsonInterval,
} from "../../shared/advertisingStats";
import {
  buildClickUrl,
  signTrackingToken,
  verifyTrackingToken,
} from "../../server/services/adTrackingToken";

describe("first-party advertising statistics", () => {
  it("bounds a binomial rate with Wilson and never claims certainty", () => {
    const zero = wilsonInterval(0, 0);
    expect(zero).toEqual({ low: 0, high: 0, rate: 0 });

    const interval = wilsonInterval(40, 1000);
    expect(interval.rate).toBeCloseTo(0.04);
    expect(interval.low).toBeGreaterThan(0);
    expect(interval.high).toBeLessThan(0.1);
    expect(interval.low).toBeLessThan(interval.rate);
    expect(interval.high).toBeGreaterThan(interval.rate);
  });

  it("detects a real lift with a two-proportion z-test", () => {
    const result = twoProportionZTest(
      { trials: 1000, successes: 20 },
      { trials: 1000, successes: 40 },
    );
    expect(result.pValue).toBeLessThan(0.05);
    expect(result.lift).toBeCloseTo(1, 5);
    expect(result.z).toBeGreaterThan(0);
  });

  it("does not call a winner before runtime and sample thresholds", () => {
    const early = evaluateExperiment(
      [
        { key: "control", trials: 50, successes: 1 },
        { key: "challenger", trials: 50, successes: 4 },
      ],
      { startedAt: new Date().toISOString(), minRuntimeHours: 24, minSampleSize: 100 },
    );
    expect(early.decision).toBe("collecting");

    const winner = evaluateExperiment(
      [
        { key: "control", trials: 5000, successes: 100 },
        { key: "challenger", trials: 5000, successes: 200 },
      ],
      {
        startedAt: new Date(Date.now() - 48 * 3_600_000).toISOString(),
        minRuntimeHours: 24,
        minSampleSize: 100,
      },
    );
    expect(winner.decision).toBe("winner");
    expect(winner.winnerKey).toBe("challenger");
    expect(winner.confidence).toBeGreaterThan(0.95);
  });

  it("computes a positive sample size for a detectable effect", () => {
    const required = requiredSampleSize(0.02, 0.01);
    expect(required).toBeGreaterThan(0);
    expect(Number.isInteger(required)).toBe(true);
  });

  it("produces attribution weights that sum to one", () => {
    for (const model of [
      "first-click",
      "last-click",
      "linear",
      "time-decay",
      "position-based",
    ] as const) {
      const weights = attributionWeights(4, model);
      expect(weights).toHaveLength(4);
      expect(weights.reduce((sum, weight) => sum + weight, 0)).toBeCloseTo(1, 8);
    }
    expect(attributionWeights(3, "first-click")).toEqual([1, 0, 0]);
    expect(attributionWeights(3, "position-based")).toEqual([0.4, 0.2, 0.4]);
  });

  it("attributes a journey only from real ordered touchpoints", () => {
    const credit = allocateAttributionCredit(
      [
        {
          visitorId: "v1",
          channels: ["instagram", "tiktok", "instagram"],
          conversionValue: 100,
        },
      ],
      "last-click",
    );
    expect(credit.totalConversions).toBe(1);
    expect(credit.totalRevenue).toBe(100);
    expect(credit.credit.instagram).toBe(1);
    expect(credit.revenue.instagram).toBe(100);
    expect(credit.assists.instagram).toBe(1);
    expect(credit.assists.tiktok).toBe(1);
  });

  it("detects creative fatigue from measured rate decay", () => {
    const signal = detectFatigue([0.05, 0.05, 0.05, 0.02]);
    expect(signal.level).toBe("high");
    expect(signal.decayPercent).toBeCloseTo(60, 0);
    expect(detectFatigue([0.05, 0.05]).level).toBe("none");
  });

  it("forecasts with an explicit interval and no negative values", () => {
    const forecast = forecastSeries([100, 100, 100, 100]);
    expect(forecast).not.toBeNull();
    expect(forecast!.forecast).toBeCloseTo(100, 3);
    expect(forecast!.low).toBeLessThanOrEqual(forecast!.forecast);
    expect(forecast!.high).toBeGreaterThanOrEqual(forecast!.forecast);
    expect(forecastSeries([])).toBeNull();
  });
});

describe("first-party ad tracking tokens", () => {
  const previousSecret = process.env.AD_TRACKING_SECRET;

  beforeAll(() => {
    process.env.AD_TRACKING_SECRET = "test-secret-that-is-at-least-32-characters-long";
  });

  afterAll(() => {
    if (previousSecret === undefined) delete process.env.AD_TRACKING_SECRET;
    else process.env.AD_TRACKING_SECRET = previousSecret;
  });

  it("round-trips a signed token and binds its purpose", () => {
    const token = signTrackingToken({
      userId: "user-1",
      campaignId: "campaign-1",
      creativeId: "creative-1",
      platform: "instagram",
      kind: "click",
    });
    const payload = verifyTrackingToken(token, { kind: "click" });
    expect(payload).toMatchObject({
      userId: "user-1",
      campaignId: "campaign-1",
      creativeId: "creative-1",
      platform: "instagram",
      kind: "click",
    });
    expect(verifyTrackingToken(token, { kind: "conversion" })).toBeNull();
    expect(buildClickUrl(token, "https://app.example.com")).toBe(
      `https://app.example.com/api/ad-tracking/click/${encodeURIComponent(token)}`,
    );
  });

  it("rejects tampered and expired tokens", () => {
    const token = signTrackingToken({
      userId: "user-1",
      campaignId: "campaign-1",
      creativeId: "creative-1",
      platform: "tiktok",
      kind: "impression",
    });
    expect(verifyTrackingToken(`${token.slice(0, -2)}xx`)).toBeNull();
    const expired = signTrackingToken({
      userId: "user-1",
      campaignId: "campaign-1",
      creativeId: "creative-1",
      platform: "tiktok",
      kind: "impression",
      ttlSeconds: 60,
    });
    expect(verifyTrackingToken(expired, { now: Date.now() + 120_000 })).toBeNull();
  });
});
