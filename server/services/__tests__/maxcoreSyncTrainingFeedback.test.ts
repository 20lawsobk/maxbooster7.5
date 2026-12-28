import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getMaxcoreOrigin: vi.fn(() => "https://maxcore.test"),
  getMaxcoreGenerationKey: vi.fn(() => "generation-secret"),
  getMaxcoreAdminHeaders: vi.fn(() => ({})),
  isPdimConfigured: vi.fn(() => false),
  getPdimClient: vi.fn(),
}));

vi.mock("../maxcoreConnector.js", () => ({
  getMaxcoreOrigin: mocks.getMaxcoreOrigin,
  getMaxcoreGenerationKey: mocks.getMaxcoreGenerationKey,
  getMaxcoreAdminHeaders: mocks.getMaxcoreAdminHeaders,
}));
vi.mock("../../lib/pdimClient.js", () => ({
  getPdimClient: mocks.getPdimClient,
  isPdimConfigured: mocks.isPdimConfigured,
}));
vi.mock("../../logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import {
  pushTrainingFeedback,
  replayPendingTrainingFeedback,
} from "../maxcoreSync.js";
import { OUTPUT_MODALITIES } from "@shared/types/multimodalGeneration.js";

const basePayload = (
  overrides: Partial<Parameters<typeof pushTrainingFeedback>[0]> = {},
): Parameters<typeof pushTrainingFeedback>[0] => ({
  user_id: "admin-owner",
  source: "media_performance",
  trigger: "measured_media_outcome",
  engagement_rate: 5,
  platform: "instagram",
  content_type: "image_asset",
  hook_type: "unknown",
  media_type: "image",
  curriculum_hint: "reinforce_high_engagement_media",
  dispatched_at: "2026-11-17T12:00:00.000Z",
  ...overrides,
});

