import { describe, expect, it, vi } from "vitest";
import {
  buildConnectedSocialPayload,
  refreshConnectedSocialAwareness,
} from "../connectedSocialAwareness.js";

describe("connected admin social awareness", () => {
  it("keeps only fresh provider metrics and maps app platform IDs to MaxCore IDs", () => {
    const result = buildConnectedSocialPayload(
      [
        {
          platform: "twitter",
          result: {
            providerReadSucceeded: true,
            awarenessMetrics: { followers: 1200, private_id: 99 },
          },
        },
        {
          platform: "googlebusiness",
          result: {
            providerReadSucceeded: true,
            awarenessMetrics: { reviews: 22 },
          },
        },
        { platform: "linkedin", result: { error: "Public aggregate metrics are unavailable" } },
        { platform: "facebook", result: { error: "Not connected or no access token" } },
      ],
      { mentions: [], sources: [] },
      1_000_000,
    );

    expect(result.payload.metrics).toEqual([
      { platform: "x", metrics: { followers: 1200 } },
      { platform: "google_business", metrics: { reviews: 22 } },
    ]);
    expect(result.metricsStatus).toEqual([
      { platform: "x", status: "synced" },
      { platform: "google_business", status: "synced" },
      { platform: "linkedin", status: "not_publicly_available" },
      { platform: "facebook", status: "not_connected" },
    ]);
  });

  it("includes only supported recent API mentions and strips author identity", () => {
    const result = buildConnectedSocialPayload(
      [],
      {
        mentions: [
          {
            platform: "twitter",
            content: "A public post mentioning the admin account",
            authorName: "Do not forward this",
            authorId: "private-id",
            publicVisibility: true,
            url: "https://twitter.com/artist/status/7?tracking=1",
            timestamp: new Date(940_000),
            engagement: { likes: 4, comments: 1, shares: 2 },
          },
          {
            platform: "twitter",
            content: "Visibility is not confirmed",
            authorName: "Do not forward",
            url: "https://twitter.com/artist/status/8",
            timestamp: new Date(940_000),
            engagement: {},
          },
          {
            platform: "twitter",
            content: "Bad URL",
            publicVisibility: true,
            url: "https://example.org/post/1",
            timestamp: new Date(940_000),
            engagement: {},
          },
          {
            platform: "linkedin",
            content: "Unsupported provider",
            publicVisibility: true,
            url: "https://www.linkedin.com/posts/user-1",
            timestamp: new Date(940_000),
            engagement: {},
          },
        ],
        sources: [
          { platform: "twitter", status: "available", count: 1 },
          { platform: "youtube", status: "unsupported", count: 0 },
        ],
      },
      1_000_000,
    );

    expect(result.payload.mentions).toEqual([
      {
        platform: "x",
        visibility: "public",
        text: "A public post mentioning the admin account",
        citation: "https://twitter.com/artist/status/7?tracking=1",
        observed_at: 940,
        engagement: { likes: 4, comments: 1, shares: 2 },
      },
    ]);
    expect(JSON.stringify(result.payload)).not.toContain("Do not forward");
    expect(JSON.stringify(result.payload)).not.toContain("private-id");
    expect(result.excludedMentionsUnverified).toBe(1);
    expect(result.mentionsStatus[1]).toMatchObject({
      platform: "youtube",
      status: "unsupported",
    });
  });

  it("syncs only as the supplied admin user and posts the bounded payload to MaxCore", async () => {
    const sync = vi.fn(async (userId: string, platform: string) => ({
      [platform]: {
        providerReadSucceeded: platform === "youtube",
        awarenessMetrics: { subscribers: 10, injected: 999 },
      },
    }));
    const getPublicMentions = vi.fn(async () => ({
      mentions: [],
      sources: [
        { platform: "facebook", status: "no_results", count: 0 },
        { platform: "threads", status: "unsupported", count: 0 },
      ],
    }));
    const write = vi.fn(async (_endpoint: string, _options: unknown) => ({
      success: true,
      connected_account_context: { mention_count: 0 },
    }));

    const result = await refreshConnectedSocialAwareness("admin-user", {
      sync: sync as never,
      getPublicMentions: getPublicMentions as never,
      write: write as never,
      nowMs: 1_000_000,
    });

    expect(sync).toHaveBeenCalledTimes(8);
    expect(sync).toHaveBeenCalledWith("admin-user", "youtube", {
      persistProfile: false,
    });
    expect(getPublicMentions).toHaveBeenCalledWith("admin-user");
    expect(write).toHaveBeenCalledWith(
      "/api/awareness/unified/admin/connected-social",
      expect.objectContaining({
        method: "POST",
        authScope: "admin",
        body: expect.objectContaining({
          metrics: [{ platform: "youtube", metrics: { subscribers: 10 } }],
          mentions: [],
        }),
      }),
    );
    expect(result.success).toBe(true);
  });

  it("does not query mention feeds without an explicit public-only provider", async () => {
    const sync = vi.fn(async (_userId: string, platform: string) => ({
      [platform]: {
        providerReadSucceeded: false,
        awarenessMetrics: {},
      },
    }));
    const write = vi.fn(async () => ({ success: true }));

    const result = await refreshConnectedSocialAwareness("admin-user", {
      sync: sync as never,
      write: write as never,
      nowMs: 1_000_000,
    });

    expect(result.mentionsStatus.find((source) => source.platform === "x")?.status)
      .toBe("visibility_unverified");
    expect(result.ingested.mentions).toBe(0);
    expect(result.ingested.excludedMentionsUnverified).toBe(0);
  });
});
