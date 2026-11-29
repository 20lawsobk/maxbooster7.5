import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  searchCognitiveGraphContext: vi.fn(),
  searchUserProjects: vi.fn(),
  getPerformanceHistory: vi.fn(),
}));

vi.mock("../maxcoreCognitiveService.js", () => ({
  searchCognitiveGraphContext: mocks.searchCognitiveGraphContext,
  searchUserProjects: mocks.searchUserProjects,
}));

vi.mock("../userPocketDimensionService.js", () => ({
  userPocketService: {
    getPerformanceHistory: mocks.getPerformanceHistory,
  },
}));

import { prepareCognitiveGenerationRequest } from "../cognitiveGenerationContext.js";

describe("cognitive generation context personal learning", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.searchCognitiveGraphContext.mockResolvedValue({ matches: [] });
    mocks.searchUserProjects.mockResolvedValue([]);
  });

  it("adds only the authenticated owner's measured platform patterns", async () => {
    mocks.getPerformanceHistory.mockImplementation(async (userId: string) => {
      if (userId === "owner-1") {
        return [
          { platform: "instagram", hookType: "question", metrics: { engagementRate: 10 } },
          { platform: "instagram", hookType: "question", metrics: { engagementRate: 10 } },
          { platform: "instagram", hookType: "story", metrics: { engagementRate: 5 } },
          { platform: "instagram", hookType: "story", metrics: { engagementRate: 5 } },
          { platform: "tiktok", hookType: "viral", metrics: { engagementRate: 99 } },
        ];
      }
      return [
        { platform: "instagram", hookType: "other-owner-only", metrics: { engagementRate: 50 } },
        { platform: "instagram", hookType: "other-owner-only", metrics: { engagementRate: 50 } },
      ];
    });

    const first = await prepareCognitiveGenerationRequest(
      { topic: "New release", platform: "instagram" },
      "owner-1",
    );
    const second = await prepareCognitiveGenerationRequest(
      { topic: "New release", platform: "instagram" },
      "owner-2",
    );

    expect(first.extra_context).toContain("question");
    expect(first.extra_context).not.toContain("viral");
    expect(first.maxbooster_cognitive_context.personalPerformance).toMatchObject({
      status: "available",
      platform: "instagram",
      source: "owner_pdim",
    });
    expect(second.extra_context).toContain("other-owner-only");
    expect(second.extra_context).not.toContain("question");
    expect(mocks.getPerformanceHistory).toHaveBeenNthCalledWith(1, "owner-1", 200);
    expect(mocks.getPerformanceHistory).toHaveBeenNthCalledWith(2, "owner-2", 200);
  });

  it("does not infer a pattern from a single outcome", async () => {
    mocks.getPerformanceHistory.mockResolvedValue([
      { platform: "x", hookType: "question", metrics: { engagementRate: 10 } },
    ]);

    const result = await prepareCognitiveGenerationRequest(
      { topic: "A topic", platform: "x" },
      "owner-1",
    );

    expect(result.extra_context).toBeUndefined();
    expect(result.maxbooster_cognitive_context.personalPerformance).toMatchObject({
      status: "empty",
      sampleCount: 1,
    });
  });

  it("keeps unavailable distinct when the owner's pocket history cannot be read", async () => {
    mocks.getPerformanceHistory.mockRejectedValue(new Error("PDIM storage offline"));

    const result = await prepareCognitiveGenerationRequest(
      { topic: "A topic", platform: "instagram" },
      "owner-1",
    );

    expect(result.extra_context).toBeUndefined();
    expect(result.maxbooster_cognitive_context.personalPerformance).toMatchObject({
      status: "unavailable",
      platform: "instagram",
      sampleCount: 0,
      hookWeights: {},
      source: "owner_pdim",
    });
    expect(mocks.getPerformanceHistory).toHaveBeenCalledWith("owner-1", 200);
  });
});
