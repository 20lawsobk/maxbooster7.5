import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  generate: vi.fn(),
}));

vi.mock("../maxcoreClient.js", () => ({
  MaxCoreAIClient: { generate: mocks.generate },
}));

import { aiHelpDeskService } from "../aiHelpDeskService";

describe("aiHelpDeskService.processMessage", () => {
  beforeEach(() => {
    mocks.generate.mockReset();
  });

  it("answers a known category from the local knowledge base without MaxCore", async () => {
    const response = await aiHelpDeskService.processMessage(
      "help-known-1",
      "How do I distribute my music?",
    );

    expect(response.message).toContain("Distribution tab");
    expect(response.category).toBe("distribution");
    expect(response.suggestedActions?.length).toBeGreaterThan(0);
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("falls back to the local answer when MaxCore is unavailable", async () => {
    mocks.generate.mockRejectedValue(new Error("MaxCore offline"));

    const response = await aiHelpDeskService.processMessage(
      "help-unknown-1",
      "Can I use this on Mars?",
    );

    expect(response.message).toContain("What would you like to know more about?");
    expect(response.message.trim().length).toBeGreaterThan(0);
  });

  it("uses MaxCore only to rephrase an unknown answer", async () => {
    mocks.generate.mockResolvedValue({
      text: "Here is a short rephrased support answer.",
      source: "ai_model",
    });

    const response = await aiHelpDeskService.processMessage(
      "help-unknown-2",
      "Can I use this on Mars?",
    );

    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(mocks.generate.mock.calls[0]?.[0]).toBe("/api/generate/text");
    expect(response.message).toBe("Here is a short rephrased support answer.");
  });

  it("keeps its own answer when MaxCore only composed a post about the topic", async () => {
    mocks.generate.mockResolvedValue({
      text: "Mars — a helpful point of view. Made for listeners.",
      source: "live_awareness",
    });
    const response = await aiHelpDeskService.processMessage("help-unknown-3", "Can I use this on Venus?");
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(response.message).not.toContain("point of view");
    expect(response.message.trim().length).toBeGreaterThan(0);
  });

  it("keeps needsHumanSupport on a problem report even when words match a category", async () => {
    const response = await aiHelpDeskService.processMessage(
      "help-problem-1",
      "My upload is not working and I see an error",
    );

    expect(response.needsHumanSupport).toBe(true);
    expect(response.message).toContain("sorry to hear");
    expect(mocks.generate).not.toHaveBeenCalled();
  });
});
