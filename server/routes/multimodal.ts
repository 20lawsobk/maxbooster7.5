import { Router, type Request, type Response } from "express";
import { randomUUID } from "crypto";
import { requireAuthOnly } from "../middleware/auth.js";
import { AIUnavailableError } from "../lib/aiSource.js";
import { MaxCoreControlError } from "../services/maxcoreControlTransport.js";
import { logger } from "../logger.js";
import {
  handleGeneration,
  type UrlContentMediaContext,
} from "../services/multimodalGenerationService.js";
import { pool } from "../db.js";
import { SocialMediaJobRepository } from "../services/socialMediaJobRepository.js";
import { UrlContentMediaJobService } from "../services/urlContentMediaJobService.js";
import { normalizePublicUserUrl } from "../services/safeUrlFetch.js";
import {
  beginGenerationRequest,
  captureGenerationResponse,
  failGenerationRequest,
  type GenerationIntake,
} from "../services/generationLearningCapture.js";
import {
  isInputModality,
  isMediaOutputModality,
  isOutputModality,
  type GenerationRequest,
  type Platform,
  type PackId,
  PACK_DEFINITIONS,
} from "@shared/types/multimodalGeneration.js";
import { PLATFORM_RULES } from "@shared/config/platformRules.js";

const router = Router();

const VALID_PLATFORMS = new Set<Platform>([
  "facebook",
  "instagram",
  "threads",
  "tiktok",
  "youtube",
  "google_business",
  "linkedin",
  "twitter",
]);

const VALID_PACKS = new Set<PackId>(Object.keys(PACK_DEFINITIONS) as PackId[]);
const urlContentMediaJobs = new UrlContentMediaJobService(
  new SocialMediaJobRepository(pool),
);

function canonicalPlatform(value: string): string {
  const platform = value.trim().toLowerCase();
  if (platform === "googlebusiness" || platform === "google") return "google_business";
  if (platform === "x") return "twitter";
  return platform;
}

function makeUrlContentMediaContext(
  rawValue: unknown,
  outputModality: unknown,
  platforms: Platform[],
):
  | { context: UrlContentMediaContext }
  | { error: string } {
  if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) {
    return { error: "urlContentJob must be an object" };
  }
  const raw = rawValue as Record<string, unknown>;
  if (
    !isMediaOutputModality(outputModality) ||
    raw.format !== outputModality
  ) {
    return { error: "URL media format does not match the render request" };
  }
  const url = typeof raw.url === "string" ? raw.url.trim() : "";
  if (url.length === 0 || url.length > 2048) {
    return { error: "A valid source URL is required" };
  }
  try {
    const parsedUrl = new URL(url);
    if (
      !["http:", "https:"].includes(parsedUrl.protocol) ||
      parsedUrl.username ||
      parsedUrl.password
    ) {
      return { error: "A valid source URL is required" };
    }
  } catch {
    return { error: "A valid source URL is required" };
  }
  const records = Array.isArray(raw.generatedContent) ? raw.generatedContent : [];
  if (records.length === 0 || records.length > platforms.length) {
    return { error: "URL platform copy is missing or invalid" };
  }
  const permittedPlatforms = new Set(platforms.map(canonicalPlatform));
  const seenPlatforms = new Set<string>();
  const sourceContent: Array<Record<string, unknown>> = [];
  const allowedTextFields = [
    "content",
    "caption",
    "hook",
    "body",
    "cta",
    "extractedTitle",
    "source",
    "targetAudience",
    "video_hook",
    "video_body",
    "video_cta",
  ];
  for (const value of records) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { error: "Invalid URL platform copy" };
    }
    const record = value as Record<string, unknown>;
    const platform =
      typeof record.platform === "string"
        ? canonicalPlatform(record.platform)
        : "";
    if (
      !platform ||
      !permittedPlatforms.has(platform) ||
      seenPlatforms.has(platform)
    ) {
      return { error: "URL platform copy does not match selected platforms" };
    }
    const copy: Record<string, unknown> = { platform: record.platform };
    for (const field of allowedTextFields) {
      const item = record[field];
      if (item === undefined) continue;
      if (typeof item !== "string" || item.length > 4000) {
        return { error: "URL platform copy contains invalid text" };
      }
      copy[field] = item;
    }
    if (record.hashtags !== undefined) {
      if (
        !Array.isArray(record.hashtags) ||
        record.hashtags.length > 100 ||
        record.hashtags.some(
          (tag) => typeof tag !== "string" || tag.length > 100,
        )
      ) {
        return { error: "URL platform hashtags are invalid" };
      }
      copy.hashtags = record.hashtags;
    }
    if (!["content", "caption", "hook", "body"].some((field) => copy[field])) {
      return { error: "URL platform copy has no usable text" };
    }
    seenPlatforms.add(platform);
    sourceContent.push(copy);
  }

  const metadata =
    raw.metadata && typeof raw.metadata === "object" && !Array.isArray(raw.metadata)
      ? (raw.metadata as Record<string, unknown>)
      : {};
  let metadataJson: string;
  try {
    metadataJson = JSON.stringify(metadata);
  } catch {
    return { error: "URL metadata is invalid" };
  }
  if (Buffer.byteLength(metadataJson) > 20_000) {
    return { error: "URL metadata is too large" };
  }
  const failedPlatforms = Array.isArray(raw.failedPlatforms)
    ? raw.failedPlatforms
    : [];
  if (
    failedPlatforms.length > platforms.length ||
    failedPlatforms.some(
      (platform) =>
        typeof platform !== "string" ||
        !permittedPlatforms.has(canonicalPlatform(platform)),
    )
  ) {
    return { error: "URL failed-platform list is invalid" };
  }
  return {
    context: {
      url,
      format: outputModality,
      sourceContent,
      metadata,
      failedPlatforms: failedPlatforms as string[],
    },
  };
}

