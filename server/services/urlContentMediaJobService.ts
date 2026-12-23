import { apiCache } from "../middleware/apiCache.js";
import { logger } from "../logger.js";
import {
  SocialMediaJobRepository,
  keepMediaJobAlive,
  type MediaJobLease,
} from "./socialMediaJobRepository.js";
import {
  handleUrlContentMediaGeneration,
  type UrlContentMediaContext,
} from "./multimodalGenerationService.js";
import type {
  GenerationRequest,
  MediaOutputModality,
} from "@shared/types/multimodalGeneration.js";

export interface UrlContentMediaRetryRequest {
  url: string;
  platforms: string[];
  targetAudience?: string;
  format: MediaOutputModality;
  tone?: string;
}

export interface StartUrlContentMediaJobInput {
  ownerId: string;
  jobId: string;
  request: GenerationRequest;
  context: UrlContentMediaContext;
  retryRequest: UrlContentMediaRetryRequest;
}

export interface UrlContentMediaJobRenderer {
  (
    request: GenerationRequest,
    context: UrlContentMediaContext,
    ownerId: string,
  ): Promise<Record<string, unknown>>;
}

export class UrlContentMediaJobService {
  constructor(
    private readonly repository: SocialMediaJobRepository,
    private readonly render: UrlContentMediaJobRenderer =
      handleUrlContentMediaGeneration,
    private readonly invalidateUserCache: (ownerId: string) => void =
      (ownerId) => apiCache.invalidateForUser(ownerId),
  ) {}

  async start(input: StartUrlContentMediaJobInput): Promise<{
    jobId: string;
    status: "processing" | "done" | "error" | "conflict";
  }> {
    const initialResult = {
      url: input.context.url,
      format: input.context.format,
      metadata: input.context.metadata,
      failedPlatforms: input.context.failedPlatforms,
      sourceContent: input.context.sourceContent,
      retryRequest: input.retryRequest,
      renderState: "not_started",
    };
    const start = await this.repository.createOrGet(
      "url-content",
      input.jobId,
      input.ownerId,
      initialResult,
    );
    if (!start.created) {
      return {
        jobId: input.jobId,
        status: start.job?.status ?? "conflict",
      };
    }

    this.invalidateUserCache(input.ownerId);
    const lease = start.lease;
    const stopHeartbeat = keepMediaJobAlive(
      this.repository,
      lease,
      () => {
        logger.warn({ jobId: input.jobId }, "[URLMedia] Render lease lost");
      },
    );
    void this.run(input, initialResult, lease, stopHeartbeat);
    return { jobId: input.jobId, status: "processing" };
  }

  private async run(
    input: StartUrlContentMediaJobInput,
    initialResult: Record<string, unknown>,
    lease: MediaJobLease,
    stopHeartbeat: () => void,
  ): Promise<void> {
    try {
      const dispatched = await this.repository.markUrlContentRenderDispatched(lease);
      if (!dispatched) {
        logger.warn(
          { jobId: input.jobId },
          "[URLMedia] Render lease was lost before MaxCore dispatch",
        );
        return;
      }
      const result = await this.render(
        input.request,
        input.context,
        input.ownerId,
      );
      const persisted = await this.repository.finish(lease, {
        status: "done",
        result,
      });
      if (!persisted) {
        throw new Error("URL media job lease was lost before completion");
      }
      this.invalidateUserCache(input.ownerId);
    } catch (error) {
      logger.warn(
        {
          jobId: input.jobId,
          errorType: error instanceof Error ? error.name : typeof error,
        },
        "[URLMedia] Background render failed",
      );
      try {
        const persisted = await this.repository.finish(lease, {
          status: "error",
          error: "The render result could not be confirmed. Retry is paused to avoid duplicate media.",
          result: {
            ...initialResult,
            renderState: "dispatched",
            recoveryState: "outcome-unknown",
          },
        });
        if (persisted) this.invalidateUserCache(input.ownerId);
      } catch (persistError) {
        logger.warn(
          {
            jobId: input.jobId,
            errorType:
              persistError instanceof Error
                ? persistError.name
                : typeof persistError,
          },
          "[URLMedia] Failed to persist render failure",
        );
      }
    } finally {
      stopHeartbeat();
    }
  }
}
