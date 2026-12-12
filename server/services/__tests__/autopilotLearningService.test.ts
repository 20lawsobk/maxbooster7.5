import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class MockMaxCoreControlError extends Error {
    constructor(
      message: string,
      readonly status = 503,
      readonly details?: unknown,
    ) {
      super(message);
      this.name = "MaxCoreControlError";
    }
  }

  return {
    queryLimit: vi.fn(),
    insertReturning: vi.fn(),
    maxCoreRequest: vi.fn(),
    pushTrainingFeedback: vi.fn(),
    recordPocketPerformance: vi.fn(),
    MockMaxCoreControlError,
  };
});

vi.mock("../../db.js", () => ({
  db: {
    select: () => {
      const query: any = {
        from: () => query,
        where: () => query,
        orderBy: () => query,
        limit: mocks.queryLimit,
        then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
          Promise.resolve([{ count: 1 }]).then(resolve, reject),
      };
      return query;
    },
    insert: () => ({
      values: () => ({ returning: mocks.insertReturning }),
    }),
  },
}));
vi.mock("@shared/schema", () => ({
  autopilotLearningData: { userId: {}, createdAt: {} },
  autopilotInsights: {},
}));
vi.mock("drizzle-orm", () => ({
  eq: vi.fn(),
  and: vi.fn(),
  desc: vi.fn(),
  gte: vi.fn(),
  sql: vi.fn(),
  avg: vi.fn(),
  count: vi.fn(),
}));
vi.mock("../../logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn() },
}));
vi.mock("../maxcoreSync.js", () => ({
  pushTrainingFeedback: mocks.pushTrainingFeedback,
}));
vi.mock("../maxcoreControlTransport.js", () => ({
  MaxCoreControlError: mocks.MockMaxCoreControlError,
  maxCoreControlTransport: { request: mocks.maxCoreRequest },
}));
vi.mock("../userPocketDimensionService.js", () => ({
  userPocketService: {
    recordPerformance: mocks.recordPocketPerformance,
  },
}));

import { autopilotLearningService } from "../autopilotLearningService.js";

