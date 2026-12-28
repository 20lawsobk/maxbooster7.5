/** Each screen that was refused by MaxCore, checked against what MaxCore accepts. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const request = vi.hoisted(() => vi.fn());
vi.mock("../../server/services/maxcoreControlTransport.js", () => ({
  maxCoreControlTransport: { request },
  MaxCoreControlError: class extends Error { status = 503; },
}));
vi.mock("../../server/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/lib/redisConnectionFactory.js", () => ({ getRedisClient: async () => null }));

import {
  algorithmIntelligenceService,
  measuredHealthAverage,
} from "../../server/services/algorithmIntelligence.js";
import { screenContent } from "../../server/services/contentSafetyScreen.js";
import { VOICE_PROFILES, speechRequest } from "../../server/services/voiceSynthesisService.js";

// Braces matter: a returned mock would be run by Vitest as clean-up.
beforeEach(() => { request.mockReset(); });

describe("account health and reach", () => {
  it("shows an account without history as having no score yet", async () => {
    request.mockResolvedValue({
      overallScore: null, status: "not_enough_data",
      metrics: { reachTrend: "stable", engagementRate: null, impressionRatio: null, followerGrowth: null, hashtagReach: null },
      alerts: [], recommendations: ["Connect this account"],
    });
    const health = await algorithmIntelligenceService.checkAlgorithmHealth("instagram", "u1");
    expect(health).toMatchObject({ overallScore: null, status: "not_enough_data" });
    expect(request.mock.calls[0][0]).toBe("/api/measured/account-health");
    expect(request.mock.calls[0][1].body).toEqual({
      platform: "instagram",
      metrics: { impressions: [], engagement: [], followers: [], hashtagReach: [] },
    });
  });

  it("averages measured platforms only", () => {
    const health = (overallScore: number | null) => ({ overallScore }) as never;
    expect(measuredHealthAverage({ a: health(80), b: health(null), c: health(60) })).toBe(70);
    expect(measuredHealthAverage({ a: health(null) })).toBeNull();
  });

  it("answers a reach check without numbers instead of failing", async () => {
    request.mockResolvedValue({
      isShadowbanned: false, confidence: 0, enough_data: false,
      indicators: { hashtagVisibility: null }, possibleCauses: [], remediation: ["More numbers are needed"],
    });
    expect(await algorithmIntelligenceService.checkShadowBan("tiktok", "u1"))
      .toMatchObject({ enoughData: false, isShadowbanned: false });
    expect(request.mock.calls[0][1].body).toEqual({ platform: "tiktok", metrics: null });
  });

  it("refuses a malformed answer rather than showing it", async () => {
    request.mockResolvedValue({ status: "healthy", metrics: {} });
    await expect(algorithmIntelligenceService.checkAlgorithmHealth("tiktok", "u1")).rejects.toThrow();
  });
});

describe("content policy before an ad is posted", () => {
  it("sends the words under the name MaxCore reads", async () => {
    request.mockResolvedValue({ allowed: false, severity: "block", categories: ["violent_threat"] });
    expect(await screenContent("  some words ")).toEqual({
      allowed: false, severity: "block", categories: ["violent_threat"],
    });
    expect(request.mock.calls[0][1].body).toEqual({ text: "some words" });
  });

  it("never turns a missing verdict into a pass", async () => {
    request.mockResolvedValue({});
    await expect(screenContent("words")).rejects.toThrow();
    request.mockRejectedValue(new Error("offline"));
    await expect(screenContent("words")).rejects.toThrow("offline");
  });
});

describe("narration", () => {
  it("asks for speech with the style's own voice, pace and pitch", () => {
    expect(speechRequest("Hello", VOICE_PROFILES.deep_boss, {}, "wav")).toEqual({
      text: "Hello", voice: "en-us+m3", words_per_minute: 157, pitch: 0.78, volume: 1, format: "wav",
    });
    expect(speechRequest("Hello", VOICE_PROFILES.hype_girl, { speed: 9, pitch: 9, volume: 9, maxDurationSeconds: 5_000 }, "mp3"))
      .toEqual({ text: "Hello", voice: "en-us+f3", words_per_minute: 300, pitch: 2, volume: 2, max_duration: 600, format: "mp3" });
  });

  it("gives every style settings inside MaxCore's limits", () => {
    for (const profile of Object.values(VOICE_PROFILES)) {
      const body = speechRequest("Hello", profile, {}, "wav") as Record<string, number>;
      expect(body.words_per_minute).toBeGreaterThanOrEqual(80);
      expect(body.words_per_minute).toBeLessThanOrEqual(300);
      expect(body.pitch).toBeGreaterThanOrEqual(0.5);
      expect(body.pitch).toBeLessThanOrEqual(2);
    }
  });
});
