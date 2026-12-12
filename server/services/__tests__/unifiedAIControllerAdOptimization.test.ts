import { beforeEach, describe, expect, it, vi } from "vitest";

const infer = vi.hoisted(() => vi.fn());

vi.mock("../maxcoreClient.js", () => ({
  MaxCoreAIClient: { infer },
}));

import { AIUnavailableError } from "../../lib/aiSource.js";
import { unifiedAIController } from "../unifiedAIController.js";

const campaign = {
  id: "camp-1",
  name: "Launch",
  platform: "meta",
  metrics: {
    impressions: 12000,
    engagements: 900,
    clicks: 240,
    conversions: 10,
  },
} as any;

describe("unifiedAIController ad optimization", () => {
  beforeEach(() => {
    infer.mockReset();
  });

  it("scores a campaign through the active MaxCore platform route", async () => {
    infer.mockResolvedValueOnce({
      success: true,
      optimizations: [
        {
          run_id: "camp-1",
          action: "AMPLIFY",
          detail: "Top organic response",
          replacement_hook: null,
        },
      ],
      summary: { amplify: 1 },
    });

    const result = await unifiedAIController.optimizeAd({
      action: "score",
      campaign,
    });

    expect(infer).toHaveBeenCalledWith(
      "/api/platform/ads/optimize",
      expect.objectContaining({
        user_id: campaign.userId,
        platform: "meta",
        campaigns: [
          expect.objectContaining({
            run_id: "camp-1",
            impressions: 12000,
            engagements: 900,
            clicks: 240,
            conversions: 10,
          }),
        ],
      }),
    );
    expect(result).toMatchObject({
      success: true,
      source: "MaxCoreAI",
      data: { action: "AMPLIFY", detail: "Top organic response" },
    });
    expect(result.confidence).toBeUndefined();
  });

  it("fails a spend action instead of returning a synthetic allocation", async () => {
    await expect(
      unifiedAIController.optimizeAd({
        action: "optimize_budget" as any,
        campaign,
      }),
    ).rejects.toBeInstanceOf(AIUnavailableError);
    expect(infer).not.toHaveBeenCalled();
  });

  it("fails when MaxCore returns no optimization decision", async () => {
    infer.mockResolvedValueOnce({ success: true, optimizations: [], summary: {} });

    await expect(
      unifiedAIController.optimizeAd({ action: "score", campaign }),
    ).rejects.toBeInstanceOf(AIUnavailableError);
  });
});