describe("autopilot learning MaxCore integration", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.queryLimit.mockResolvedValue([]);
    mocks.insertReturning.mockResolvedValue([{ id: "learning-record-1" }]);
    mocks.pushTrainingFeedback.mockResolvedValue(undefined);
    mocks.recordPocketPerformance.mockResolvedValue(undefined);
  });

  it("forwards measured user history and optional context to MaxCore autopilot", async () => {
    const createdAt = new Date("2026-09-29T15:00:00.000Z");
    mocks.queryLimit.mockResolvedValue([
      {
        platform: "tiktok",
        contentType: "video",
        hookType: "story",
        engagementRate: 4.2,
        createdAt,
      },
    ]);
    mocks.maxCoreRequest.mockResolvedValue({
      success: true,
      model_powered: true,
      analysis: {
        avg_engagement_rate: 4.2,
        top_style_tags: ["story"],
        best_content_type: "video",
        data_points: 1,
      },
      recommendations: {
        next_topics: [
          {
            topic: "Studio process",
            hook: "A look behind the track",
            cta: "Watch the process",
            source: "model",
          },
        ],
        best_posting_times: ["18:00"],
        content_type: "video",
        style_focus: ["story"],
      },
    });

    const result = await autopilotLearningService.getRecommendations(
      "creator-1",
      {
        platform: "tiktok",
        contentType: "video",
        extraContext: { mood: "reflective" },
      },
    );

    expect(mocks.maxCoreRequest).toHaveBeenCalledWith(
      "/api/platform/social/autopilot",
      {
        method: "POST",
        authScope: "generation",
        userId: "creator-1",
        timeoutMs: 600_000,
        body: {
          user_id: "creator-1",
          platform: "tiktok",
          target_metric: "engagement",
          recent_posts: [
            {
              content_type: "video",
              style_tags: ["story"],
              engagement_rate: 4.2,
              posted_at: createdAt,
            },
          ],
          content_themes: ["video"],
          extra_context: '{"mood":"reflective"}',
        },
      },
    );
    expect(result).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "content",
          title: "Studio process",
          description: "A look behind the track",
          data: expect.objectContaining({ source: "maxcore" }),
        }),
      ]),
    );
  });

  it("rejects unpowered MaxCore recommendations instead of presenting them as model output", async () => {
    mocks.queryLimit.mockResolvedValue([]);
    mocks.maxCoreRequest.mockResolvedValue({
      success: true,
      model_powered: false,
      analysis: {
        avg_engagement_rate: 0,
        top_style_tags: [],
        best_content_type: "post",
        data_points: 0,
      },
      recommendations: {
        next_topics: [{ topic: "Default", hook: "Default", source: "model" }],
        best_posting_times: [],
      },
    });

    await expect(
      autopilotLearningService.getRecommendations("creator-1"),
    ).rejects.toMatchObject({
      name: "MaxCoreControlError",
      status: 503,
    });
  });

  it("sends measured social outcomes to the matching user's MaxCore curriculum", async () => {
    await autopilotLearningService.recordPerformance(
      "admin-owner",
      {
        platform: "instagram",
        contentType: "video",
        hookType: "story",
        contentText: "A verified published post",
        postId: "post-123",
        generationId: "f0d0be3f-9e56-4c21-89c8-352f15f76710",
      },
      { impressions: 100, likes: 5 },
    );

    await vi.waitFor(() =>
      expect(mocks.pushTrainingFeedback).toHaveBeenCalledWith(
        expect.objectContaining({
          user_id: "admin-owner",
          feedback_id: "learning-record-1",
          platform: "instagram",
          content_type: "video",
          hook_type: "story",
          engagement_rate: 5,
          trigger: "measured_autopilot_outcome",
        }),
      ),
    );
    expect(mocks.recordPocketPerformance).toHaveBeenCalledWith(
      "admin-owner",
      expect.objectContaining({
        generationId: "f0d0be3f-9e56-4c21-89c8-352f15f76710",
        platform: "instagram",
        source: "user_submitted",
        metrics: expect.objectContaining({ impressions: 100, engagementRate: 5 }),
      }),
    );
  });

  it("does not send an unmeasured publish as a training outcome", async () => {
    await autopilotLearningService.recordPerformance(
      "creator-1",
      { platform: "tiktok", contentType: "text" },
      {
        impressions: 0,
        likes: 0,
        comments: 0,
        shares: 0,
        clicks: 0,
        saves: 0,
        reach: 0,
      },
    );

    expect(mocks.pushTrainingFeedback).not.toHaveBeenCalled();
  });

  it("records a measured low-engagement result without ranking it as a winner", async () => {
    await autopilotLearningService.recordPerformance(
      "creator-1",
      { platform: "tiktok", contentType: "text" },
      { impressions: 100, likes: 1 },
    );

    await vi.waitFor(() =>
      expect(mocks.pushTrainingFeedback).toHaveBeenCalledTimes(1),
    );
    const payload = mocks.pushTrainingFeedback.mock.calls[0]![0];
    expect(payload.engagement_rate).toBe(1);
    expect(payload.media).toBeUndefined();
  });

  it("sends one standalone media outcome on the owner curriculum path", async () => {
    const sent = await autopilotLearningService.recordMediaPerformance(
      "admin-owner",
      { modality: "image", assetId: "img-1", styleTags: ["cover"] },
      { impressions: 100, likes: 5 },
      { platform: "tiktok", curriculumHint: "reinforce_media_style" },
    );

    expect(sent).toBe(true);
    expect(mocks.pushTrainingFeedback).toHaveBeenCalledWith({
      user_id: "admin-owner",
      source: "media_performance",
      trigger: "measured_media_outcome",
      engagement_rate: 5,
      platform: "tiktok",
      content_type: "image_asset",
      hook_type: "unknown",
      media_type: "image",
      curriculum_hint: "reinforce_media_style",
      dispatched_at: expect.any(String),
      modality: "image",
      primary: false,
      media: [
        {
          modality: "image",
          engagement_rate: 5,
          asset_id: "img-1",
          style_tags: ["cover"],
        },
      ],
    });
  });

  it("records a low media outcome instead of leaving it out", async () => {
    const sent = await autopilotLearningService.recordMediaPerformance(
      "creator-1",
      { modality: "audio" },
      { impressions: 100, likes: 1 },
    );

    expect(sent).toBe(true);
    expect(mocks.pushTrainingFeedback).toHaveBeenCalledWith(
      expect.objectContaining({
        engagement_rate: 1,
        primary: false,
        media: [{ modality: "audio", engagement_rate: 1 }],
      }),
    );
  });

  it("records an explicitly measured media rate even without counters", async () => {
    const sent = await autopilotLearningService.recordMediaPerformance(
      "creator-1",
      { modality: "video", engagementRate: 9 },
      { likes: 50 },
    );

    expect(sent).toBe(true);
    expect(mocks.pushTrainingFeedback).toHaveBeenCalledWith(
      expect.objectContaining({ engagement_rate: 9, modality: "video" }),
    );
  });

  it("skips a media outcome with neither a rate nor measured exposure", async () => {
    const sent = await autopilotLearningService.recordMediaPerformance(
      "creator-1",
      { modality: "video" },
      {},
    );

    expect(sent).toBe(false);
    expect(mocks.pushTrainingFeedback).not.toHaveBeenCalled();
  });

  it("reports an unacknowledged media push as not sent instead of throwing", async () => {
    mocks.pushTrainingFeedback.mockRejectedValue(
      new Error("MaxCore did not acknowledge curriculum storage"),
    );

    const sent = await autopilotLearningService.recordMediaPerformance(
      "creator-1",
      { modality: "video" },
      { impressions: 100, likes: 8 },
    );

    expect(sent).toBe(false);
  });

  it("sends every attached media row in batches of three", async () => {
    await autopilotLearningService.recordPerformance(
      "admin-owner",
      {
        platform: "instagram",
        contentType: "post",
        hookType: "story",
        mediaType: "video",
        media: [
          { modality: "image", assetId: "img-1", engagementRate: 4.2 },
          { modality: "audio", assetId: "aud-low", engagementRate: 0.5 },
          { modality: "video", scriptId: "vid-1", engagementRate: 8 },
          { modality: "image", assetId: "img-2", engagementRate: 5 },
          { modality: "audio", assetId: "aud-2", engagementRate: 6 },
        ],
      },
      { impressions: 100, likes: 6 },
    );

    await vi.waitFor(() =>
      expect(mocks.pushTrainingFeedback).toHaveBeenCalledTimes(2),
    );
    const first = mocks.pushTrainingFeedback.mock.calls[0]![0];
    expect(first.media).toEqual([
      { modality: "image", engagement_rate: 4.2, asset_id: "img-1" },
      { modality: "audio", engagement_rate: 0.5, asset_id: "aud-low" },
      { modality: "video", engagement_rate: 8, script_id: "vid-1" },
    ]);
    expect(first.modality).toBe("image");
    expect(first.content_type).toBe("post");
    expect(first.primary).toBeUndefined();

    const second = mocks.pushTrainingFeedback.mock.calls[1]![0];
    expect(second.media).toEqual([
      { modality: "image", engagement_rate: 5, asset_id: "img-2" },
      { modality: "audio", engagement_rate: 6, asset_id: "aud-2" },
    ]);
    expect(second.primary).toBe(false);
    expect(second.feedback_id).toBe("learning-record-1");
  });

  it("sends a low attached asset instead of leaving it out", async () => {
    await autopilotLearningService.recordPerformance(
      "admin-owner",
      {
        platform: "instagram",
        contentType: "post",
        media: [{ modality: "video", engagementRate: 1 }],
      },
      { impressions: 100, likes: 6 },
    );

    await vi.waitFor(() =>
      expect(mocks.pushTrainingFeedback).toHaveBeenCalledTimes(1),
    );
    const payload = mocks.pushTrainingFeedback.mock.calls[0]![0];
    expect(payload.media).toEqual([
      { modality: "video", engagement_rate: 1 },
    ]);
    expect(payload.modality).toBe("video");
    expect(payload.content_type).toBe("post");
  });

  it("keeps sending later batches when one batch fails", async () => {
    mocks.pushTrainingFeedback
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("storage unavailable"))
      .mockResolvedValueOnce(undefined);

    await autopilotLearningService.recordPerformance(
      "admin-owner",
      {
        platform: "instagram",
        contentType: "post",
        media: Array.from({ length: 7 }, (_, index) => ({
          modality: "image" as const,
          assetId: `img-${index}`,
          engagementRate: 4,
        })),
      },
      { impressions: 100, likes: 6 },
    );

    await vi.waitFor(() =>
      expect(mocks.pushTrainingFeedback).toHaveBeenCalledTimes(3),
    );
    expect(
      mocks.pushTrainingFeedback.mock.calls.map(
        ([payload]) => payload.media?.length,
      ),
    ).toEqual([3, 3, 1]);
  });

  it("does not invent a percentage when exposure counts are missing", () => {
    expect(
      autopilotLearningService.calculateEngagementScore({
        likes: 30,
        comments: 8,
      }),
    ).toBe(0);
  });
});