// POST /api/multimodal/generate
// Full multimodal content generation: normalise → plan → workers → package
router.post(
  "/generate",
  requireAuthOnly,
  async (req: Request, res: Response) => {
    let accountIntake: GenerationIntake | undefined;
    try {
      const body = req.body as Partial<GenerationRequest> & {
        userId?: string;
        urlContentJob?: unknown;
      };
      // Generation context is user-owned. Never trust a caller-supplied userId
      // (the external MaxCore contract includes one, but this authenticated
      // route must bind it to the session identity).
      const userId: string = req.user?.id || "";
      if (!userId) {
        return res.status(401).json({ error: "Authentication required" });
      }

      if (
        !body?.input ||
        typeof body.input.payload !== "string" ||
        !body.input.payload.trim()
      ) {
        return res.status(400).json({ error: "input.payload is required" });
      }
      if (
        typeof body.input.modality !== "string" ||
        !isInputModality(body.input.modality)
      ) {
        return res.status(400).json({
          error: "input.modality must be one of text, url, image, audio, or video",
        });
      }
      if (
        body.id !== undefined &&
        (typeof body.id !== "string" ||
          !/^[A-Za-z0-9._:-]{1,128}$/.test(body.id))
      ) {
        return res.status(400).json({
          error: "id must be a 1–128 character request identifier",
        });
      }
      if (
        body.constraints !== undefined &&
        (!body.constraints ||
          typeof body.constraints !== "object" ||
          Array.isArray(body.constraints))
      ) {
        return res.status(400).json({ error: "constraints must be an object" });
      }
      if (
        body.targetAudience !== undefined &&
        (typeof body.targetAudience !== "string" ||
          body.targetAudience.length > 500)
      ) {
        return res
          .status(400)
          .json({ error: "targetAudience must be a string of at most 500 characters" });
      }
      const requestedOutputModality = body.constraints?.outputModality;
      if (
        requestedOutputModality !== undefined &&
        !isOutputModality(requestedOutputModality)
      ) {
        return res.status(400).json({
          error:
            "constraints.outputModality must be one of text, image, audio, or video",
        });
      }
      if (!Array.isArray(body?.platforms) || body?.platforms.length === 0) {
        return res
          .status(400)
          .json({ error: "platforms array is required and must not be empty" });
      }

      const invalidPlatforms = body.platforms.filter(
        (p) => !VALID_PLATFORMS.has(p as Platform),
      );
      if (invalidPlatforms.length > 0) {
        return res.status(400).json({
          error: `Invalid platforms: ${invalidPlatforms.join(", ")}. Accepted: ${[...VALID_PLATFORMS].join(", ")}`,
        });
      }
      const platforms = body.platforms as Platform[];
      let inputPayload = body.input.payload;

      if (body.input.modality === "url") {
        const payload = body.input.payload.trim();
        if (payload.length > 2048) {
          return res.status(400).json({
            error: "input.payload URL is too long (max 2048 characters)",
          });
        }
        try {
          // Shared public-URL normalizer + SSRF contract: supports any public
          // domain, bare domains without scheme, and spotify: URIs while
          // rejecting non-http(s), credentials, and reserved/private hosts.
          inputPayload = normalizePublicUserUrl(payload);
        } catch {
          return res.status(400).json({
            error: "input.payload must target a public external URL",
          });
        }
        if (inputPayload.length > 2048) {
          return res.status(400).json({
            error: "input.payload URL is too long (max 2048 characters)",
          });
        }
      }

      if (
        body.packId !== undefined &&
        (typeof body.packId !== "string" ||
          !VALID_PACKS.has(body.packId as PackId))
      ) {
        return res.status(400).json({ error: "packId is not supported" });
      }
      const packId = body.packId as PackId | undefined;

      const genRequest: GenerationRequest = {
        id: body.id ?? randomUUID(),
        userId,
        artistProfileId: body.artistProfileId,
        input: {
          modality: body.input.modality as GenerationRequest["input"]["modality"],
          payload: inputPayload,
          metadata: body.input.metadata,
        },
        platforms,
        packId,
        intent: body.intent,
        targetAudience: body.targetAudience,
        direction: body.direction,
        context: body.context,
        awareness: body.awareness,
        constraints: body.constraints,
      };

      const beginAccountRequest = async () => {
        try {
          const intake = await beginGenerationRequest(
            userId,
            "/api/multimodal/generate",
            genRequest as unknown as Record<string, unknown>,
          );
          if (!intake) {
            throw new Error("Multimodal generation route is missing from the shared metadata contract");
          }
          return intake;
        } catch (error) {
          logger.warn(
            {
              requestId: genRequest.id,
              errorType: error instanceof Error ? error.name : typeof error,
            },
            "[POST /multimodal/generate] Account request could not be saved",
          );
          return undefined;
        }
      };

      if (body.urlContentJob !== undefined) {
        if (!body.id) {
          return res.status(400).json({
            error: "A stable id is required for URL media jobs",
          });
        }
        const parsed = makeUrlContentMediaContext(
          body.urlContentJob,
          requestedOutputModality,
          platforms,
        );
        if ("error" in parsed) {
          return res.status(400).json({ error: parsed.error });
        }
        const retryRequest = {
          url: parsed.context.url,
          platforms: [...new Set(platforms)],
          targetAudience:
            typeof body.targetAudience === "string"
              ? body.targetAudience
              : undefined,
          format: parsed.context.format,
          tone:
            typeof body.constraints?.tone === "string"
              ? body.constraints.tone
              : undefined,
        };
        accountIntake = await beginAccountRequest();
        if (!accountIntake) {
          return res.status(503).json({
            error: "Generation request could not be saved to your account",
          });
        }
        try {
          const job = await urlContentMediaJobs.start({
            ownerId: userId,
            jobId: `urlcontent_${genRequest.id}`,
            request: genRequest,
            context: parsed.context,
            retryRequest,
            generationIntake: accountIntake,
          });
          if (job.status === "conflict") {
            await failGenerationRequest(
              userId,
              accountIntake.generationId,
              "maxcore_rejected_request",
            );
            return res.status(409).json({
              error: "A URL media job with this identifier belongs to another request",
            });
          }
          const response = {
            success: true,
            job_id: job.jobId,
            status: job.status,
          };
          let capturedResponse = response;
          try {
            capturedResponse = await captureGenerationResponse(
              userId,
              "/api/multimodal/generate",
              genRequest as unknown as Record<string, unknown>,
              response,
              accountIntake,
            );
          } catch (captureError) {
            logger.warn(
              {
                requestId: genRequest.id,
                errorType:
                  captureError instanceof Error ? captureError.name : typeof captureError,
              },
              "[POST /multimodal/generate] Account job reference could not be updated",
            );
          }
          return res
            .status(job.status === "processing" ? 202 : 200)
            .json(capturedResponse);
        } catch (error) {
          await failGenerationRequest(
            userId,
            accountIntake.generationId,
            "maxcore_generation_unavailable",
          ).catch(() => undefined);
          logger.warn(
            {
              errorType: error instanceof Error ? error.name : typeof error,
              requestId: genRequest.id,
            },
            "[POST /multimodal/generate] URL media job admission failed",
          );
          return res
            .status(503)
            .json({ error: "URL media generation could not be started" });
        }
      }

      accountIntake = await beginAccountRequest();
      if (!accountIntake) {
        return res.status(503).json({
          error: "Generation request could not be saved to your account",
        });
      }
      const pkg = await handleGeneration(genRequest);
      if (!pkg || !Array.isArray(pkg.assets) || pkg.assets.length === 0) {
        throw new AIUnavailableError(
          "multimodal generation returned no validated assets",
        );
      }
      try {
        return res.json(await captureGenerationResponse(
          userId,
          "/api/multimodal/generate",
          genRequest as unknown as Record<string, unknown>,
          pkg,
          accountIntake,
        ));
      } catch (captureError) {
        logger.warn(
          {
            requestId: genRequest.id,
            errorType: captureError instanceof Error ? captureError.name : typeof captureError,
          },
          "[POST /multimodal/generate] Account result could not be updated",
        );
        return res.json(pkg);
      }
    } catch (err) {
      if (accountIntake) {
        await failGenerationRequest(
          req.user?.id,
          accountIntake.generationId,
          "maxcore_generation_unavailable",
        ).catch(() => undefined);
      }
      logger.warn(
        { errorType: err instanceof Error ? err.name : typeof err },
        "[POST /multimodal/generate]",
      );
      if (err instanceof AIUnavailableError ||
          (err instanceof MaxCoreControlError && (err.status >= 500 || err.status === 404))) {
        return res
          .status(503)
          .json({ error: "AI generation is temporarily unavailable" });
      }
      return res.status(500).json({ error: "Generation failed" });
    }
  },
);

