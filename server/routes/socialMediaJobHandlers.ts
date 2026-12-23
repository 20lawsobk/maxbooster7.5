import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import type { SocialMediaJobRepository } from "../services/socialMediaJobRepository.js";
import { mediaJobAssetUrl } from "../services/socialMediaJobRepository.js";
import { cleanupMediaUploadFiles } from "../services/mediaUploadCleanup.js";
import { isOutputModality } from "@shared/types/multimodalGeneration.js";

/** Validation runs after multipart middleware, so every rejected scene request
 * must release its already-staged uploads before returning the client error. */
export async function rejectInvalidMusicVideoSceneRequest(req: Request, res: Response,
  supportedPlatforms: readonly string[]): Promise<boolean> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.ai_generate_scenes !== "true") return false;
  const direction = [body.topic, body.hook, body.body];
  let error: string | undefined;
  if (!direction.some((value) => typeof value === "string" && value.trim().length > 0)) {
    error = "A video topic, hook, or body is required";
  } else if (direction.some((value) => typeof value === "string" && /^https?:\/\//i.test(value.trim()))) {
    error = "URL topics are not supported here; use the URL analysis workflow";
  } else if (!supportedPlatforms.includes(typeof body.platform === "string" ? body.platform.trim() : "")) {
    error = "A supported platform is required for video generation";
  } else if (!(req.files as Record<string, Express.Multer.File[]> | undefined)?.audio?.[0]) {
    error = "An audio file is required for music video generation";
  }
  if (!error) return false;
  await cleanupMediaUploadFiles(req);
  res.status(400).json({ success: false, error });
  return true;
}

/** Shared handlers are mounted by socialMedia.ts after its authentication gate. */
export function createVideoJobPollHandler(repository: SocialMediaJobRepository) {
  return async (req: Request, res: Response) => {
    try {
      if (!req.user?.id) return res.status(401).json({ success: false, message: "Authentication required" });
      const job = await repository.get("video", String(req.params.jobId), req.user.id);
      if (!job) return res.status(404).json({ success: false, status: "error", message: "Job not found. Please generate a new video." });
      if (job.status === "processing") return res.json({ status: "processing", progress: 50 });
      if (job.status === "done" && job.result) {
        const result = job.result;
        const url = mediaJobAssetUrl(result);
        if (!url) return res.status(500).json({ status: "error", error: "Video was generated but no file URL was returned. Please try again." });
        return res.json({ ...result, status: "completed", url, video_url: url,
          thumbnail_url: result.thumbnail_url ?? result.thumbnailUrl ?? null, metadata: result.metadata ?? {} });
      }
      const error = job.error || "Video generation failed";
      return res.status(500).json({ status: "error", error, message: error });
    } catch {
      return res.status(503).json({ success: false, status: "error", message: "Job status is temporarily unavailable" });
    }
  };
}

export function createLatestVideoJobHandler(repository: SocialMediaJobRepository) {
  return async (req: Request, res: Response) => {
    try {
      if (!req.user?.id) return res.status(401).json({ success: false, message: "Authentication required" });
      const job = await repository.getLatest("video", req.user.id);
      if (!job) return res.json({ job: null });
      if (job.status === "processing") {
        return res.json({ job: { id: job.id, status: "processing", progress: 50 } });
      }
      if (job.status === "done" && job.result) {
        const result = job.result;
        const url = mediaJobAssetUrl(result);
        if (!url) {
          return res.json({
            job: {
              id: job.id,
              status: "error",
              error: "Video was generated but no file URL was returned. Please try again.",
            },
          });
        }
        return res.json({
          job: {
            ...result,
            id: job.id,
            status: "completed",
            url,
            video_url: url,
            thumbnail_url: result.thumbnail_url ?? result.thumbnailUrl ?? null,
            metadata: result.metadata ?? {},
          },
        });
      }
      return res.json({
        job: { id: job.id, status: "error", error: job.error || "Video generation failed" },
      });
    } catch {
      return res.status(503).json({ success: false, message: "Job status is temporarily unavailable" });
    }
  };
}

export function createLatestVideoOrMusicVideoJobHandler(repository: SocialMediaJobRepository) {
  return async (req: Request, res: Response) => {
    try {
      if (!req.user?.id) return res.status(401).json({ success: false, message: "Authentication required" });
      const job = await repository.getLatestVideoOrMusicVideo(req.user.id);
      if (!job) return res.json({ job: null });
      const kind = job.family;
      if (job.status === "processing") {
        return res.json({ job: { id: job.id, kind, status: "processing", progress: 50 } });
      }
      if (job.status === "done" && job.result) {
        const result = job.result;
        const url = mediaJobAssetUrl(result);
        if (!url) {
          return res.json({
            job: {
              id: job.id,
              kind,
              status: "error",
              error: "Video was generated but no file URL was returned. Please try again.",
            },
          });
        }
        return res.json({
          job: {
            ...result,
            id: job.id,
            kind,
            status: "completed",
            url,
            video_url: url,
            thumbnail_url: result.thumbnail_url ?? result.thumbnailUrl ?? null,
            metadata: result.metadata ?? {},
          },
        });
      }
      return res.json({
        job: { id: job.id, kind, status: "error", error: job.error || "Video generation failed" },
      });
    } catch {
      return res.status(503).json({ success: false, message: "Job status is temporarily unavailable" });
    }
  };
}