describe("MaxCore autopilot training feedback transport", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getMaxcoreOrigin.mockReturnValue("https://maxcore.test");
    mocks.getMaxcoreGenerationKey.mockReturnValue("generation-secret");
    mocks.getMaxcoreAdminHeaders.mockReturnValue({});
    mocks.isPdimConfigured.mockReturnValue(false);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          curriculum: "recorded",
          user_id: "admin-owner",
        }),
      }),
    );
  });

  afterEach(() => {
    vi.stubGlobal("fetch", originalFetch);
  });

  it("sends the account identity and measured performance to MaxCore", async () => {
    await pushTrainingFeedback({
      user_id: "admin-owner",
      feedback_id: "learning-row-1",
      source: "autopilot_performance",
      trigger: "measured_autopilot_outcome",
      engagement_rate: 5,
      platform: "instagram",
      content_type: "advertising_campaign_post",
      hook_type: "story",
      media_type: "video",
      curriculum_hint: "reinforce_high_engagement_style",
      dispatched_at: "2026-11-17T12:00:00.000Z",
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(url).toBe("https://maxcore.test/api/train/feedback");
    expect(JSON.parse(String(init?.body))).toEqual(
      expect.objectContaining({
        user_id: "admin-owner",
        feedback_id: "learning-row-1",
        engagement_rate: 5,
        platform: "instagram",
        content_type: "advertising_campaign_post",
      }),
    );
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer generation-secret",
    );
    expect(mocks.getPdimClient).not.toHaveBeenCalled();
  });

  it("rejects ownerless training signals instead of making them global", async () => {
    await expect(
      pushTrainingFeedback({
        user_id: "",
        source: "autopilot_performance",
        trigger: "measured_autopilot_outcome",
        engagement_rate: 0,
        platform: "instagram",
        content_type: "post",
        hook_type: "unknown",
        media_type: "unknown",
        curriculum_hint: "",
        dispatched_at: "2026-11-17T12:00:00.000Z",
      }),
    ).rejects.toThrow("requires an owner user_id");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("carries image, audio, and video outcomes through the same path", async () => {
    await pushTrainingFeedback({
      user_id: "admin-owner",
      feedback_id: "learning-row-media",
      source: "media_performance",
      trigger: "measured_media_outcome",
      engagement_rate: 6.5,
      platform: "instagram",
      content_type: "advertising_campaign_post",
      hook_type: "story",
      media_type: "video",
      curriculum_hint: "reinforce_high_engagement_media",
      dispatched_at: "2026-11-17T12:00:00.000Z",
      modality: "video",
      primary: false,
      media: [
        {
          modality: "image",
          engagement_rate: 4.2,
          asset_id: "img-1",
          style_tags: ["cover", "neon"],
        },
        { modality: "audio", engagement_rate: 6.5, asset_id: "aud-1" },
        {
          modality: "video",
          engagement_rate: 8,
          script_id: "vid-script-1",
          style_tags: ["hook"],
        },
      ],
    });

    const body = JSON.parse(
      String(vi.mocked(fetch).mock.calls[0]![1]?.body),
    );
    expect(body.modality).toBe("video");
    expect(body.primary).toBe(false);
    expect(body.media).toEqual([
      {
        modality: "image",
        engagement_rate: 4.2,
        asset_id: "img-1",
        style_tags: ["cover", "neon"],
      },
      { modality: "audio", engagement_rate: 6.5, asset_id: "aud-1" },
      {
        modality: "video",
        engagement_rate: 8,
        script_id: "vid-script-1",
        style_tags: ["hook"],
      },
    ]);
  });

  it("accepts each canonical top-level output modality", async () => {
    for (const modality of OUTPUT_MODALITIES) {
      await pushTrainingFeedback(basePayload({ modality }));
    }

    const bodies = vi.mocked(fetch).mock.calls.map(([, init]) =>
      JSON.parse(String(init?.body)),
    );
    expect(bodies.map((body) => body.modality)).toEqual(OUTPUT_MODALITIES);
  });

  it("rejects an invalid media outcome before transport", async () => {
    await expect(
      pushTrainingFeedback({
        user_id: "admin-owner",
        source: "media_performance",
        trigger: "measured_media_outcome",
        engagement_rate: 5,
        platform: "instagram",
        content_type: "image_asset",
        hook_type: "unknown",
        media_type: "image",
        curriculum_hint: "reinforce_high_engagement_media",
        dispatched_at: "2026-11-17T12:00:00.000Z",
        media: [{ modality: "image", engagement_rate: -1 }],
      }),
    ).rejects.toThrow("engagement_rate");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a media-only signal without media entries before transport", async () => {
    await expect(
      pushTrainingFeedback(basePayload({ primary: false, media: [] })),
    ).rejects.toThrow("requires at least one media entry");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a null or missing media rate instead of treating it as zero", async () => {
    await expect(
      pushTrainingFeedback(
        basePayload({
          media: [
            { modality: "image", engagement_rate: null } as unknown as {
              modality: "image";
              engagement_rate: number;
            },
          ],
        }),
      ),
    ).rejects.toThrow("measured number");
    await expect(
      pushTrainingFeedback(
        basePayload({
          media: [{ modality: "audio" } as unknown as {
            modality: "audio";
            engagement_rate: number;
          }],
        }),
      ),
    ).rejects.toThrow("measured number");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects media rates above the measured range", async () => {
    await expect(
      pushTrainingFeedback(
        basePayload({
          media: [{ modality: "video", engagement_rate: 10_000.01 }],
        }),
      ),
    ).rejects.toThrow("0..10000");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects more than three media entries before transport", async () => {
    await expect(
      pushTrainingFeedback(
        basePayload({
          media: [
            { modality: "image", engagement_rate: 4 },
            { modality: "audio", engagement_rate: 5 },
            { modality: "video", engagement_rate: 6 },
            { modality: "image", engagement_rate: 7 },
          ],
        }),
      ),
    ).rejects.toThrow("at most 3 entries");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects malformed media entries before transport", async () => {
    await expect(
      pushTrainingFeedback(
        basePayload({ media: [null] as unknown as [] }),
      ),
    ).rejects.toThrow("must be an object");
    await expect(
      pushTrainingFeedback(
        basePayload({
          media: [{ modality: "text", engagement_rate: 4 } as never],
        }),
      ),
    ).rejects.toThrow("image, audio, or video");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects an unknown top-level modality before transport", async () => {
    await expect(
      pushTrainingFeedback(basePayload({ modality: "podcast" as never })),
    ).rejects.toThrow("must be text, image, audio, or video");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a non-numeric top-level rate before transport", async () => {
    await expect(
      pushTrainingFeedback(
        basePayload({ engagement_rate: "5" as unknown as number }),
      ),
    ).rejects.toThrow("measured number");
    await expect(
      pushTrainingFeedback(
        basePayload({ engagement_rate: Number.NaN }),
      ),
    ).rejects.toThrow("measured number");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("accepts the boundary media rates 0 and 10000", async () => {
    await pushTrainingFeedback(
      basePayload({
        media: [
          { modality: "image", engagement_rate: 0 },
          { modality: "video", engagement_rate: 10_000 },
        ],
      }),
    );

    const body = JSON.parse(
      String(vi.mocked(fetch).mock.calls[0]![1]?.body),
    );
    expect(body.media.map((entry: { engagement_rate: number }) => entry.engagement_rate)).toEqual([
      0, 10_000,
    ]);
  });

  it("cleans media provenance and style tags before transport", async () => {
    await pushTrainingFeedback(
      basePayload({
        media: [
          {
            modality: "audio",
            engagement_rate: 6,
            asset_id: "  aud-1  ",
            script_id: "   ",
            style_tags: [
              "  trap  ",
              7,
              "   ",
              "x".repeat(100),
            ] as unknown as string[],
          },
        ],
      }),
    );

    const body = JSON.parse(
      String(vi.mocked(fetch).mock.calls[0]![1]?.body),
    );
    expect(body.media[0]).toEqual({
      modality: "audio",
      engagement_rate: 6,
      asset_id: "aud-1",
      style_tags: ["trap", "x".repeat(64)],
    });
  });

  it("rejects ownerless media signals before transport", async () => {
    await expect(
      pushTrainingFeedback(
        basePayload({
          user_id: "  ",
          media: [{ modality: "video", engagement_rate: 8 }],
        }),
      ),
    ).rejects.toThrow("requires an owner user_id");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps media rows in the pending PDIM queue when storage is not acknowledged", async () => {
    const rpush = vi.fn().mockResolvedValue(1);
    mocks.isPdimConfigured.mockReturnValue(true);
    mocks.getPdimClient.mockReturnValue({ rpush });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          curriculum: "not_recorded_ownerless",
          user_id: null,
        }),
      }),
    );

    await expect(
      pushTrainingFeedback(
        basePayload({
          primary: false,
          media: [
            { modality: "image", engagement_rate: 4.2, asset_id: "img-1" },
            { modality: "video", engagement_rate: 8, script_id: "vid-1" },
          ],
        }),
      ),
    ).rejects.toThrow("remains pending in PDIM");

    expect(rpush).toHaveBeenCalledTimes(1);
    const [queueKey, queued] = rpush.mock.calls[0]!;
    expect(queueKey).toBe("mbs:training:feedback");
    expect(JSON.parse(String(queued))).toEqual(
      expect.objectContaining({
        media: [
          { modality: "image", engagement_rate: 4.2, asset_id: "img-1" },
          { modality: "video", engagement_rate: 8, script_id: "vid-1" },
        ],
        primary: false,
      }),
    );
  });

  it("does not call an HTTP 200 an accepted training signal without curriculum acknowledgment", async () => {
    const rpush = vi.fn().mockResolvedValue(1);
    mocks.isPdimConfigured.mockReturnValue(true);
    mocks.getPdimClient.mockReturnValue({ rpush });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          curriculum: "not_recorded_ownerless",
          user_id: null,
        }),
      }),
    );

    await expect(
      pushTrainingFeedback({
        user_id: "admin-owner",
        source: "autopilot_performance",
        trigger: "measured_autopilot_outcome",
        engagement_rate: 5,
        platform: "instagram",
        content_type: "social_post",
        hook_type: "story",
        media_type: "video",
        curriculum_hint: "reinforce_high_engagement_style",
        dispatched_at: "2026-11-17T12:00:00.000Z",
      }),
    ).rejects.toThrow("remains pending in PDIM");
    expect(rpush).toHaveBeenCalledTimes(1);
  });

  it("replays and removes an acknowledged pending entry", async () => {
    const raw = JSON.stringify({ ...basePayload(), ts: 1 });
    const lrange = vi.fn().mockResolvedValue([raw]);
    const lrem = vi.fn().mockResolvedValue(1);
    mocks.isPdimConfigured.mockReturnValue(true);
    mocks.getPdimClient.mockReturnValue({ lrange, lrem });

    await expect(replayPendingTrainingFeedback()).resolves.toBe(1);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(lrange).toHaveBeenCalledWith("mbs:training:feedback", 0, 24);
    expect(lrem).toHaveBeenCalledWith("mbs:training:feedback", 1, raw);
  });

  it("keeps a pending entry when MaxCore does not acknowledge storage", async () => {
    const raw = JSON.stringify(basePayload());
    const lrange = vi.fn().mockResolvedValue([raw]);
    const lrem = vi.fn();
    mocks.isPdimConfigured.mockReturnValue(true);
    mocks.getPdimClient.mockReturnValue({ lrange, lrem });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          curriculum: "not_recorded_ownerless",
          user_id: null,
        }),
      }),
    );

    await expect(replayPendingTrainingFeedback()).resolves.toBe(0);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(lrem).not.toHaveBeenCalled();
  });

  it("sets unusable entries aside so the ones behind them still arrive", async () => {
    const raw = JSON.stringify(basePayload());
    const ownerless = JSON.stringify({ ...basePayload(), user_id: "" });
    const lrange = vi.fn().mockResolvedValue(["{broken", ownerless, raw]);
    const [lrem, rpush, ltrim] = [vi.fn(), vi.fn(), vi.fn()].map((mock) => mock.mockResolvedValue(1));
    mocks.isPdimConfigured.mockReturnValue(true);
    mocks.getPdimClient.mockReturnValue({ lrange, lrem, rpush, ltrim });

    await expect(replayPendingTrainingFeedback()).resolves.toBe(1);

    expect(rpush.mock.calls).toEqual([
      ["mbs:training:feedback:rejected", "{broken"],
      ["mbs:training:feedback:rejected", ownerless],
    ]);
    expect(lrem.mock.calls.map(([, , entry]) => entry)).toEqual(["{broken", ownerless, raw]);
  });

  it("runs one replay at a time", async () => {
    const raw = JSON.stringify(basePayload());
    let release: (entries: string[]) => void = () => undefined;
    const gate = new Promise<string[]>((resolve) => {
      release = resolve;
    });
    const lrange = vi.fn().mockReturnValue(gate);
    const lrem = vi.fn().mockResolvedValue(1);
    mocks.isPdimConfigured.mockReturnValue(true);
    mocks.getPdimClient.mockReturnValue({ lrange, lrem });

    const first = replayPendingTrainingFeedback();
    const second = replayPendingTrainingFeedback();
    release([raw]);

    await expect(Promise.all([first, second])).resolves.toEqual([1, 1]);
    expect(lrange).toHaveBeenCalledTimes(1);
    expect(lrem).toHaveBeenCalledTimes(1);
  });

  it("does not replay when PDIM is not configured", async () => {
    mocks.isPdimConfigured.mockReturnValue(false);

    await expect(replayPendingTrainingFeedback()).resolves.toBe(0);
    expect(mocks.getPdimClient).not.toHaveBeenCalled();
  });
});