// GET /api/multimodal/platform-rules  — return all platform rules (for maxcore and frontend)
router.get(
  "/platform-rules",
  requireAuthOnly,
  (_req: Request, res: Response) => {
    return res.json({ platformRules: PLATFORM_RULES });
  },
);

// GET /api/multimodal/platform-rules/:platform  — rules for a single platform
router.get(
  "/platform-rules/:platform",
  requireAuthOnly,
  (req: Request, res: Response) => {
    const platform = req.params.platform as Platform;
    const rules = PLATFORM_RULES[platform];
    if (!rules) {
      return res.status(404).json({ error: `Unknown platform: ${platform}` });
    }
    return res.json({ platform, rules });
  },
);

// GET /api/multimodal/packs  — list available pack definitions
router.get("/packs", requireAuthOnly, (_req: Request, res: Response) => {
  const packs = Object.entries(PACK_DEFINITIONS).map(([id, slots]) => ({
    id,
    slotCount: slots.length,
    platforms: [...new Set(slots?.map((s) => s?.platform))],
    modalities: [...new Set(slots?.map((s) => s?.modality))],
    slots: slots.map((s) => ({
      id: s.id,
      platform: s.platform,
      modality: s.modality,
      purpose: s.purpose,
    })),
  }));
  return res.json({ packs });
});

export default router;
