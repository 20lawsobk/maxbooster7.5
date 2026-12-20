import type { Request, Response } from "express";
import type { SocialMediaJobRepository } from "../services/socialMediaJobRepository.js";
import { mediaJobAssetUrl } from "../services/socialMediaJobRepository.js";
import { cleanupMediaUploadFiles } from "../services/mediaUploadCleanup.js";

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

export function createSaveUrlContentJobHandler(repository: SocialMediaJobRepository) {
  return async (req: Request, res: Response) => {
    try {
      if (!req.user?.id) {
        return res.status(401).json({ success: false, message: "Authentication required" });
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const url = typeof body.url === "string" ? body.url.trim() : "";
      const format = typeof body.format === "string" ? body.format.trim() : "text";
      const generatedContent = Array.isArray(body.generatedContent) ? body.generatedContent : [];
      if (!url || url.length > 2048) {
        return res.status(400).json({ success: false, message: "A valid source URL is required" });
      }
      if (!["text", "image", "audio", "video"].includes(format)) {
        return res.status(400).json({ success: false, message: "format must be text, image, audio, or video" });
      }
      if (generatedContent.length === 0) {
        return res.status(400).json({ success: false, message: "generatedContent must not be empty" });
      }
      for (const item of generatedContent) {
        if (!item || typeof item !== "object") {
          return res.status(400).json({ success: false, message: "Invalid generated content item" });
        }
        const record = item as Record<string, unknown>;
        const itemFormat = typeof record.format === "string" ? record.format.trim() : format;
        const rawMediaUrl = typeof record.mediaUrl === "string" ? record.mediaUrl.trim() : "";
        if (format !== "text" || itemFormat !== "text" || rawMediaUrl) {
          if (!mediaJobAssetUrl({ url: rawMediaUrl })) {
            return res.status(400).json({ success: false, message: "Media items require a valid asset URL" });
          }
          let decodedPath: string;
          try {
            const parsed = new URL(rawMediaUrl, "https://maxbooster.invalid");
            decodedPath = decodeURIComponent(parsed.pathname);
          } catch {
            return res.status(400).json({ success: false, message: "Invalid media asset URL" });
          }
          if (
            decodedPath.includes("..") ||
            decodedPath.includes("\\") ||
            decodedPath.includes("\0")
          ) {
            return res.status(400).json({ success: false, message: "Invalid media asset URL" });
          }
          if (decodedPath.startsWith("/api/storage/file/")) {
            const suffix = decodedPath.slice("/api/storage/file/".length);
            if (!suffix.startsWith(`users/${req.user.id}/`)) {
              return res.status(403).json({ success: false, message: "Access denied" });
            }
          } else if (decodedPath.startsWith("/api/storage/hybrid/file/")) {
            const suffix = decodedPath.slice("/api/storage/hybrid/file/".length);
            if (!suffix.startsWith(`${req.user.id}/`)) {
              return res.status(403).json({ success: false, message: "Access denied" });
            }
          }
        }
      }
      const id = `urlcontent_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const lease = await repository.create("url-content", id, req.user.id);
      const saved = await repository.finish(lease, {
        status: "done",
        result: {
          url,
          format,
          generatedContent,
          metadata: body.metadata && typeof body.metadata === "object" ? body.metadata : {},
        },
      });
      if (!saved) {
        return res.status(503).json({ success: false, message: "Unable to save generated content" });
      }
      return res.json({ success: true, id });
    } catch {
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
      if (!job || job.status !== "done" || !job.result) {
        return res.json({ job: null });
      }
      const items = Array.isArray(job.result.generatedContent) ? job.result.generatedContent : [];
      if (items.length === 0) {
        return res.json({ job: null });
      }
      return res.json({
        job: {
          id: job.id,
          status: "completed",
          url: typeof job.result.url === "string" ? job.result.url : "",
          format: typeof job.result.format === "string" ? job.result.format : "text",
          generatedContent: items,
          metadata: job.result.metadata ?? {},
        },
      });
    } catch {
      return res.status(503).json({ success: false, message: "Job status is temporarily unavailable" });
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
