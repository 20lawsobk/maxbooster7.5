import { beforeEach, describe, expect, it, vi } from "vitest";

const pocket = vi.hoisted(() => ({
  recordGeneration: vi.fn(),
  updateGeneration: vi.fn(),
  updateGenerationByOutputRef: vi.fn(),
}));

vi.mock("../userPocketDimensionService.js", () => ({
  userPocketService: pocket,
}));

import {
  beginGenerationRequest,
  captureGenerationPoll,
  captureGenerationResponse,
} from "../generationLearningCapture.js";

describe("generation learning capture", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    pocket.recordGeneration.mockResolvedValue("generation-1");
    pocket.updateGeneration.mockResolvedValue(true);
    pocket.updateGenerationByOutputRef.mockResolvedValue(true);
  });

  it("stores a bounded, credential-free request in the owner account before dispatch", async () => {
    const id = await beginGenerationRequest(
      "owner-1",
      "/api/generate/text",
      {
        topic: "A launch",
        platform: "instagram",
        user_id: "spoofed-owner",
        api_key: "do-not-save",
        awareness: { trend: "observed" },
      },
    );
    expect(id).toBe("generation-1");
    expect(pocket.recordGeneration).toHaveBeenCalledWith(
      "owner-1",
      expect.objectContaining({
        type: "text",
        status: "queued",
        request: expect.objectContaining({ topic: "A launch", platform: "instagram" }),
      }),
    );
    const saved = pocket.recordGeneration.mock.calls[0][1];
    expect(JSON.stringify(saved)).not.toContain("spoofed-owner");
    expect(JSON.stringify(saved)).not.toContain("do-not-save");
  });

  it("derives the modality for multimodal requests from constraints", async () => {
    await beginGenerationRequest("owner-1", "/api/multimodal/generate", {
      input: { payload: "idea" },
      constraints: { outputModality: "video" },
    });
    expect(pocket.recordGeneration).toHaveBeenCalledWith(
      "owner-1",
      expect.objectContaining({ type: "video", status: "queued" }),
    );
  });

  it("stores generated text in the authenticated owner's PDIM pocket", async () => {
    const response = await captureGenerationResponse(
      "owner-1",
      "/api/generate/text",
      { topic: "A safe topic", platform: "instagram" },
      { text: "Generated copy", status: "completed" },
    );

    expect(pocket.recordGeneration).toHaveBeenCalledWith(
      "owner-1",
      expect.objectContaining({
        type: "text",
        prompt: "A safe topic",
        platform: "instagram",
        outputText: "Generated copy",
        status: "completed",
      }),
    );
    expect(response).toMatchObject({
      maxbooster_generation_id: expect.any(String),
    });
  });

  it.each([
    ["/api/generate/image", "image"],
    ["/api/generate/audio", "audio"],
    ["/api/platform/daw/generate", "audio"],
    ["/api/video/extend", "video"],
    ["/api/generate/campaign", "text"],
  ] as const)("captures %s as %s", async (endpoint, type) => {
    await captureGenerationResponse(
      "owner-1",
      endpoint,
      { prompt: "A platform-ready idea" },
      { id: `job-${type}`, status: "queued" },
    );

    expect(pocket.recordGeneration).toHaveBeenCalledWith(
      "owner-1",
      expect.objectContaining({ type }),
    );
  });

  it("captures async job IDs without persisting signed media URLs", async () => {
    const response = await captureGenerationResponse(
      "owner-1",
      "/api/generate-video",
      { idea: "A scene", platform: "youtube" },
      { job_id: "job-1", status: "processing", url: "https://cdn.example/video.mp4?token=secret" },
    );

    expect(pocket.recordGeneration).toHaveBeenCalledWith(
      "owner-1",
      expect.objectContaining({
        generationId: "job-1",
        type: "video",
        status: "processing",
        outputRef: "job-1",
      }),
    );
    expect(JSON.stringify(pocket.recordGeneration.mock.calls)).not.toContain("token=secret");
  });

  it("does not record non-generation endpoints or ownerless requests", async () => {
    await captureGenerationResponse(
      "owner-1",
      "/api/platform/social/autopilot",
      { topic: "A topic" },
      { recommendations: [] },
    );
    await captureGenerationResponse(
      undefined,
      "/api/generate/text",
      { topic: "A topic" },
      { text: "Generated" },
    );

    expect(pocket.recordGeneration).not.toHaveBeenCalled();
  });

  it("updates only a terminal audio or video job status", async () => {
    await captureGenerationPoll("owner-1", "/api/video-job/job-1", {
      status: "running",
    });
    expect(pocket.updateGeneration).not.toHaveBeenCalled();

    await captureGenerationPoll("owner-1", "/api/video-job/job-1", {
      status: "done",
      url: "https://cdn.example/video.mp4?token=secret",
    });

    expect(pocket.updateGenerationByOutputRef).toHaveBeenCalledWith(
      "owner-1",
      "job-1",
      expect.objectContaining({
        status: "done",
        outputRef: "/video.mp4",
      }),
    );
    expect(JSON.stringify(pocket.updateGeneration.mock.calls)).not.toContain("token=secret");
  });
});
