import { beforeEach, describe, expect, it, vi } from "vitest";

const pocket = vi.hoisted(() => ({
  recordGeneration: vi.fn(),
  updateGeneration: vi.fn(),
  updateGenerationByOutputRef: vi.fn(),
}));
const admission = vi.hoisted(() => ({
  acquire: vi.fn(),
  retain: vi.fn(),
  release: vi.fn(),
}));

vi.mock("../userPocketDimensionService.js", () => ({
  userPocketService: pocket,
}));
vi.mock("../maxcoreClient.js", () => ({
  MaxCoreAIClient: {
    acquireGenerationAdmission: admission.acquire,
    retainGenerationJob: admission.retain,
    releaseGenerationJob: admission.release,
  },
}));

import {
  beginGenerationRequest,
  captureGenerationPoll,
  captureGenerationResponse,
  runAccountOwnedGeneration,
} from "../generationLearningCapture.js";
import type { GenerationIntake } from "../generationLearningCapture.js";
import metadataContract from "../../../external/maxcore/artifacts/ai-training-server/ai_model/generation/metadata_contract.json";

describe("generation learning capture", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    pocket.recordGeneration.mockImplementation(async (_userId, record) => record.generationId);
    pocket.updateGeneration.mockResolvedValue(true);
    pocket.updateGenerationByOutputRef.mockResolvedValue(true);
    admission.acquire.mockResolvedValue(vi.fn());
    admission.retain.mockReset();
    admission.release.mockReset();
    admission.retain.mockReturnValue(true);
    admission.release.mockReturnValue(true);
  });

  it("stores a bounded, credential-free request in the owner account before dispatch", async () => {
    const intake = await beginGenerationRequest(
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
    expect(intake?.generationId).toEqual(expect.any(String));
    expect(intake?.metadata).toMatchObject({
      schema_version: 1,
      request_id: intake?.generationId,
      domain: "social_media",
      modality: "text",
      endpoint: "/api/generate/text",
    });
    expect(pocket.recordGeneration).toHaveBeenCalledWith(
      "owner-1",
      expect.objectContaining({
        type: "text",
        status: "queued",
        request: expect.objectContaining({ topic: "A launch", platform: "instagram" }),
        metadata: expect.objectContaining({
          domain: "social_media",
          intent: "custom_request",
        }),
      }),
    );
    const saved = pocket.recordGeneration.mock.calls[0][1];
    expect(saved.request).not.toHaveProperty("awareness");
    expect(JSON.stringify(saved)).not.toContain("spoofed-owner");
    expect(JSON.stringify(saved)).not.toContain("do-not-save");
  });

  it("persists an account request before fair admission and captures the dispatch result", async () => {
    const order: string[] = [];
    pocket.recordGeneration.mockImplementation(async (_userId, record) => {
      order.push("account");
      return record.generationId;
    });
    admission.acquire.mockImplementation(async () => {
      order.push("admission");
      return vi.fn(() => order.push("release"));
    });
    const dispatch = vi.fn(async (intake: GenerationIntake) => {
      order.push("dispatch");
      expect(intake.metadata.modality).toBe("audio");
      return { status: "ok", audio_url: "/api/audio/job-1" };
    });

    const response = await runAccountOwnedGeneration(
      "owner-1",
      "/api/generate/audio",
      { prompt: "Create a drum loop", duration: 12 },
      dispatch,
    );

    expect(order).toEqual(["account", "admission", "dispatch", "release"]);
    expect(pocket.updateGeneration).toHaveBeenCalledWith(
      "owner-1",
      expect.any(String),
      expect.objectContaining({ status: "completed" }),
    );
    expect(response).toHaveProperty("maxbooster_generation_id");
  });

  it("reuses an owner- and endpoint-scoped account ID for request retries", async () => {
    const request = {
      id: "request-1",
      input: { modality: "text", payload: "A release announcement" },
    };
    const first = await beginGenerationRequest(
      "owner-1",
      "/api/multimodal/generate",
      request,
    );
    const retry = await beginGenerationRequest(
      "owner-1",
      "/api/multimodal/generate",
      request,
    );
    const anotherOwner = await beginGenerationRequest(
      "owner-2",
      "/api/multimodal/generate",
      request,
    );
    const anotherEndpoint = await beginGenerationRequest(
      "owner-1",
      "/api/generate/text",
      request,
    );

    expect(retry?.generationId).toBe(first?.generationId);
    expect(anotherOwner?.generationId).not.toBe(first?.generationId);
    expect(anotherEndpoint?.generationId).not.toBe(first?.generationId);
    const ids = pocket.recordGeneration.mock.calls.map(([, record]) => record.generationId);
    expect(ids[0]).toBe(ids[1]);
  });

  it("does not dispatch when the shared fair-admission queue is full", async () => {
    admission.acquire.mockResolvedValue(null);
    const dispatch = vi.fn();

    await expect(
      runAccountOwnedGeneration(
        "owner-1",
        "/api/generate/image",
        { prompt: "Create cover art" },
        dispatch,
      ),
    ).rejects.toThrow("capacity is temporarily unavailable");

    expect(dispatch).not.toHaveBeenCalled();
    expect(pocket.updateGeneration).toHaveBeenCalledWith(
      "owner-1",
      expect.any(String),
      expect.objectContaining({
        status: "failed",
        failure: "capacity_unavailable",
      }),
    );
  });

  it("holds a permit through an async job and releases it on terminal poll", async () => {
    const release = vi.fn();
    admission.acquire.mockResolvedValue(release);
    const dispatch = vi.fn(async () => ({
      job_id: "audio-job-1",
      status: "processing",
    }));

    await runAccountOwnedGeneration(
      "owner-1",
      "/api/generate/audio",
      { prompt: "A drum loop" },
      dispatch,
    );

    expect(admission.retain).toHaveBeenCalledWith(
      "owner-1",
      "audio-job-1",
      release,
    );
    expect(release).not.toHaveBeenCalled();
    await captureGenerationPoll("owner-1", "/api/audio-job/audio-job-1", {
      status: "done",
      job_id: "audio-job-1",
      audio_url: "/api/audio/audio-job-1",
    });
    expect(admission.release).toHaveBeenCalledWith("owner-1", "audio-job-1");
  });

  it("derives the modality for multimodal requests from constraints", async () => {
    await beginGenerationRequest("owner-1", "/api/multimodal/generate", {
      input: { prompt: "A nested user prompt", payload: "Q".repeat(2048) },
      constraints: { outputModality: "video" },
    });
    expect(pocket.recordGeneration).toHaveBeenCalledWith(
      "owner-1",
      expect.objectContaining({
        type: "video",
        status: "queued",
        prompt: "A nested user prompt",
        request: { input: { prompt: "A nested user prompt" }, constraints: { outputModality: "video" } },
      }),
    );
  });

  it("stores the multimodal input payload in the owner request record", async () => {
    await beginGenerationRequest("owner-1", "/api/multimodal/generate", {
      input: {
        modality: "text",
        payload: "Draft a release announcement for Instagram",
      },
      platforms: ["instagram"],
      constraints: { outputModality: "video" },
    });

    expect(pocket.recordGeneration).toHaveBeenCalledWith(
      "owner-1",
      expect.objectContaining({
        type: "video",
        prompt: "Draft a release announcement for Instagram",
        request: {
          input: { modality: "text" },
          platforms: ["instagram"],
          constraints: { outputModality: "video" },
        },
      }),
    );
  });

  it("applies the shared contract to every declared generation route", async () => {
    const declaredRoutes = Object.keys(metadataContract.route_modalities).sort();
    expect(Object.keys(metadataContract.route_domains).sort()).toEqual(declaredRoutes);
    expect(Object.keys(metadataContract.route_intents).sort()).toEqual(declaredRoutes);
    expect(Object.keys(metadataContract.route_awareness_modes).sort()).toEqual(declaredRoutes);

    for (const [endpoint, modality] of Object.entries(metadataContract.route_modalities)) {
      vi.clearAllMocks();
      pocket.recordGeneration.mockImplementation(async (_userId, record) => record.generationId);
      const intake = await beginGenerationRequest("owner-1", endpoint, {
        prompt: "A user request",
      });
      expect(intake?.metadata).toMatchObject({
        schema_version: metadataContract.schema_version,
        request_id: intake?.generationId,
        modality,
        endpoint,
      });
      expect(pocket.recordGeneration).toHaveBeenCalledOnce();
    }
  });

  it.each([
    {
      endpoint: "/api/platform/social/generate",
      request: { platform: "instagram", topic: "release" },
      domain: "social_media",
      intent: "social_copy",
    },
    {
      endpoint: "/api/platform/daw/generate",
      request: { genre: "jazz", artist_name: "Example" },
      domain: "music_career",
      intent: "music_creation",
    },
    {
      endpoint: "/api/platform/distribution/plan",
      request: { release: "EP" },
      domain: "music_industry",
      intent: "distribution",
    },
    {
      endpoint: "/api/platform/social/generate",
      request: { platform: "tiktok", genre: "soul" },
      domain: "cross_domain",
      intent: "custom_request",
    },
    {
      endpoint: "/api/generate/text",
      request: { prompt: "An unrestricted user request" },
      domain: "general",
      intent: "custom_request",
    },
  ])("classifies $domain/$intent without storing awareness output", async ({
    endpoint, request, domain, intent,
  }) => {
    await beginGenerationRequest("owner-1", endpoint, request);
    const saved = pocket.recordGeneration.mock.calls[0]?.[1];
    expect(saved?.metadata).toMatchObject({ domain, intent });
    expect(saved?.request).not.toHaveProperty("maxbooster_cognitive_context");
    expect(saved?.request).not.toHaveProperty("awareness");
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

  it("does not record analysis endpoints or ownerless generation requests", async () => {
    await captureGenerationResponse(
      "owner-1",
      "/api/analytics/predict",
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

  it("releases an async job lease when a poll reports success", async () => {
    await captureGenerationPoll("owner-1", "/api/audio-job/job-2", {
      status: "success",
      job_id: "job-2",
    });

    expect(pocket.updateGenerationByOutputRef).toHaveBeenCalledWith(
      "owner-1",
      "job-2",
      expect.objectContaining({ status: "success" }),
    );
    expect(admission.release).toHaveBeenCalledWith("owner-1", "job-2");
  });
});