export function createSaveUrlContentJobHandler(repository: SocialMediaJobRepository) {
  return async (req: Request, res: Response) => {
    try {
      const ownerId = req.user?.id;
      if (!ownerId) {
        return res.status(401).json({ success: false, message: "Authentication required" });
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const url = typeof body.url === "string" ? body.url.trim() : "";
      const format = typeof body.format === "string" ? body.format.trim() : "text";
      const generatedContent = Array.isArray(body.generatedContent) ? body.generatedContent : [];
      if (!url || url.length > 2048) {
        return res.status(400).json({ success: false, message: "A valid source URL is required" });
      }
      if (!isOutputModality(format)) {
        return res.status(400).json({ success: false, message: "format must be text, image, audio, or video" });
      }
      if (generatedContent.length === 0) {
        return res.status(400).json({ success: false, message: "generatedContent must not be empty" });
      }
      const identifiedContent = generatedContent.map((item) => {
        if (!item || typeof item !== "object") {
          throw new TypeError("Invalid generated content item");
        }
        const record = item as Record<string, unknown>;
        const itemFormat = typeof record.format === "string" ? record.format.trim() : format;
        const rawMediaUrl = typeof record.mediaUrl === "string" ? record.mediaUrl.trim() : "";
        if (format !== "text" || itemFormat !== "text" || rawMediaUrl) {
          if (!mediaJobAssetUrl({ url: rawMediaUrl })) {
            throw new TypeError("Media items require a valid asset URL");
          }
          let decodedPath: string;
          try {
            const parsed = new URL(rawMediaUrl, "https://maxbooster.invalid");
            decodedPath = decodeURIComponent(parsed.pathname);
          } catch {
            throw new TypeError("Invalid media asset URL");
          }
          if (
            decodedPath.includes("..") ||
            decodedPath.includes("\\") ||
            decodedPath.includes("\0")
          ) {
            throw new TypeError("Invalid media asset URL");
          }
          if (decodedPath.startsWith("/api/storage/file/")) {
            const suffix = decodedPath.slice("/api/storage/file/".length);
            if (!suffix.startsWith(`users/${ownerId}/`)) {
              throw Object.assign(new Error("Access denied"), { statusCode: 403 });
            }
          } else if (decodedPath.startsWith("/api/storage/hybrid/file/")) {
            const suffix = decodedPath.slice("/api/storage/hybrid/file/".length);
            if (!suffix.startsWith(`${ownerId}/`)) {
              throw Object.assign(new Error("Access denied"), { statusCode: 403 });
            }
          }
        }
        return { ...record, id: randomUUID(), sourceUrl: url };
      });
      const id = `urlcontent_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const lease = await repository.create("url-content", id, ownerId);
      const saved = await repository.finish(lease, {
        status: "done",
        result: {
          url,
          format,
          generatedContent: identifiedContent,
          metadata: body.metadata && typeof body.metadata === "object" ? body.metadata : {},
        },
      });
      if (!saved) {
        return res.status(503).json({ success: false, message: "Unable to save generated content" });
      }
      return res.json({ success: true, id, generatedContent: identifiedContent });
    } catch (error) {
      if (error instanceof TypeError) {
        return res.status(400).json({ success: false, message: error.message });
      }
      if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 403) {
        return res.status(403).json({ success: false, message: "Access denied" });
      }
      return res.status(503).json({ success: false, message: "Unable to save generated content" });
    }
  };
}

export function createLatestUrlContentJobHandler(repository: SocialMediaJobRepository) {
  return async (req: Request, res: Response) => {
    try {
      if (!req.user?.id) {
        return res.status(401).json({ success: false, message: "Authentication required" });
      }
      const job = await repository.getLatest("url-content", req.user.id);
      if (!job || !job.result) {
        return res.json({ job: null });
      }
      if (job.status === "done") {
        const items = Array.isArray(job.result.generatedContent)
          ? job.result.generatedContent
          : [];
        if (items.length === 0) return res.json({ job: null });
      }
      return res.json({ job: publicUrlContentJob(job) });
    } catch {
      return res.status(503).json({ success: false, message: "Job status is temporarily unavailable" });
    }
  };
}

export function createUrlContentJobPollHandler(repository: SocialMediaJobRepository) {
  return async (req: Request, res: Response) => {
    try {
      if (!req.user?.id) {
        return res.status(401).json({ success: false, message: "Authentication required" });
      }
      const job = await repository.get(
        "url-content",
        String(req.params.jobId ?? ""),
        req.user.id,
      );
      if (!job) {
        return res.status(404).json({ success: false, message: "Job not found or expired" });
      }
      if (job.status === "done" && !Array.isArray(job.result?.generatedContent)) {
        return res.status(500).json({
          success: false,
          message: "Generated content is unavailable",
        });
      }
      return res.json({
        success: job.status !== "error",
        job: publicUrlContentJob({
          ...job,
          id: String(req.params.jobId ?? ""),
        }),
      });
    } catch {
      return res.status(503).json({ success: false, message: "Job status is temporarily unavailable" });
    }
  };
}

function publicUrlContentJob(
  job: {
    id: string;
    status: "processing" | "done" | "error";
    result?: Record<string, unknown> | null;
    error?: string | null;
  },
) {
  const result = job.result ?? {};
  const sourceUrl = typeof result.url === "string" ? result.url : "";
  const payload: Record<string, unknown> = {
    id: job.id,
    status:
      job.status === "done"
        ? "completed"
        : job.status === "error"
          ? "error"
          : "processing",
    url: sourceUrl,
    format: typeof result.format === "string" ? result.format : "text",
    platformProgress: urlContentPlatformProgress(result, job.status),
  };
  if (
    result.retryRequest &&
    typeof result.retryRequest === "object" &&
    !Array.isArray(result.retryRequest)
  ) {
    payload.retryRequest = result.retryRequest;
  }
  if (
    result.recoveryState === "safe-to-retry" ||
    result.recoveryState === "outcome-unknown"
  ) {
    payload.recoveryState = result.recoveryState;
  }
  if (job.status === "error") {
    payload.error = job.error || "URL content generation failed";
  }
  if (job.status === "done") {
    const items: unknown[] = Array.isArray(result.generatedContent)
      ? result.generatedContent
      : [];
    payload.generatedContent = items.map((value) => {
      const item =
        value && typeof value === "object" && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : {};
      return {
        ...item,
        generationJobId: job.id,
        generationItemId: typeof item.id === "string" ? item.id : undefined,
        sourceUrl: typeof item.sourceUrl === "string" ? item.sourceUrl : sourceUrl,
      };
    });
    payload.metadata = result.metadata ?? {};
    payload.failedPlatforms = Array.isArray(result.failedPlatforms)
      ? result.failedPlatforms
      : [];
  }
  return payload;
}

/**
 * MaxCore returns URL media as a final package, not platform progress events.
 * Derive statuses only from the persisted request and result; never estimate a percentage.
 */
function canonicalUrlPlatform(value: unknown): string {
  if (typeof value !== "string") return "";
  const platform = value.trim().toLowerCase();
  if (platform === "googlebusiness" || platform === "google") return "google_business";
  if (platform === "x") return "twitter";
  return platform;
}

function urlContentPlatformProgress(
  result: Record<string, unknown>,
  jobStatus: "processing" | "done" | "error",
): Array<{ platform: string; status: "pending" | "complete" | "failed" }> {
  const retryRequest =
    result.retryRequest && typeof result.retryRequest === "object" && !Array.isArray(result.retryRequest)
      ? result.retryRequest as Record<string, unknown>
      : {};
  const platformsFrom = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.map(canonicalUrlPlatform).filter(Boolean)
      : [];
  const generatedContent = Array.isArray(result.generatedContent)
    ? result.generatedContent
    : [];
  const generatedPlatforms = new Set(
    generatedContent.flatMap((value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? [canonicalUrlPlatform((value as Record<string, unknown>).platform)].filter(Boolean)
        : [],
    ),
  );
  const failedPlatforms = new Set(platformsFrom(result.failedPlatforms));
  const sourcePlatforms = Array.isArray(result.sourceContent)
    ? result.sourceContent.flatMap((value) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? [canonicalUrlPlatform((value as Record<string, unknown>).platform)].filter(Boolean)
          : [],
      )
    : [];
  const selectedPlatforms = [
    ...new Set([
      ...platformsFrom(retryRequest.platforms),
      ...sourcePlatforms,
      ...generatedPlatforms,
      ...failedPlatforms,
    ]),
  ];

  return selectedPlatforms.map((platform) => ({
    platform,
    status: generatedPlatforms.has(platform)
      ? "complete"
      : failedPlatforms.has(platform) || jobStatus === "error"
        ? "failed"
        : "pending",
  }));
}

export function createDeleteUrlContentJobItemHandler(
  repository: SocialMediaJobRepository,
  deleteOwnedMedia: (
    ownerId: string,
    mediaUrl: string,
    jobId: string,
    itemId: string,
  ) => Promise<void>,
) {
  return async (req: Request, res: Response) => {
    try {
      const ownerId = req.user?.id;
      if (!ownerId) {
        return res.status(401).json({ success: false, message: "Authentication required" });
      }
      const jobId = String(req.params.jobId ?? "");
      const itemId = String(req.params.itemId ?? "");
      if (!jobId || !itemId) {
        return res.status(400).json({ success: false, message: "A generation and result ID are required" });
      }
      const item = await repository.getUrlContentItem(jobId, itemId, ownerId);
      if (!item) {
        return res.status(404).json({ success: false, message: "Generated result not found" });
      }
      const mediaUrls = [...new Set(
        [item.mediaUrl, item.posterUrl].filter(
          (value): value is string => typeof value === "string" && value.length > 0,
        ),
      )];
      for (const mediaUrl of mediaUrls) {
        await deleteOwnedMedia(ownerId, mediaUrl, jobId, itemId);
      }
      const removed = await repository.deleteUrlContentItem(jobId, itemId, ownerId);
      if (!removed) {
        return res.status(404).json({ success: false, message: "Generated result not found" });
      }
      return res.json({ success: true, id: jobId, itemId });
    } catch {
      return res.status(503).json({
        success: false,
        message: "Unable to delete generated result. Please try again.",
      });
    }
  };
}

export function createReplaceUrlContentJobItemHandler(
  repository: SocialMediaJobRepository,
) {
  return async (req: Request, res: Response) => {
    try {
      const ownerId = req.user?.id;
      if (!ownerId) {
        return res.status(401).json({ success: false, message: "Authentication required" });
      }
      const jobId = String(req.params.jobId ?? "");
      const itemId = String(req.params.itemId ?? "");
      const incoming = req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? req.body as Record<string, unknown>
        : {};
      const content = typeof incoming.content === "string" ? incoming.content.trim() : "";
      if (!jobId || !itemId || !content || content.length > 10_000) {
        return res.status(400).json({ success: false, message: "A valid regenerated result is required" });
      }

      const existing = await repository.getUrlContentItem(jobId, itemId, ownerId);
      if (!existing) {
        return res.status(404).json({ success: false, message: "Generated result not found" });
      }
      if (incoming.platform !== existing.platform) {
        return res.status(400).json({ success: false, message: "The regenerated result must match the original platform" });
      }

      const replacement: Record<string, unknown> = { ...existing, id: itemId };
      const regeneratedFields = [
        "content",
        "caption",
        "hashtags",
        "hook",
        "body",
        "cta",
        "optimalPostTime",
        "charCount",
        "charLimit",
        "wordCount",
        "emojiCount",
        "engagementScore",
        "sentimentLabel",
        "suggestions",
      ];
      for (const field of regeneratedFields) {
        if (Object.hasOwn(incoming, field)) replacement[field] = incoming[field];
        else delete replacement[field];
      }
      replacement.content = content;
      if (typeof incoming.caption !== "string" || !incoming.caption.trim()) {
        replacement.caption = content;
      } else {
        replacement.caption = incoming.caption.trim();
      }

      const saved = await repository.replaceUrlContentItem(jobId, itemId, ownerId, replacement);
      if (!saved) {
        return res.status(404).json({ success: false, message: "Generated result not found" });
      }
      return res.json({
        success: true,
        id: jobId,
        generatedContent: {
          ...saved,
          generationJobId: jobId,
          generationItemId: itemId,
        },
      });
    } catch {
      return res.status(503).json({
        success: false,
        message: "Unable to save regenerated result. The original result is unchanged.",
      });
    }
  };
}

export function createMusicVideoJobPollHandler(repository: SocialMediaJobRepository) {
  return async (req: Request, res: Response) => {
    try {
      if (!req.user?.id) return res.status(401).json({ success: false, error: "Authentication required" });
      const job = await repository.get("music-video", String(req.params.jobId), req.user.id);
      if (!job) return res.status(404).json({ success: false, error: "Job not found or expired" });
      if (job.status === "processing") return res.json({ success: true, status: "processing", message: "Music video is being rendered…" });
      if (job.status === "error") return res.json({ success: false, status: "failed", error: job.error });
      const videoUrl = mediaJobAssetUrl(job.result);
      if (!videoUrl) return res.json({ success: false, status: "failed", error: "Video was generated but no file URL was returned. Please try again." });
      return res.json({ success: true, status: "completed", videoUrl,
        thumbnailUrl: job.result?.thumbnail_url ?? job.result?.thumbnailUrl ?? null, result: job.result });
    } catch {
      return res.status(503).json({ success: false, error: "Job status is temporarily unavailable" });
    }
  };
}
