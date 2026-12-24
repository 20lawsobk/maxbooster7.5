import { beforeEach, describe, expect, it, vi } from "vitest";

const { captureGenerationResponse, failGenerationRequest, heartbeatStop } = vi.hoisted(
  () => ({
    captureGenerationResponse: vi.fn(),
    failGenerationRequest: vi.fn(),
    heartbeatStop: vi.fn(),
  }),
);

vi.mock("../../middleware/apiCache.js", () => ({
  apiCache: { invalidateForUser: vi.fn() },
}));

vi.mock("../socialMediaJobRepository.js", () => ({
  keepMediaJobAlive: vi.fn(() => heartbeatStop),
}));

vi.mock("../multimodalGenerationService.js", () => ({
  handleUrlContentMediaGeneration: vi.fn(),
}));

vi.mock("../generationLearningCapture.js", () => ({
  captureGenerationResponse,
  failGenerationRequest,
}));

import {
  UrlContentMediaJobService,
  type StartUrlContentMediaJobInput,
  type UrlContentMediaJobRenderer,
} from "../urlContentMediaJobService.js";
import type { SocialMediaJobRepository } from "../socialMediaJobRepository.js";

describe("URL content media generation account history", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function setup(render: UrlContentMediaJobRenderer, dispatchAllowed = true) {
    const lease = { jobId: "urlcontent_job-1", ownerId: "owner-1" };
    const repository = {
      createOrGet: vi.fn(async () => ({ created: true, lease })),
      markUrlContentRenderDispatched: vi.fn(async () => dispatchAllowed),
      finish: vi.fn(async () => true),
    } as unknown as SocialMediaJobRepository;
    const service = new UrlContentMediaJobService(repository, render, vi.fn());
    const input = {
      ownerId: "owner-1",
      jobId: "urlcontent_job-1",
      request: {
        id: "request-1",
        userId: "owner-1",
        input: { modality: "text", payload: "Make a release video" },
        platforms: ["instagram"],
      },
      context: {
        url: "https://example.com/release",
        format: "video",
        sourceContent: [],
        metadata: {},
        failedPlatforms: [],
      },
      retryRequest: {
        url: "https://example.com/release",
        platforms: ["instagram"],
        format: "video",
      },
      generationIntake: {
        generationId: "generation-1",
        metadata: {
          schema_version: 1,
          request_id: "generation-1",
          domain: "social_media",
          intent: "custom_request",
          modality: "video",
          endpoint: "/api/multimodal/generate",
        },
      },
    } as StartUrlContentMediaJobInput;
    return { repository, service, input };
  }

  it("updates the account record after its async media job is durably complete", async () => {
    const render = vi.fn(async () => ({ assets: [{ id: "asset-1" }] }));
    const { repository, service, input } = setup(render);

    await expect(service.start(input)).resolves.toEqual({
      jobId: input.jobId,
      status: "processing",
    });
    await vi.waitFor(() => expect(captureGenerationResponse).toHaveBeenCalledOnce());

    expect(repository.finish).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: "done" }),
    );
    expect(captureGenerationResponse).toHaveBeenCalledWith(
      input.ownerId,
      "/api/multimodal/generate",
      input.request,
      { assets: [{ id: "asset-1" }] },
      input.generationIntake,
    );
    expect(failGenerationRequest).not.toHaveBeenCalled();
  });

  it("marks the account request failed when its async render fails", async () => {
    const render = vi.fn(async () => {
      throw new Error("MaxCore unavailable");
    });
    const { repository, service, input } = setup(render);

    await service.start(input);
    await vi.waitFor(() => expect(failGenerationRequest).toHaveBeenCalledOnce());

    expect(repository.finish).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: "error" }),
    );
    expect(failGenerationRequest).toHaveBeenCalledWith(
      input.ownerId,
      input.generationIntake?.generationId,
      "maxcore_generation_unavailable",
    );
  });

  it("marks the account request failed when the render lease expires before dispatch", async () => {
    const render = vi.fn(async () => ({ assets: [] }));
    const { service, input } = setup(render, false);

    await service.start(input);
    await vi.waitFor(() => expect(failGenerationRequest).toHaveBeenCalledOnce());

    expect(render).not.toHaveBeenCalled();
    expect(failGenerationRequest).toHaveBeenCalledWith(
      input.ownerId,
      input.generationIntake?.generationId,
      "maxcore_generation_unavailable",
    );
  });
});
