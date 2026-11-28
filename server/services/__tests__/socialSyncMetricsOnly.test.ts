import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  update: vi.fn(),
  connection: {
    id: "fixture-account",
    userId: "admin-user",
    platform: "twitter",
    accessToken: "fixture-token",
    refreshToken: null,
    tokenExpiresAt: null,
    platformUserId: "stored-platform-id",
  },
}));

vi.mock("../../db.js", () => ({
  db: {
    select: mocks.select,
    update: mocks.update,
  },
}));

vi.mock("@shared/schema", () => ({
  socialAccounts: {
    id: "socialAccounts.id",
    userId: "socialAccounts.userId",
    platform: "socialAccounts.platform",
    isActive: "socialAccounts.isActive",
    accessToken: "socialAccounts.accessToken",
    refreshToken: "socialAccounts.refreshToken",
    tokenExpiresAt: "socialAccounts.tokenExpiresAt",
    platformUserId: "socialAccounts.platformUserId",
  },
  posts: {},
}));

vi.mock("drizzle-orm", () => ({
  and: vi.fn(() => ({})),
  desc: vi.fn(() => ({})),
  eq: vi.fn(() => ({})),
  inArray: vi.fn(() => ({})),
  isNotNull: vi.fn(() => ({})),
}));

describe("social metrics-only sync", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    const query = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([mocks.connection]),
    };
    mocks.select.mockReturnValue(query);
    mocks.update.mockReset();
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            public_metrics: {
              followers_count: 12,
              following_count: 4,
              tweet_count: 7,
              listed_count: 3,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.clearAllMocks();
  });

  it("requests and returns only allowed metrics without persisting profile fields", async () => {
    const { syncPlatformData } = await import("../socialSyncService.js");
    const result = await syncPlatformData("admin-user", "twitter", {
      persistProfile: false,
    });

    const request = vi.mocked(globalThis.fetch).mock.calls[0];
    const url = new URL(String(request[0]));
    expect(url.searchParams.get("user.fields")).toBe("public_metrics");
    expect(Object.keys(mocks.select.mock.calls[0][0]).sort()).toEqual(
      [
        "accessToken",
        "id",
        "platform",
        "platformUserId",
        "refreshToken",
        "tokenExpiresAt",
        "userId",
      ].sort(),
    );
    expect(result.twitter).toEqual({
      providerReadSucceeded: true,
      awarenessMetrics: {
        followers: 12,
        following: 4,
        posts: 7,
      },
    });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("stored-platform-id");
  });

  it("does not call LinkedIn endpoints for non-public connection-count data", async () => {
    const { syncPlatformData } = await import("../socialSyncService.js");
    const result = await syncPlatformData("admin-user", "linkedin", {
      persistProfile: false,
    });

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(result.linkedin).toEqual({
      error: "Public aggregate metrics are unavailable from this connector",
    });
  });

  it("halts further metric API calls on HTTP 429 and preserves Retry-After", async () => {
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [
              { id: "page-one", access_token: "page-token-one" },
              { id: "page-two", access_token: "page-token-two" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "rate limited" }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "60" },
        }),
      );
    const { syncPlatformData } = await import("../socialSyncService.js");
    const result = await syncPlatformData("admin-user", "instagram", {
      persistProfile: false,
    });

    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(result.instagram).toEqual({
      providerReadSucceeded: false,
      awarenessMetrics: {},
      providerStatus: 429,
      retryAfterMs: 60_000,
    });
  });

  it("does not start an official API request after collection consent is withdrawn", async () => {
    const { syncPlatformData } = await import("../socialSyncService.js");
    const result = await syncPlatformData("admin-user", "twitter", {
      persistProfile: false,
      consentCheck: async () => false,
    });

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(result.twitter).toMatchObject({
      providerReadSucceeded: false,
      awarenessMetrics: {},
    });
  });
});
