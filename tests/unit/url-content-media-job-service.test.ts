import { describe, expect, it, vi } from "vitest";
import type { GenerationRequest } from "@shared/types/multimodalGeneration.js";
import {
  buildUrlContentMediaResult,
  type UrlContentMediaContext,
} from "../../server/services/multimodalGenerationService.js";
import { UrlContentMediaJobService } from "../../server/services/urlContentMediaJobService.js";
import type { SocialMediaJobRepository } from "../../server/services/socialMediaJobRepository.js";

const context: UrlContentMediaContext = {
  url: "https://example.com/article",
  format: "image",
  sourceContent: [
    { platform: "instagram", content: "Caption grounded in the source" },
    { platform: "tiktok", content: "Short copy grounded in the source" },
  ],
  metadata: { title: "Example source" },
  failedPlatforms: [],
};

const request = {
  id: "url-request",
  userId: "owner-user",
  input: { modality: "text", payload: "Render source-grounded media" },
  platforms: ["instagram", "tiktok"],
} as GenerationRequest;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function fakeRepository() {
  const jobs = new Map<
    string,
    {
      ownerId: string;
      status: "processing" | "done" | "error";
      result?: Record<string, unknown>;
      error?: string;
      token: string;
    }
  >();
  let beforeFinish: (
    outcome: { status: "done" | "error"; result?: Record<string, unknown>; error?: string },
  ) => Promise<void> = async () => {};
  const repository = {
    async createOrGet(
      _family: string,
      id: string,
      ownerId: string,
      result?: Record<string, unknown>,
    ) {
      const current = jobs.get(id);
      if (current) {
        return current.ownerId === ownerId
          ? {
              created: false as const,
              job: { id, status: current.status, result: current.result },
            }
          : { created: false as const, job: undefined };
      }
      jobs.set(id, {
        ownerId,
        status: "processing",
        result,
        token: `token-${id}`,
      });
      return {
        created: true as const,
        lease: { family: "url-content" as const, id, ownerId, token: `token-${id}` },
      };
    },
    async heartbeat() {
      return true;
    },
    async markUrlContentRenderDispatched(
      lease: { id: string; ownerId: string; token: string },
    ) {
      const job = jobs.get(lease.id);
      if (!job || job.ownerId !== lease.ownerId || job.token !== lease.token ||
          job.status !== "processing") return false;
      job.result = { ...(job.result ?? {}), renderState: "dispatched" };
      return true;
    },
    async finish(
      lease: { id: string; ownerId: string; token: string },
      outcome: {
        status: "done" | "error";
        result?: Record<string, unknown>;
        error?: string;
      },
    ) {
      await beforeFinish(outcome);
      const job = jobs.get(lease.id);
      if (!job || job.ownerId !== lease.ownerId || job.token !== lease.token ||
          job.status !== "processing") {
        return false;
      }
      job.status = outcome.status;
      job.result = outcome.result;
      job.error = outcome.error;
      return true;
    },
    status(id: string) {
      return jobs.get(id);
    },
    setBeforeFinish(
      interceptor: typeof beforeFinish,
    ) {
      beforeFinish = interceptor;
    },
    expire(id: string) {
      const job = jobs.get(id);
      if (!job || job.status !== "processing") return;
      const safeToRetry = job.result?.renderState === "not_started";
      job.status = "error";
      job.error = safeToRetry
        ? "The server restarted before sending this render to MaxCore. It is safe to retry."
        : "The server restarted after starting this render request. It may have completed in MaxCore, so retry is paused to avoid duplicate media.";
      job.result = {
        ...(job.result ?? {}),
        recoveryState: safeToRetry ? "safe-to-retry" : "outcome-unknown",
      };
    },
  };
  return { repository, jobs };
}

describe("URL media background job service", () => {
  it("creates before rendering and never starts a second renderer for a duplicate request ID", async () => {
    const { repository } = fakeRepository();
    const renderGate = deferred<Record<string, unknown>>();
    const render = vi.fn(() => renderGate.promise);
    const service = new UrlContentMediaJobService(
      repository as unknown as SocialMediaJobRepository,
      render,
      () => {},
    );
    const input = {
      ownerId: "owner-user",
      jobId: "urlcontent_stable-request",
      request,
      context,
      retryRequest: {
        url: context.url,
        platforms: ["instagram", "tiktok"],
        format: "image" as const,
      },
    };

    const started = await service.start(input);
    expect(started).toEqual({
      jobId: input.jobId,
      status: "processing",
    });
    expect(render).toHaveBeenCalledTimes(1);

    const repeated = await service.start(input);
    expect(repeated).toEqual({
      jobId: input.jobId,
      status: "processing",
    });
    expect(render).toHaveBeenCalledTimes(1);

    renderGate.resolve({
      url: context.url,
      format: "image",
      generatedContent: [
        {
          id: "asset-item",
          platform: "instagram",
          format: "image",
          mediaUrl: "/api/storage/file/users/owner-user/image.png",
        },
      ],
    });
    const deadline = Date.now() + 1000;
    while (
      repository.status(input.jobId)?.status === "processing" &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(repository.status(input.jobId)?.status).toBe("done");
  });

  it("persists an explicit error when MaxCore rendering fails", async () => {
    const { repository } = fakeRepository();
    const service = new UrlContentMediaJobService(
      repository as unknown as SocialMediaJobRepository,
      async () => {
        throw new Error("private provider diagnostic");
      },
      () => {},
    );
    const input = {
      ownerId: "owner-user",
      jobId: "urlcontent_failed-request",
      request,
      context,
      retryRequest: {
        url: context.url,
        platforms: ["instagram", "tiktok"],
        format: "image" as const,
      },
    };

    await service.start(input);
    const deadline = Date.now() + 1000;
    while (
      repository.status(input.jobId)?.status === "processing" &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(repository.status(input.jobId)).toMatchObject({
      status: "error",
      error: "The render result could not be confirmed. Retry is paused to avoid duplicate media.",
      result: {
        recoveryState: "outcome-unknown",
      },
    });
    expect(repository.status(input.jobId)?.error).not.toContain(
      "private provider diagnostic",
    );
  });

  it("marks a restart before MaxCore dispatch as safe to retry", async () => {
    const { repository } = fakeRepository();
    const render = vi.fn(async () => ({
      generatedContent: [{ id: "asset", format: "image", mediaUrl: "/asset.png" }],
    }));
    const service = new UrlContentMediaJobService(
      repository as unknown as SocialMediaJobRepository,
      render,
      () => {},
    );
    const input = {
      ownerId: "owner-user",
      jobId: "urlcontent_restart_before_dispatch",
      request,
      context,
      retryRequest: {
        url: context.url,
        platforms: ["instagram", "tiktok"],
        format: "image" as const,
      },
    };

    // Persisted admission has happened, but the process stops before the
    // renderer's dispatch marker can be written.
    const admitted = await repository.createOrGet(
      "url-content",
      input.jobId,
      input.ownerId,
      { renderState: "not_started", retryRequest: input.retryRequest },
    );
    expect(admitted.created).toBe(true);
    repository.expire(input.jobId);

    expect(repository.status(input.jobId)).toMatchObject({
      status: "error",
      result: { recoveryState: "safe-to-retry" },
      error: expect.stringContaining("It is safe to retry."),
    });
    expect(
      await service.start(input),
    ).toMatchObject({ jobId: input.jobId, status: "error" });
    expect(render).not.toHaveBeenCalled();
  });

  it("does not start a second render when MaxCore completed before the app saved it", async () => {
    const { repository } = fakeRepository();
    const finishEntered = deferred<void>();
    const allowFinish = deferred<void>();
    repository.setBeforeFinish(async (outcome) => {
      if (outcome.status === "done") {
        finishEntered.resolve();
        await allowFinish.promise;
      }
    });
    const maxCoreRender = vi.fn(async () => ({
      url: context.url,
      format: "image",
      generatedContent: [
        {
          id: "asset",
          platform: "instagram",
          format: "image",
          mediaUrl: "/api/storage/file/users/owner-user/image.png",
        },
      ],
    }));
    const input = {
      ownerId: "owner-user",
      jobId: "urlcontent_restart_after_maxcore_completion",
      request,
      context,
      retryRequest: {
        url: context.url,
        platforms: ["instagram", "tiktok"],
        format: "image" as const,
      },
    };
    const firstProcess = new UrlContentMediaJobService(
      repository as unknown as SocialMediaJobRepository,
      maxCoreRender,
      () => {},
    );
    await firstProcess.start(input);
    await finishEntered.promise;

    // MaxCore has returned a finished asset; the app has not yet committed it.
    repository.expire(input.jobId);
    const afterRestartRender = vi.fn();
    const restartedProcess = new UrlContentMediaJobService(
      repository as unknown as SocialMediaJobRepository,
      afterRestartRender,
      () => {},
    );
    const recovered = await restartedProcess.start(input);
    expect(recovered).toMatchObject({ status: "error" });
    expect(repository.status(input.jobId)).toMatchObject({
      status: "error",
      result: { recoveryState: "outcome-unknown" },
      error: expect.stringContaining("retry is paused"),
    });
    expect(maxCoreRender).toHaveBeenCalledTimes(1);
    expect(afterRestartRender).not.toHaveBeenCalled();

    allowFinish.resolve();
  });

  it("joins only actual media assets owned by the current user", () => {
    const result = buildUrlContentMediaResult(
      {
        requestId: "request",
        assets: [
          {
            id: "owner-image",
            modality: "image",
            payload: "/api/storage/file/users/owner-user/image.png",
            platform: "instagram",
            metadata: { prompt: "Verified prompt", aspectRatio: "1:1" },
          },
          {
            id: "foreign-image",
            modality: "image",
            payload: "/api/storage/file/users/foreign-user/image.png",
            platform: "tiktok",
          },
          {
            id: "traversal-image",
            modality: "image",
            payload: "/api/storage/file/users/owner-user/../foreign/image.png",
            platform: "threads",
          },
        ],
      } as never,
      {
        ...context,
        sourceContent: [
          ...context.sourceContent,
          { platform: "threads", content: "A third source caption" },
        ],
      },
      "owner-user",
    );

    expect(result.generatedContent).toMatchObject([
      {
        platform: "instagram",
        mediaUrl: "/api/storage/file/users/owner-user/image.png",
        imagePrompt: "Verified prompt",
      },
    ]);
    expect(result.failedPlatforms).toEqual(
      expect.arrayContaining(["tiktok", "threads"]),
    );
  });
});
