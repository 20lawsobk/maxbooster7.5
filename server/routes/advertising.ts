// @ts-nocheck
import { Router, Request, Response } from "express";
import { z } from "zod";
import { requireAuth, requireAuthOnly } from "../middleware/auth.js";
import { logger } from "../logger.js";
import { AIUnavailableError, requireMaxCore } from "../lib/aiSource.js";
import { storage } from "../storage.js";
import { notificationService } from "../services/notificationService.js";
import { pythonAIService } from "../services/pythonAIService.js";
import { MaxCoreAIClient } from "../services/maxcoreClient.js";
import { MaxCoreControlError } from "../services/maxcoreControlTransport.js";
import { persistGeneratedImage } from "../services/generatedImageAsset.js";
import { trustedMaxcoreOwner } from "../lib/maxcoreOwnerContext.js";
import { generateAdsDirect } from "../services/maxcoreDomainAdapter.js";
import { storageService } from "../services/storageService.js";
import {
  getMaxcoreGenerationHeaders,
  getMaxcoreOrigin,
  isAllowedMaxcoreMediaPath,
} from "../services/maxcoreConnector.js";
import { renderVideo as renderAdvancedVideo } from "../services/advancedVideoRendererService.js";
import {
  storeUploadedFile,
  handleUploadError,
  createHardenedUpload,
} from "../middleware/uploadHandler.js";
import { db } from "../db.js";
import { eq, desc, and, isNotNull, inArray } from "drizzle-orm";
import { adCampaigns, adCreatives, systemSettings } from "@shared/schema";
import { aiModelManager } from "../services/aiModelManager.js";
import { advertisingDispatchService } from "../services/advertisingDispatchService.js";
import {
  advertisingAttributionService,
  ATTRIBUTION_MODELS,
} from "../services/advertisingAttributionService.js";
import { advertisingExperimentService } from "../services/advertisingExperimentService.js";
import {
  evaluateExperiment,
  requiredSampleSize,
  wilsonInterval,
  type AttributionModel,
} from "@shared/advertisingStats";
import { socialOAuth } from "../services/socialOAuthService.js";
import {
  PROMOTABLE_CONTENT_TYPES,
  PromotableContentError,
  resolvePromotableContent,
} from "../services/promotableContentService.js";
import { OUTPUT_MODALITIES } from "@shared/types/multimodalGeneration.js";

const imageUpload = createHardenedUpload({
  maxFileSize: 10 * 1024 * 1024,
  maxFiles: 1,
  allowedMimes: ["image/jpeg", "image/png", "image/webp", "image/gif"],
  allowedExtensions: [".jpg", ".jpeg", ".png", ".webp", ".gif"],
  label: "advertising image",
});

interface AuthenticatedRequest extends Request {
  user?: { id: string };
}

export function validateOwnedStorageMediaUrl(
  rawUrl: string,
  userId: string,
  fieldName: string,
): { ok: true } | { ok: false; status: 400 | 403; error: string } {
  if (!rawUrl.startsWith("/api/storage/file/") && !rawUrl.startsWith("/api/storage/hybrid/file/")) {
    return {
      ok: false,
      status: 400,
      error: `${fieldName} must be a Pocket Dimension storage URL returned by the upload or generation service`,
    };
  }
  let decodedPath: string;
  try {
    const parsed = new URL(rawUrl, "https://maxbooster.invalid");
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return { ok: false, status: 400, error: `Invalid ${fieldName}` };
  }
  if (
    rawUrl.includes("..") ||
    decodedPath.includes("..") ||
    decodedPath.includes("\\") ||
    decodedPath.includes("\0")
  ) {
    return { ok: false, status: 400, error: `Invalid ${fieldName}` };
  }
  if (decodedPath.startsWith("/api/storage/file/")) {
    const suffix = decodedPath.slice("/api/storage/file/".length);
    if (!suffix.startsWith(`users/${userId}/`)) {
      return { ok: false, status: 403, error: "Access denied" };
    }
    return { ok: true };
  }
  if (decodedPath.startsWith("/api/storage/hybrid/file/")) {
    const suffix = decodedPath.slice("/api/storage/hybrid/file/".length);
    if (!suffix.startsWith(`${userId}/`)) {
      return { ok: false, status: 403, error: "Access denied" };
    }
    return { ok: true };
  }
  return {
    ok: false,
    status: 400,
    error: `${fieldName} must be a Pocket Dimension storage URL returned by the upload or generation service`,
  };
}

const router = Router();

export interface AdOptimizationCampaign {
  campaignId: string;
  name: string;
  platform: string;
  impressions: number;
  engagements: number;
  clicks: number;
  conversions: number;
}

/** Build the first-party MaxCore optimization request for one owned campaign. */
export function buildAdOptimizationRequest(
  userId: string,
  campaign: AdOptimizationCampaign,
) {
  return {
    user_id: userId,
    platform: campaign.platform,
    campaigns: [
      {
        run_id: campaign.campaignId,
        impressions: campaign.impressions,
        engagements: campaign.engagements,
        clicks: campaign.clicks,
        conversions: campaign.conversions,
        product: campaign.name,
      },
    ],
  };
}

export function buildAdGenerationRequest(
  userId: string,
  source: {
    title: string;
    artist: string;
    description: string;
    category: string;
    artworkUrl: string;
    sourceUrl: string;
    sourcePlatform: string;
    contentType: string;
  },
  options: {
    platform?: string;
    goal?: string;
    adType?: string;
    instruction?: string;
    contentThemes?: string[];
    intent?: unknown;
    direction?: unknown;
    context?: unknown;
    awareness?: unknown;
    connectedPlatforms?: string[];
  } = {},
) {
  const sourceContext = [
    `Selected ${source.contentType}: ${source.title}`,
    source.description,
    `Owned source: ${source.sourcePlatform} (${source.sourceUrl})`,
    source.artworkUrl ? `Artwork: ${source.artworkUrl}` : "",
    options.instruction?.trim() || "",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    user_id: userId,
    product: source.title,
    artist_name: source.artist || undefined,
    platform: options.platform || "instagram",
    goal: options.goal || "streams",
    ad_type: options.adType || "video",
    genre: source.category || undefined,
    instruction: sourceContext,
    content_themes: options.contentThemes?.length
      ? options.contentThemes
      : [source.contentType, source.title].filter(Boolean),
    intent: options.intent,
    direction: options.direction,
    context: options.context,
    awareness: options.awareness,
    connected_platforms: options.connectedPlatforms ?? [],
  };
}

export class AdvertisingRequestValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdvertisingRequestValidationError";
  }
}

export function buildImageGenerationRequest(input: {
  prompt: string;
  slots?: unknown;
  intent?: string;
  platform?: string;
  style?: string;
  aspect_ratio?: string;
  tone?: string;
  goal?: string;
  artist_name?: string;
  direction?: unknown;
  context?: unknown;
  awareness?: unknown;
}) {
  const platformAliases: Record<string, string> = {
    "google business": "google_business",
    googlebusiness: "google_business",
    "google-business": "google_business",
    twitter: "x",
    "twitter/x": "x",
  };
  const supportedPlatforms = new Set([
    "facebook",
    "instagram",
    "youtube",
    "tiktok",
    "threads",
    "google_business",
    "x",
    "linkedin",
  ]);
  const rawPlatform = String(input.platform || "").trim().toLowerCase();
  const normalizedPlatform = rawPlatform
    ? platformAliases[rawPlatform] || rawPlatform.replace(/\s+/g, "_")
    : "instagram";
  if (!supportedPlatforms.has(normalizedPlatform)) {
    throw new AdvertisingRequestValidationError(
      `Unsupported platform for image generation: ${rawPlatform}`,
    );
  }
  const platform = normalizedPlatform;
  const purpose =
    input.intent?.trim() || input.goal?.trim() || "promotional";
  const slots =
    input.slots ?? [{ id: "advertising-hero", platform, purpose }];
  const context = [
    input.tone?.trim() ? `Tone: ${input.tone.trim()}` : "",
    input.goal?.trim() ? `Goal: ${input.goal.trim()}` : "",
    input.artist_name?.trim() ? `Artist: ${input.artist_name.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    prompt: input.prompt,
    slots,
    intent: purpose,
    ...(input.style ? { style: input.style } : {}),
    ...(input.aspect_ratio ? { aspect_ratio: input.aspect_ratio } : {}),
    ...(context ? { instruction: context } : {}),
    ...(input.tone ? { mood: input.tone } : {}),
    direction: input.direction,
    context: input.context,
    awareness: input.awareness,
    ...(context
      ? {
          content_themes: [input.tone, input.goal, input.artist_name].filter(
            (value): value is string => !!value?.trim(),
          ),
        }
      : {}),
  };
}

function imageMagic(buffer: Buffer): boolean {
  return (
    (buffer.length > 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47) ||
    (buffer.length > 3 &&
      buffer[0] === 0xff &&
      buffer[1] === 0xd8 &&
      buffer[2] === 0xff) ||
    (buffer.length > 12 &&
      buffer.slice(8, 12).toString("ascii") === "WEBP") ||
    (buffer.length > 6 && buffer.slice(0, 4).toString("ascii") === "GIF8")
  );
}

/**
 * MaxCore's image inference contract has used both `url` and `image_url`,
 * while older local builds returned `path` or an `outputs` array. Keep this
 * extraction separate from URL transport: the raw MaxCore-origin URL must
 * reach mirrorGeneratedImageToPDIM so the server can fetch bytes and persist
 * them in PDIM before any browser-facing response is serialized.
 */
export function extractGeneratedImageUrl(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const response = value as {
    url?: unknown;
    image_url?: unknown;
    path?: unknown;
    outputs?: Array<{ url?: unknown }>;
  };
  const direct = [response.url, response.image_url, response.path].find(
    (candidate): candidate is string =>
      typeof candidate === "string" && candidate.trim().length > 0,
  );
  if (direct) return direct;
  return response.outputs?.find(
    (output): output is { url: string } =>
      typeof output?.url === "string" && output.url.trim().length > 0,
  )?.url ?? null;
}

/**
 * MaxCore image responses point at /uploads/images on the AI service. Resolve
 * only that service's allowed media path, validate the bytes, and immediately
 * put the result in PDIM. No local uploads directory is used or returned.
 *
 * The optional dependencies make this boundary directly behavior-testable
 * without starting a server or contacting MaxCore.
 */
export async function mirrorGeneratedImageToPDIM(
  rawUrl: string,
  deps: { fetchImpl?: typeof fetch; storage?: typeof storageService; ownerId?: string } = {},
): Promise<string> {
  const result = await persistGeneratedImage(rawUrl, deps.ownerId ?? trustedMaxcoreOwner() ?? "", deps);
  return result.url;
}

/**
 * MaxCore's content composer has returned a few valid shapes over time
 * (caption-only, hook/body/cta, or those fields nested under `data`).  Keep
 * response normalization here, at the advertisement route boundary, so a
 * valid caption is not rejected merely because MaxCore omitted optional
 * fields.  A structurally empty response remains unavailable and is never
 * presented as generated content.
 */
export function normalizeAdContent(result: unknown): unknown | null {
  let candidate: unknown =
    result && typeof result === "object" && "data" in result
      ? (result as { data?: unknown }).data
      : result;

  // Accommodate the occasional { data: { content: { ... } } } envelope
  // without accepting arbitrary metadata as generated copy.
  for (let depth = 0; depth < 3; depth += 1) {
    if (!candidate || typeof candidate !== "object") break;
    const record = candidate as Record<string, unknown>;
    if ("content" in record) {
      candidate = record.content;
      continue;
    }
    if (
      "data" in record &&
      !["caption", "hook", "body", "cta"].some(
        (field) => typeof record[field] === "string" && record[field]?.trim(),
      )
    ) {
      candidate = record.data;
    }
    break;
  }

  if (typeof candidate === "string") {
    return candidate.trim() ? candidate : null;
  }
  if (!candidate || typeof candidate !== "object") return null;

  const content = candidate as Record<string, unknown>;
  const hasUsableCopy = ["caption", "hook", "body", "cta"].some(
    (field) => typeof content[field] === "string" && content[field].trim(),
  );
  return hasUsableCopy ? content : null;
}

router.get(
  "/campaigns",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const campaigns = await storage.getAdvertisingCampaigns(userId);
      res.json(campaigns);
    } catch (error) {
      logger.warn({ err: error }, "Failed to get campaigns:");
      res.status(500).json({ error: "Failed to get campaigns" });
    }
  },
);

router.get(
  "/ai-insights",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const campaigns = await storage.getAdvertisingCampaigns(userId);
      // This product dispatches organic posts only. There is no spend or
      // budget surface to report.
      res.json({
        totalCampaigns: campaigns.length,
        activeCampaigns: campaigns.filter(
          (campaign) => campaign.status === "active",
        ).length,
      });
    } catch (error) {
      logger.warn({ err: error }, "Failed to get AI insights:");
      res.status(500).json({ error: "Failed to get AI insights" });
    }
  },
);

router.get(
  "/audience-segments",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const segments = await storage.getAudienceSegments(userId);
      res.json({ segments });
    } catch (error) {
      logger.warn({ err: error }, "Failed to get audience segments:");
      res.status(500).json({ error: "Failed to get audience segments" });
    }
  },
);

router.get(
  "/creative-fatigue",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const creatives = await storage.getCreativeFatigue(userId);
      res.json({ creatives });
    } catch (error) {
      logger.warn({ err: error }, "Failed to get creative fatigue:");
      res.status(500).json({ error: "Failed to get creative fatigue" });
    }
  },
);

router.patch(
  "/creatives/:creativeId",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const { creativeId } = req.params as Record<string, string>;
      const { action } = req.body as {
        action: "refresh" | "pause" | "resume" | "archive" | string;
      };

      if (
        !action ||
        !["refresh", "pause", "resume", "archive"].includes(action)
      ) {
        return res
          .status(400)
          .json({
            error:
              "Invalid action. Must be one of: refresh, pause, resume, archive",
          });
      }

      const [existing] = await db
        .select()
        .from(adCreatives)
        .where(
          and(eq(adCreatives.id, creativeId), eq(adCreatives.userId, userId)),
        )
        .limit(1);

      if (!existing) {
        return res.status(404).json({ error: "Creative not found" });
      }

      const statusMap: Record<string, string> = {
        refresh: "active",
        pause: "paused",
        resume: "active",
        archive: "archived",
      };

      const newStatus = statusMap[action] ?? existing?.status ?? "active";

      const performanceUpdate =
        action === "refresh"
          ? {
              ...((existing?.performance as Record<string, any>) ?? {}),
              fatigueResetAt: new Date().toISOString(),
            }
          : existing?.performance;

      const [updated] = await db
        .update(adCreatives)
        .set({ status: newStatus, performance: performanceUpdate })
        .where(
          and(eq(adCreatives.id, creativeId), eq(adCreatives.userId, userId)),
        )
        .returning();

      return res.json({
        creative: updated,
        message: `Creative ${action === "refresh" ? "refreshed" : action + "d"} successfully`,
      });
    } catch (error) {
      logger.warn({ err: error }, "Failed to update creative:");
      return res.status(500).json({ error: "Failed to update creative" });
    }
  },
);

router.get(
  "/lookalike-audiences",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const audiences = await storage.getLookalikeAudiences(userId);
      res.json({ audiences });
    } catch (error) {
      logger.warn({ err: error }, "Failed to get lookalike audiences:");
      res.status(500).json({ error: "Failed to get lookalike audiences" });
    }
  },
);

router.post(
  "/lookalike-audiences",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const { name, sourceAudience, targetPlatforms, estimatedSize, status } =
        req.body;
      if (!name) {
        return res.status(400).json({ error: "Audience name is required" });
      }
      const existing = await storage.getLookalikeAudiences(userId);
      const newAudience = {
        id: `aud_${Date.now()}`,
        name,
        sourceAudience: sourceAudience || "Custom Audience",
        targetPlatforms: targetPlatforms || [],
        estimatedSize: estimatedSize || 0,
        status: status || "building",
        createdAt: new Date().toISOString(),
      };
      const updated = [...existing, newAudience];
      await db
        .insert(systemSettings)
        .values({
          key: `lookalike_audiences:${userId}`,
          value: updated as unknown as Record<string, unknown>,
        })
        .onConflictDoUpdate({
          target: systemSettings.key,
          set: { value: updated as unknown as Record<string, unknown> },
        });
      res.status(201).json(newAudience);
    } catch (error) {
      logger.warn({ err: error }, "Failed to create lookalike audience:");
      res.status(500).json({ error: "Failed to create lookalike audience" });
    }
  },
);

router.patch(
  "/lookalike-audiences/:id",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const { id } = req.params as Record<string, string>;
      const existing = await storage.getLookalikeAudiences(userId);
      const idx = existing?.findIndex(
        (a: Record<string, unknown>) => a?.id === id,
      );
      if (idx === -1) {
        return res.status(404).json({ error: "Audience not found" });
      }
      const { name, sourceAudience, targetPlatforms, estimatedSize, status } =
        req.body;
      existing[idx] = {
        ...existing[idx],
        ...(name !== undefined && { name }),
        ...(sourceAudience !== undefined && { sourceAudience }),
        ...(targetPlatforms !== undefined && { targetPlatforms }),
        ...(estimatedSize !== undefined && { estimatedSize }),
        ...(status !== undefined && { status }),
        id,
      };
      await db
        .insert(systemSettings)
        .values({
          key: `lookalike_audiences:${userId}`,
          value: existing as unknown as Record<string, unknown>,
        })
        .onConflictDoUpdate({
          target: systemSettings.key,
          set: { value: existing as unknown as Record<string, unknown> },
        });
      res.json(existing[idx]);
    } catch (error) {
      logger.warn({ err: error }, "Failed to update lookalike audience:");
      res.status(500).json({ error: "Failed to update lookalike audience" });
    }
  },
);

router.get(
  "/forecasts",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const forecasts = await storage.getAdvertisingForecasts(userId);
      res.json({ forecasts: forecasts ? [forecasts] : [] });
    } catch (error) {
      logger.warn({ err: error }, "Failed to get forecasts:");
      res.status(500).json({ error: "Failed to get forecasts" });
    }
  },
);

router.get(
  "/competitor-insights",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const insights = await storage.getCompetitorInsights(userId);
      res.json({ insights });
    } catch (error) {
      logger.warn({ err: error }, "Failed to get competitor insights:");
      res.status(500).json({ error: "Failed to get competitor insights" });
    }
  },
);

router.get("/ab-tests", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user!.id;
    const creatives = await db
      .select()
      .from(adCreatives)
      .where(eq(adCreatives.userId, userId))
      .orderBy(desc(adCreatives.createdAt))
      .limit(100);

    // A campaign with two or more attached creatives is an A/B test.  The
    // campaign builder previously persisted that relationship only in
    // ad_campaigns.creative_ids, while this endpoint looked exclusively for a
    // legacy JSON variants field, so legitimate tests never appeared.
    const groups = new Map<string, typeof creatives>();
    for (const creative of creatives) {
      if (!creative.campaignId) continue;
      const group = groups.get(creative.campaignId) ?? [];
      group.push(creative);
      groups.set(creative.campaignId, group);
    }

    const normalizeVariant = (creative: (typeof creatives)[number]) => {
      const performance =
        (creative.performance as Record<string, unknown> | null) ?? {};
      const impressions = Math.max(0, Number(performance.impressions ?? 0) || 0);
      const clicks = Math.min(
        impressions,
        Math.max(0, Number(performance.clicks ?? 0) || 0),
      );
      const engagements = Math.max(
        0,
        Number(performance.engagements ?? 0) || 0,
      );
      const conversions = Math.max(
        0,
        Number(performance.conversions ?? 0) || 0,
      );
      const interval = wilsonInterval(clicks, impressions);
      return {
        id: creative.id,
        name: creative.name,
        headline: creative.headline ?? "",
        description: creative.description ?? "",
        cta: creative.callToAction ?? "",
        imageUrl: creative.thumbnailUrl ?? creative.mediaUrl ?? undefined,
        status: creative.status ?? "draft",
        impressions,
        clicks,
        engagements,
        conversions,
        ctr: impressions > 0 ? (clicks / impressions) * 100 : 0,
        conversionRate: clicks > 0 ? (conversions / clicks) * 100 : 0,
        // Wilson lower bound: the rate we can defend at 95%, not the raw rate.
        confidence: Math.round(interval.low * 10_000) / 100,
        predictionScore: 0,
        aiScore: 0,
        revenue: Number(performance.revenue ?? 0),
        createdAt: creative.createdAt,
      };
    };

    const tests = Array.from(groups.entries())
      .filter(([, variants]) => variants.length > 1)
      .map(([campaignId, variants]) => {
        const normalized = variants.map(normalizeVariant);
        const sampleSize = normalized.reduce(
          (total, variant) => total + variant.impressions,
          0,
        );
        const startDate =
          variants
            .map((variant) => variant.createdAt)
            .filter(Boolean)
            .sort()[0] ?? null;
        const decision = evaluateExperiment(
          normalized.map((variant) => ({
            key: variant.id,
            trials: variant.impressions,
            successes: variant.clicks,
          })),
          {
            startedAt: startDate,
            minRuntimeHours: 24,
            minSampleSize: 100,
          },
        );
        return {
          id: campaignId,
          campaignId,
          name: `Campaign creative test`,
          status: variants.some((variant) => variant.status === "active")
            ? "running"
            : "draft",
          startDate,
          variants: normalized,
          statisticalSignificance:
            decision.pValue == null
              ? 0
              : Math.round((1 - decision.pValue) * 10_000) / 100,
          confidence: Math.round(decision.confidence * 10_000) / 100,
          decision: decision.decision,
          winnerId: decision.winnerKey,
          lift: decision.lift,
          pValue: decision.pValue,
          reason: decision.reason,
          sampleSize,
          targetSampleSize:
            decision.requiredSampleSize > 0
              ? decision.requiredSampleSize * normalized.length
              : requiredSampleSize(0.02, 0.01) * normalized.length,
        };
      });

    res.json({ tests });
  } catch (error) {
    logger.warn({ err: error }, "Failed to get A/B tests:");
    res.status(500).json({ error: "Failed to get A/B tests" });
  }
});

router.post(
  "/campaigns",
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = req.user!.id;
      const {
        name,
        platform: platformDirect,
        objective,
        startDate,
        endDate,
        targetAudience,
        creativeIds,
        creativeMediaUrl,
        duration,
      } = req.body;
      const platform =
        platformDirect ||
        (Array.isArray(targetAudience?.platforms) &&
        targetAudience?.platforms.length > 0
          ? targetAudience?.platforms[0]
          : null);

      if (!name || typeof name !== "string") {
        return res.status(400).json({ error: "Campaign name is required" });
      }
      if (!platform || typeof platform !== "string") {
        return res
          .status(400)
          .json({
            error:
              "Platform is required — select at least one platform in the targeting section",
          });
      }

      const platforms =
        Array.isArray(targetAudience?.platforms) &&
        targetAudience?.platforms.length > 0
          ? targetAudience?.platforms
          : [platform];
      if (
        !platforms.every(
          (candidate) =>
            typeof candidate === "string" && candidate.trim().length > 0,
        )
      ) {
        return res.status(400).json({ error: "All target platforms must be valid strings" });
      }
      const normalizedPlatforms = [
        ...new Set(platforms.map((candidate) => candidate.trim().toLowerCase())),
      ];
      // Activation can only publish through these providers. Rejecting an
      // unsupported target here is actionable; failing at activation is not.
      const publishablePlatforms = new Set([
        "twitter",
        "x",
        "facebook",
        "instagram",
        "linkedin",
        "tiktok",
        "threads",
      ]);
      const unsupportedPlatforms = normalizedPlatforms.filter(
        (candidate) => !publishablePlatforms.has(candidate),
      );
      if (unsupportedPlatforms.length > 0) {
        return res.status(400).json({
          error: `Unsupported campaign platform(s): ${unsupportedPlatforms.join(", ")}. Supported: ${[...publishablePlatforms].join(", ")}.`,
        });
      }
      if (
        targetAudience?.ageMin !== undefined &&
        (!Number.isInteger(targetAudience.ageMin) ||
          targetAudience.ageMin < 13 ||
          targetAudience.ageMin > 100)
      ) {
        return res.status(400).json({ error: "Target minimum age must be a whole number between 13 and 100" });
      }
      if (
        targetAudience?.ageMax !== undefined &&
        (!Number.isInteger(targetAudience.ageMax) ||
          targetAudience.ageMax < 13 ||
          targetAudience.ageMax > 100)
      ) {
        return res.status(400).json({ error: "Target maximum age must be a whole number between 13 and 100" });
      }
      if (
        targetAudience?.ageMin !== undefined &&
        targetAudience?.ageMax !== undefined &&
        targetAudience.ageMin > targetAudience.ageMax
      ) {
        return res.status(400).json({ error: "Target minimum age cannot exceed target maximum age" });
      }

      const selectedCreativeIds = Array.isArray(creativeIds)
        ? [...new Set(creativeIds.filter((id) => typeof id === "string"))]
        : [];
      if (creativeMediaUrl !== undefined && typeof creativeMediaUrl !== "string") {
        return res.status(400).json({ error: "creativeMediaUrl must be a string" });
      }
      const parsedDuration =
        duration === undefined ? null : Number(duration);
      if (
        parsedDuration !== null &&
        (!Number.isInteger(parsedDuration) ||
          parsedDuration < 1 ||
          parsedDuration > 30)
      ) {
        return res.status(400).json({ error: "Duration must be a whole number between 1 and 30 days" });
      }
      const campaignStartDate = startDate ? new Date(startDate) : new Date();
      if (Number.isNaN(campaignStartDate.getTime())) {
        return res.status(400).json({ error: "startDate must be a valid date" });
      }
      const campaignEndDate = endDate
        ? new Date(endDate)
        : parsedDuration !== null
          ? new Date(campaignStartDate.getTime() + parsedDuration * 24 * 60 * 60 * 1000)
          : null;
      if (campaignEndDate && Number.isNaN(campaignEndDate.getTime())) {
        return res.status(400).json({ error: "endDate must be a valid date" });
      }
      if (campaignEndDate && campaignEndDate <= campaignStartDate) {
        return res.status(400).json({ error: "endDate must be after startDate" });
      }
      if (creativeMediaUrl) {
        const mediaCheck = validateOwnedStorageMediaUrl(
          creativeMediaUrl,
          userId,
          "creativeMediaUrl",
        );
        if (!mediaCheck.ok) {
          return res.status(mediaCheck.status).json({ error: mediaCheck.error });
        }
      }

      if (selectedCreativeIds.length > 0) {
        const ownedCreatives = await db
          .select({ id: adCreatives.id })
          .from(adCreatives)
          .where(
            and(
              eq(adCreatives.userId, userId),
              inArray(adCreatives.id, selectedCreativeIds),
            ),
          );
        if (ownedCreatives.length !== selectedCreativeIds.length) {
          return res.status(400).json({
            error: "One or more selected creatives do not exist or are not yours",
          });
        }
      }

      const [campaign] = await db
        .insert(adCampaigns)
        .values({
          userId,
          name,
          platform: platform.trim().toLowerCase(),
          objective: objective || null,
          startDate: campaignStartDate,
          endDate: campaignEndDate,
          targetAudience: targetAudience || null,
          creativeIds: selectedCreativeIds,
          // The schema has one primary platform column. Preserve every platform
          // selected in the builder so activation can actually fan out to each
          // connected target instead of silently delivering only to the first.
          metadata: { fanOutPlatforms: normalizedPlatforms },
          // A campaign cannot be active until a post actually reaches a
          // connected account. The activation endpoint performs that dispatch.
          status: "draft",
        })
        .returning();

      // Creatives selected in the campaign builder must be linked in both
      // directions.  The previous implementation only populated the campaign
      // array, leaving every creative unassigned and invisible to downstream
      // performance and A/B-test queries.
      if (selectedCreativeIds.length > 0) {
        await db
          .update(adCreatives)
          .set({ campaignId: campaign.id })
          .where(
            and(
              eq(adCreatives.userId, userId),
              inArray(adCreatives.id, selectedCreativeIds),
            ),
          );
      }
      if (creativeMediaUrl) {
        const [creative] = await db
          .insert(adCreatives)
          .values({
            userId,
            campaignId: campaign.id,
            name: `${name} image creative`,
            type: "image",
            mediaUrl: creativeMediaUrl,
            thumbnailUrl: creativeMediaUrl,
            status: "draft",
          })
          .returning({ id: adCreatives.id });
        selectedCreativeIds.push(creative.id);
        await db
          .update(adCampaigns)
          .set({ creativeIds: selectedCreativeIds })
          .where(eq(adCampaigns.id, campaign.id));
        campaign.creativeIds = selectedCreativeIds;
      }

      // Notify and warm the per-user recommendation model after persistence.
      // Dispatch remains an explicit, owned activation action.
      setImmediate(async () => {
        try {
          await notificationService?.sendAdCampaignCreatedNotification(
            userId,
            name,
          );
        } catch (err) {
          logger.warn({ err: err }, "Ad campaign created notification error:");
        }

        try {
          // Warm up the per-user MaxCore advertising AI model
          const advertisingModel =
            await aiModelManager?.getAdvertisingAutopilot(userId);
          await advertisingModel?.generateCampaignRecommendations(
            objective || "awareness",
            null,
          );
          logger.info(
            { userId, campaignId: campaign.id },
            "MaxCore ad model primed for new campaign",
          );
        } catch (err) {
          logger.warn({ err }, "MaxCore ad model priming error (non-fatal):");
        }

      });

      res.status(201).json({ success: true, campaign });
    } catch (error) {
      logger.warn({ err: error }, "Failed to create campaign:");
      res.status(500).json({ error: "Failed to create campaign" });
    }
  },
);

router.post(
  "/campaigns/:id/activate",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    const result = await advertisingDispatchService.activateCampaign(
      req.params.id,
      req.user!.id,
    );
    if (!result.success || (result.results?.postsCreated ?? 0) === 0) {
      const status = result.code === "AD_ENGINE_UNAVAILABLE" ? 503 : 409;
      return res.status(status).json(result);
    }
    return res.json(result);
  },
);

router.patch(
  "/campaigns/:id",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const { id } = req.params as Record<string, string>;

      const [existing] = await db
        .select()
        .from(adCampaigns)
        .where(and(eq(adCampaigns.id, id), eq(adCampaigns.userId, userId)))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ error: "Campaign not found" });
      }

      const {
        name,
        objective,
        startDate,
        endDate,
        targetAudience,
        status,
      } = (req.body ?? {}) as Record<string, unknown>;

      const updates: Record<string, unknown> = { updatedAt: new Date() };

      if (name !== undefined) {
        if (typeof name !== "string" || !name.trim()) {
          return res
            .status(400)
            .json({ error: "Campaign name cannot be empty" });
        }
        updates.name = name;
      }

      if (objective !== undefined) {
        updates.objective = objective || null;
      }

      if (startDate !== undefined) {
        const parsedStartDate = startDate ? new Date(startDate as string) : null;
        if (parsedStartDate && Number.isNaN(parsedStartDate.getTime())) {
          return res.status(400).json({ error: "startDate must be a valid date" });
        }
        updates.startDate = parsedStartDate;
      }

      if (endDate !== undefined) {
        const parsedEndDate = endDate ? new Date(endDate as string) : null;
        if (parsedEndDate && Number.isNaN(parsedEndDate.getTime())) {
          return res.status(400).json({ error: "endDate must be a valid date" });
        }
        updates.endDate = parsedEndDate;
      }

      const effectiveStartDate =
        updates.startDate === undefined ? existing.startDate : updates.startDate;
      const effectiveEndDate =
        updates.endDate === undefined ? existing.endDate : updates.endDate;
      if (
        effectiveStartDate &&
        effectiveEndDate &&
        new Date(effectiveEndDate as Date).getTime() <=
          new Date(effectiveStartDate as Date).getTime()
      ) {
        return res.status(400).json({ error: "endDate must be after startDate" });
      }

      if (targetAudience !== undefined) {
        updates.targetAudience = targetAudience;
      }

      if (status !== undefined) {
        const validStatuses = ["active", "paused", "completed", "draft"];
        if (typeof status !== "string" || !validStatuses.includes(status)) {
          return res.status(400).json({
            error: `Invalid status. Must be one of: ${validStatuses.join(", ")}`,
          });
        }
        // A campaign may only become active by actually posting to a
        // connected account (see POST /campaigns/:id/activate, which sets
        // status:"active" solely when successfulPosts > 0). Allowing this
        // generic PATCH to set status:"active" directly would let a
        // campaign claim to be running with zero real posts, and would
        // then permanently block the real activation endpoint (it refuses
        // to re-activate a campaign that is already "active").
        if (status === "active" && existing.status !== "active") {
          return res.status(400).json({
            error:
              "Campaigns can only become active through POST /campaigns/:id/activate, which posts to your connected accounts before marking the campaign active.",
          });
        }
        updates.status = status;
      }

      const [updated] = await db
        .update(adCampaigns)
        .set(updates)
        .where(and(eq(adCampaigns.id, id), eq(adCampaigns.userId, userId)))
        .returning();

      res.json({ success: true, campaign: updated });
    } catch (error) {
      logger.warn({ err: error }, "Failed to update campaign:");
      res.status(500).json({ error: "Failed to update campaign" });
    }
  },
);

router.delete(
  "/campaigns/:id",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const { id } = req.params as Record<string, string>;

      const [existing] = await db
        .select()
        .from(adCampaigns)
        .where(and(eq(adCampaigns.id, id), eq(adCampaigns.userId, userId)))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ error: "Campaign not found" });
      }

      await db
        .update(adCreatives)
        .set({ campaignId: null })
        .where(
          and(eq(adCreatives.campaignId, id), eq(adCreatives.userId, userId)),
        );

      await db
        .delete(adCampaigns)
        .where(and(eq(adCampaigns.id, id), eq(adCampaigns.userId, userId)));

      res.json({ success: true });
    } catch (error) {
      logger.warn({ err: error }, "Failed to delete campaign:");
      res.status(500).json({ error: "Failed to delete campaign" });
    }
  },
);

router.post(
  "/creatives",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const { name, type, mediaUrl, thumbnailUrl } = (req.body ?? {}) as Record<
        string,
        unknown
      >;

      if (!mediaUrl || typeof mediaUrl !== "string") {
        return res.status(400).json({ error: "mediaUrl is required" });
      }
      if (type !== "image" && type !== "video") {
        return res
          .status(400)
          .json({ error: "type must be 'image' or 'video'" });
      }
      const mediaCheck = validateOwnedStorageMediaUrl(mediaUrl, userId, "mediaUrl");
      if (!mediaCheck.ok) {
        return res.status(mediaCheck.status).json({ error: mediaCheck.error });
      }
      if (thumbnailUrl !== undefined && thumbnailUrl !== null) {
        if (typeof thumbnailUrl !== "string") {
          return res.status(400).json({
            error:
              "thumbnailUrl must be a Pocket Dimension storage URL returned by the upload or generation service",
          });
        }
        const thumbCheck = validateOwnedStorageMediaUrl(
          thumbnailUrl,
          userId,
          "thumbnailUrl",
        );
        if (!thumbCheck.ok) {
          return res.status(thumbCheck.status).json({ error: thumbCheck.error });
        }
      }

      const [creative] = await db
        .insert(adCreatives)
        .values({
          userId,
          campaignId: null,
          name:
            typeof name === "string" && name.trim()
              ? name
              : `AI ${type} creative`,
          type,
          mediaUrl,
          thumbnailUrl: typeof thumbnailUrl === "string" ? thumbnailUrl : null,
          status: "draft",
        })
        .returning();

      res.status(201).json({ success: true, creative });
    } catch (error) {
      logger.warn({ err: error }, "Failed to create creative:");
      res.status(500).json({ error: "Failed to create creative" });
    }
  },
);

router.post(
  "/upload-image",
  requireAuth,
  imageUpload.single("image"),
  handleUploadError,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const file = req.file;
      if (!file) {
        return res
          .status(400)
          .json({
            error:
              'Image file required. Send as multipart/form-data with field name "image".',
          });
      }
      const { url, key } = await storeUploadedFile(file, userId, "images");
      res.json({ success: true, url, key });
    } catch (error) {
      logger.warn({ err: error }, "Failed to upload ad image:");
      res.status(500).json({ error: "Failed to upload image" });
    }
  },
);

// Advertising autopilot status — returns isRunning, config, modelStatus + campaign organic metrics
router.get("/status", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user!.id;

    const [campaigns, autopilotConfig, advertisingModel] = await Promise.all([
      db
        .select({
          platform: adCampaigns.platform,
          status: adCampaigns.status,
          organicMetrics: adCampaigns.organicMetrics,
        })
        .from(adCampaigns)
        .where(eq(adCampaigns.userId, userId))
        .limit(100),
      storage.getAdvertisingAutopilotConfig(userId),
      aiModelManager.getAdvertisingAutopilot(userId),
    ]);

    const activeCampaigns = campaigns?.filter((c) => c?.status === "active");
    const connectedPlatforms = [
      ...new Set(activeCampaigns?.map((c) => c?.platform)),
    ];
    const totalOrganicReach = campaigns?.reduce((sum, c) => {
      const metrics = (c?.organicMetrics || {}) as Record<string, unknown>;
      return sum + Number(metrics.totalReach ?? 0);
    }, 0);
    res.json({
      // A real dedicated advertising-autopilot worker exists
      // (advertisingAutopilotRunner.ts, ticked every 30 min by
      // autonomousJobScheduler.ts) and is genuinely reachable via /start —
      // report its actual persisted state instead of a hardcoded value.
      isRunning: Boolean(
        (autopilotConfig as { enabled?: boolean; isRunning?: boolean } | null)
          ?.enabled &&
          (autopilotConfig as { isRunning?: boolean } | null)?.isRunning,
      ),
      automationAvailable: true,
      config: autopilotConfig || null,
      status: {
        campaignStatus: activeCampaigns.length > 0 ? "active" : "inactive",
        connectedPlatforms,
        activeCampaigns: activeCampaigns.length,
        totalOrganicReach,
      },
      modelStatus: {
        trained: advertisingModel.getIsTrained(),
        version: advertisingModel.getVersion(),
        authority: "MaxCore",
      },
    });
  } catch (error) {
    logger.warn({ err: error }, "Failed to get advertising status:");
    res.status(500).json({ error: "Failed to get status" });
  }
});

// Start advertising autopilot
router.post("/start", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user!.id;
    // The dedicated advertising-autopilot worker (advertisingAutopilotRunner.ts)
    // is genuinely scheduled every 30 min by autonomousJobScheduler.ts and only
    // acts on users whose persisted config has enabled+isRunning true. Flip
    // that real switch instead of claiming no worker exists.
    const existing = await storage.getAdvertisingAutopilotConfig(userId);
    const requiredFields = [
      "platforms",
      "campaignObjective",
      "campaignFrequency",
      "brandVoice",
      "contentTypes",
      "mediaTypes",
      "dailyPostLimit",
      "autoPublish",
      "optimalTimesOnly",
      "crossPlatformCampaigns",
    ];
    const missingFields = requiredFields.filter(
      (field) => existing?.[field] === undefined,
    );
    if (missingFields.length > 0) {
      return res.status(400).json({
        error: "Save a complete autopilot configuration before starting",
        missingFields,
      });
    }
    const organicConfig = Object.fromEntries(
      [...ORGANIC_CONFIG_FIELDS]
        .filter((field) => existing?.[field] !== undefined)
        .map((field) => [field, existing[field]]),
    );
    const validationError = validateOrganicConfig(organicConfig);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }
    const config = { ...existing, enabled: true, isRunning: true };
    await storage.saveAdvertisingAutopilotConfig(userId, config);
    logger.info(`▶️ Advertising autopilot started for user ${userId}`);
    res.json({
      success: true,
      message: "Advertising autopilot started",
      config,
    });
  } catch (error) {
    logger.warn({ err: error }, "Failed to start advertising autopilot:");
    res.status(500).json({ error: "Failed to start advertising autopilot" });
  }
});

// Stop advertising autopilot
router.post("/stop", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user!.id;
    let config = await storage.getAdvertisingAutopilotConfig(userId);
    config = { ...(config || {}), isRunning: false, enabled: false };
    await storage.saveAdvertisingAutopilotConfig(userId, config);
    logger.info(`⏸️ Advertising autopilot paused for user ${userId}`);
    res.json({ success: true, message: "Advertising autopilot paused" });
  } catch (error) {
    logger.warn({ err: error }, "Failed to stop advertising autopilot:");
    res.status(500).json({ error: "Failed to stop advertising autopilot" });
  }
});

const ORGANIC_PLATFORMS = new Set(["facebook", "instagram", "twitter", "tiktok", "youtube", "linkedin", "threads"]);
const ORGANIC_OBJECTIVES = new Set(["awareness", "engagement", "conversions", "traffic", "viral"]);
const ORGANIC_FREQUENCIES = new Set(["hourly", "twice-daily", "daily", "every-2-days", "weekly"]);
const ORGANIC_CONTENT_TYPES = new Set(PROMOTABLE_CONTENT_TYPES);
const ORGANIC_MEDIA_TYPES = new Set<string>(OUTPUT_MODALITIES);
const ORGANIC_BRAND_VOICES = new Set(["professional", "casual", "energetic", "informative"]);
const ORGANIC_CONFIG_FIELDS = new Set([
  "enabled",
  "platforms",
  "campaignObjective",
  "campaignFrequency",
  "brandVoice",
  "contentTypes",
  "mediaTypes",
  "dailyPostLimit",
  "autoPublish",
  "optimalTimesOnly",
  "crossPlatformCampaigns",
]);
function validateOrganicConfig(body: any): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "Configuration must be an object";
  const unsupportedField = Object.keys(body).find((key) => !ORGANIC_CONFIG_FIELDS.has(key));
  if (unsupportedField) return `Unsupported advertising autopilot setting: ${unsupportedField}`;
  if (body.platforms !== undefined && (!Array.isArray(body.platforms) || body.platforms.length === 0 ||
      body.platforms.some((p: unknown) => typeof p !== "string" || !ORGANIC_PLATFORMS.has(p)))) return "platforms must contain supported connected-platform identifiers";
  if (body.contentTypes !== undefined && (!Array.isArray(body.contentTypes) || body.contentTypes.length === 0 || body.contentTypes.some((t: unknown) => typeof t !== "string" || !ORGANIC_CONTENT_TYPES.has(t)))) return "contentTypes must include at least one supported promotable content type";
  if (body.mediaTypes !== undefined && (!Array.isArray(body.mediaTypes) || body.mediaTypes.length === 0 || body.mediaTypes.some((t: unknown) => typeof t !== "string" || !ORGANIC_MEDIA_TYPES.has(t)))) return "mediaTypes contains an unsupported media type";
  if (body.campaignObjective !== undefined && !ORGANIC_OBJECTIVES.has(body.campaignObjective)) return "Unsupported organic objective";
  if (body.campaignFrequency !== undefined && !ORGANIC_FREQUENCIES.has(body.campaignFrequency)) return "Unsupported campaign frequency";
  if (body.brandVoice !== undefined && !ORGANIC_BRAND_VOICES.has(body.brandVoice)) return "Unsupported brand voice";
  if (body.dailyPostLimit !== undefined && (!Number.isInteger(body.dailyPostLimit) || body.dailyPostLimit < 0)) return "dailyPostLimit must be a non-negative integer";
  for (const key of ["enabled", "autoPublish", "optimalTimesOnly", "crossPlatformCampaigns"]) {
    if (body[key] !== undefined && typeof body[key] !== "boolean") return `${key} must be boolean`;
  }
  return null;
}

// Configure advertising autopilot
router.post(
  "/configure",
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = req.user!.id;
      const validationError = validateOrganicConfig(req.body);
      if (validationError) return res.status(400).json({ error: validationError });
      const existing = await storage.getAdvertisingAutopilotConfig(userId);
      // Extract only known autopilot config fields — never spread the entire body.
      const {
        enabled,
        platforms,
        campaignObjective,
        campaignFrequency,
        brandVoice,
        contentTypes,
        mediaTypes,
        dailyPostLimit,
        autoPublish,
        optimalTimesOnly,
        crossPlatformCampaigns,
      } = req.body;
      const patch = Object.fromEntries(
        Object.entries({
          enabled,
          platforms,
          campaignObjective,
          campaignFrequency,
          brandVoice,
          contentTypes,
          mediaTypes,
          dailyPostLimit,
          autoPublish,
          optimalTimesOnly,
          crossPlatformCampaigns,
        }).filter(([, v]) => v !== undefined),
      );
      const config = { ...(existing || {}), ...patch };
      for (const legacyField of [
        "ageMin",
        "ageMax",
        "interests",
        "locations",
        "algorithmicTargeting",
        "engagementThreshold",
        "minConfidenceThreshold",
        "viralOptimization",
        "autoAnalyzeBeforePosting",
      ]) {
        delete (config as Record<string, unknown>)[legacyField];
      }
      await storage.saveAdvertisingAutopilotConfig(userId, config);
      logger.info(`⚙️ Advertising autopilot configured for user ${userId}`);
      res.json({
        success: true,
        message: "Advertising autopilot configuration updated",
        config,
      });
    } catch (error) {
      logger.warn({ err: error }, "Failed to configure advertising autopilot:");
      res
        .status(500)
        .json({ error: "Failed to configure advertising autopilot" });
    }
  },
);

// Variants endpoint
router.get("/variants", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user!.id;
    const creatives = await db
      .select()
      .from(adCreatives)
      .where(eq(adCreatives.userId, userId))
      .orderBy(desc(adCreatives.createdAt))
      .limit(100);

    const variants = creatives.flatMap((creative) => {
      const performance =
        (creative.performance as Record<string, unknown> | null) ?? {};
      const impressions = Number(performance.impressions ?? 0);
      const clicks = Number(performance.clicks ?? 0);
      const conversions = Number(performance.conversions ?? 0);

      const persistedCreative = creative.campaignId
        ? [
            {
              id: creative.id,
              creativeId: creative.id,
              creativeName: creative.name,
              name: creative.name,
              headline: creative.headline ?? "",
              description: creative.description ?? "",
              cta: creative.callToAction ?? "",
              imageUrl: creative.thumbnailUrl ?? creative.mediaUrl ?? undefined,
              status: creative.status ?? "draft",
              impressions,
              clicks,
              conversions,
              ctr: impressions > 0 ? (clicks / impressions) * 100 : 0,
              conversionRate: clicks > 0 ? (conversions / clicks) * 100 : 0,
              confidence: 0,
              predictionScore: 0,
              createdAt: creative.createdAt,
            },
          ]
        : [];

      const legacyVariants = Array.isArray(creative.variants)
        ? (creative.variants as Record<string, unknown>[]).map((variant, idx) => ({
            id: `${creative.id}-v${idx}`,
            creativeId: creative.id,
            creativeName: creative.name,
            variantIndex: idx,
            ...variant,
          }))
        : [];
      return [...persistedCreative, ...legacyVariants];
    });

    res.json({ variants });
  } catch (error) {
    logger.warn({ err: error }, "Failed to get variants:");
    res.status(500).json({ error: "Failed to get variants" });
  }
});

// Attribution endpoints — derive from campaign data
router.get(
  "/attribution/channels",
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = req.user!.id;
      const campaigns = await db
        .select({
          platform: adCampaigns.platform,
          status: adCampaigns.status,
          performance: adCampaigns.performance,
        })
        .from(adCampaigns)
        .where(eq(adCampaigns.userId, userId))
        .limit(200);

      const channelMap = new Map<
        string,
        {
          organicReach: number;
          conversions: number;
          engagements: number;
          campaigns: number;
        }
      >();
      for (const c of campaigns) {
        const perf = (c?.performance || {}) as Record<string, unknown>;
        const entry = channelMap?.get(c?.platform) || {
          organicReach: 0,
          conversions: 0,
          engagements: 0,
          campaigns: 0,
        };
        entry.organicReach += Number(perf?.organicReach || perf?.reach || 0);
        entry.conversions += Number(perf?.conversions || 0);
        entry.engagements += Number(perf?.engagements || perf?.likes || 0);
        entry.campaigns += 1;
        channelMap?.set(c?.platform, entry);
      }

      // Model credit comes from ordered first-party touchpoints. Campaign
      // aggregates alone are not a journey and never receive model credit.
      const summary = await advertisingAttributionService.summary(userId, {
        windowDays: 30,
        model: "position-based",
      });
      const channelMap2 = new Map(
        summary.channels.map((channel) => [channel.channel, channel]),
      );
      const channels = Array.from(channelMap?.entries()).map(
        ([platform, data]) => {
          const measured = channelMap2.get(platform);
          return {
            channel: platform,
            platform,
            color: undefined,
            organicReach: data.organicReach,
            conversions: measured?.conversions ?? data.conversions,
            engagements: data.engagements,
            campaigns: data.campaigns,
            revenue: measured?.revenue ?? 0,
            assists: measured?.assists ?? 0,
            avgTouchpoints: 0,
            firstTouch: measured?.firstClick ?? 0,
            lastTouch: measured?.lastClick ?? 0,
            linear: measured?.linear ?? 0,
            timeDecay: measured?.timeDecay ?? 0,
            positionBased: measured?.positionBased ?? 0,
            dataDriven: measured?.positionBased ?? 0,
            credit: measured?.credit ?? 0,
          };
        },
      );

      res.json({
        channels,
        totals: summary.totals,
        models: summary.models,
        source: summary.source,
      });
    } catch (error) {
      logger.warn({ err: error }, "Failed to get attribution channels:");
      res.status(500).json({ error: "Failed to get attribution channels" });
    }
  },
);

router.get(
  "/attribution/paths",
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = req.user!.id;
      const campaigns = await db
        .select({
          platform: adCampaigns.platform,
          objective: adCampaigns.objective,
          performance: adCampaigns.performance,
        })
        .from(adCampaigns)
        .where(
          and(
            eq(adCampaigns.userId, userId),
            isNotNull(adCampaigns.performance),
          ),
        )
        .limit(100);

      const paths = await advertisingAttributionService.paths(userId, {
        windowDays: 30,
        limit: 10,
      });
      res.json({ paths, source: "first-party ad touchpoints" });
    } catch (error) {
      logger.warn({ err: error }, "Failed to get attribution paths:");
      res.status(500).json({ error: "Failed to get attribution paths" });
    }
  },
);

// Dashboard endpoints
router.get(
  "/dashboard/attribution",
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = req.user!.id;
      const campaigns = await db
        .select({
          platform: adCampaigns.platform,
          performance: adCampaigns.performance,
        })
        .from(adCampaigns)
        .where(eq(adCampaigns.userId, userId))
        .limit(200);

      const channelMap = new Map<string, number>();
      let total = 0;
      for (const c of campaigns) {
        const perf = (c?.performance || {}) as Record<string, unknown>;
        const rev = Number(perf?.revenue ?? 0);
        channelMap?.set(c?.platform, (channelMap?.get(c?.platform) || 0) + rev);
        total += rev;
      }

      const requestedWindow = Number(req.query.window ?? 30);
      const summary = await advertisingAttributionService.summary(userId, {
        windowDays: Number.isFinite(requestedWindow) ? requestedWindow : 30,
        model: "position-based",
      });
      const measuredTotals = new Map(
        summary.channels.map((channel) => [channel.channel, channel]),
      );
      const channels = Array.from(channelMap.entries()).map(
        ([platform, revenue]) => {
          const measured = measuredTotals.get(platform);
          return {
            channel: platform,
            revenue: measured?.revenue ?? revenue,
            conversions: measured?.conversions ?? 0,
            assists: measured?.assists ?? 0,
            firstClick: measured?.firstClick ?? 0,
            lastClick: measured?.lastClick ?? 0,
            linear: measured?.linear ?? 0,
            timeDecay: measured?.timeDecay ?? 0,
            positionBased: measured?.positionBased ?? 0,
            share:
              summary.totals.revenue > 0
                ? (measured?.revenue ?? 0) / summary.totals.revenue
                : 0,
          };
        },
      );
      for (const measured of summary.channels) {
        if (!channelMap.has(measured.channel)) {
          channels.push({
            channel: measured.channel,
            revenue: measured.revenue,
            conversions: measured.conversions,
            assists: measured.assists,
            firstClick: measured.firstClick,
            lastClick: measured.lastClick,
            linear: measured.linear,
            timeDecay: measured.timeDecay,
            positionBased: measured.positionBased,
            share:
              summary.totals.revenue > 0
                ? measured.revenue / summary.totals.revenue
                : 0,
          });
        }
      }

      res.json({ channels, total, revenue: summary.totals.revenue });
    } catch (error) {
      logger.warn({ err: error }, "Failed to get dashboard attribution:");
      res.status(500).json({ error: "Failed to get dashboard attribution" });
    }
  },
);

router.get(
  "/dashboard/paths",
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = req.user!.id;
      const campaigns = await db
        .select({
          platform: adCampaigns.platform,
          objective: adCampaigns.objective,
          performance: adCampaigns.performance,
          status: adCampaigns.status,
        })
        .from(adCampaigns)
        .where(eq(adCampaigns.userId, userId))
        .limit(100);

      const requestedWindow = Number(req.query.window ?? 30);
      const paths = await advertisingAttributionService.paths(userId, {
        windowDays: Number.isFinite(requestedWindow) ? requestedWindow : 30,
        limit: 10,
      });
      res.json({ paths, source: "first-party ad touchpoints" });
    } catch (error) {
      logger.warn({ err: error }, "Failed to get dashboard paths:");
      res.status(500).json({ error: "Failed to get dashboard paths" });
    }
  },
);

// First-party measurement summary. Every number is a stored touchpoint.
router.get("/attribution/summary", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const windowDays = Number(req.query.window ?? 30);
    const requestedModel = String(req.query.model ?? "position-based");
    if (!ATTRIBUTION_MODELS.includes(requestedModel as AttributionModel)) {
      return res.status(400).json({
        error: `Unsupported attribution model. Use one of: ${ATTRIBUTION_MODELS.join(", ")}`,
      });
    }
    const summary = await advertisingAttributionService.summary(userId, {
      windowDays: Number.isFinite(windowDays) ? windowDays : 30,
      model: requestedModel as AttributionModel,
    });
    return res.json(summary);
  } catch (error) {
    logger.warn({ err: error }, "Failed to get attribution summary:");
    return res.status(500).json({ error: "Failed to get attribution summary" });
  }
});

const experimentCreateSchema = z.object({
  campaignId: z.string().min(1).max(128),
  name: z.string().trim().max(200).optional(),
  metric: z.enum(["click_rate", "engagement_rate", "conversion_rate"]).optional(),
  minRuntimeHours: z.number().int().min(0).max(720).optional(),
  minSampleSize: z.number().int().min(10).max(1_000_000).optional(),
  minimumDetectableEffect: z.number().min(0.001).max(0.5).optional(),
});

router.get("/experiments", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const experiments = await advertisingExperimentService.list(req.user!.id);
    res.json({ experiments, source: "first-party measured delivery" });
  } catch (error) {
    logger.warn({ err: error }, "Failed to list ad experiments:");
    res.status(500).json({ error: "Failed to list ad experiments" });
  }
});

router.post("/experiments", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const parsed = experimentCreateSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid experiment request", details: parsed.error.issues });
  }
  try {
    const experiment = await advertisingExperimentService.create(req.user!.id, parsed.data);
    return res.status(201).json({ success: true, experiment });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to create experiment";
    const status = message === "Campaign not found" ? 404 : 400;
    return res.status(status).json({ error: message });
  }
});

router.post("/experiments/:id/decide", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const apply = req.body?.apply !== false;
  try {
    const result = await advertisingExperimentService.decide(
      req.user!.id,
      req.params.id,
      apply,
    );
    if (result.decision.decision !== "winner") {
      return res.status(409).json({
        ...result,
        applied: false,
        message: "The experiment does not have a winner yet",
      });
    }
    return res.json({ ...result, applied: result.applied });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to decide experiment";
    const status = message === "Experiment not found" ? 404 : message === "Campaign not found" ? 404 : 500;
    return res.status(status).json({ error: message });
  }
});

router.post("/experiments/:id/stop", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const experiment = await advertisingExperimentService.stop(req.user!.id, req.params.id);
    if (!experiment) return res.status(404).json({ error: "Experiment not found" });
    return res.json({ success: true, experiment });
  } catch (error) {
    logger.warn({ err: error }, "Failed to stop ad experiment:");
    return res.status(500).json({ error: "Failed to stop ad experiment" });
  }
});

// AI-powered campaign optimization
router.post("/optimize-campaign", requireAuth, async (req, res) => {
  try {
    const { campaignId, performance } = req.body;
    const userId = (req as AuthenticatedRequest).user!.id;

    if (!campaignId) {
      return res.status(400).json({ error: "Campaign ID is required" });
    }

    const [storedCampaign] = await db
      .select()
      .from(adCampaigns)
      .where(
        and(eq(adCampaigns.id, campaignId), eq(adCampaigns.userId, userId)),
      )
      .limit(1);
    if (!storedCampaign) {
      return res.status(404).json({ error: "Campaign not found" });
    }
    const campaignCreatives = await db
      .select({
        id: adCreatives.id,
        type: adCreatives.type,
        headline: adCreatives.headline,
        description: adCreatives.description,
        callToAction: adCreatives.callToAction,
      })
      .from(adCreatives)
      .where(
        and(
          eq(adCreatives.campaignId, campaignId),
          eq(adCreatives.userId, userId),
        ),
      );

    // Optimize only the persisted campaign the caller owns. Use actual
    // delivery data rather than manufacturing metrics for an arbitrary ID.
    const persistedPerformance =
      (storedCampaign.performance as Record<string, unknown> | null) ?? {};
    const perf = persistedPerformance;
    const platform = storedCampaign.platform;
    const impressions = Number(perf.impressions ?? perf.organicReach ?? 0);
    const engagements = Number(perf.engagements ?? 0);
    const clicks = Number(perf.clicks ?? 0);
    const conversions = Number(perf.conversions ?? 0);

    // The campaign is one organic post group on the account's connected
    // profiles. There is no spend or budget field in this decision.
    void campaignCreatives;

    const maxCoreResult = requireMaxCore(
      await MaxCoreAIClient.infer<Record<string, unknown>>(
        "/api/platform/ads/optimize",
        buildAdOptimizationRequest(userId, {
          campaignId,
          name: storedCampaign.name,
          platform,
          impressions,
          engagements,
          clicks,
          conversions,
        }),
        userId,
      ),
      "advertising campaign optimization",
    );
    const optimizations = Array.isArray(
      (maxCoreResult as Record<string, unknown>)?.optimizations,
    )
      ? ((maxCoreResult as Record<string, unknown>).optimizations as Array<
          Record<string, unknown>
        >)
      : [];
    const optimization = optimizations[0];
    if (!optimization || typeof optimization.action !== "string") {
      throw new AIUnavailableError(
        "advertising campaign optimization returned no organic decision",
      );
    }

    res.json({
      success: true,
      campaignId,
      optimization,
      summary:
        (maxCoreResult as Record<string, unknown>)?.summary ?? null,
      recommendations: optimization.replacement_hook
        ? [optimization.replacement_hook]
        : [],
    });

    setImmediate(async () => {
        try {
          const campaignName = storedCampaign.name;
          const topRec =
            (optimization.replacement_hook as string | undefined) ||
            String(optimization.detail ?? "Review the next organic angle.");
          await notificationService?.sendAdCampaignOptimizedNotification(
            userId,
            campaignName,
            topRec,
          );
        } catch (err) {
          logger.warn(
            { errorType: err instanceof Error ? err.name : typeof err },
            "Ad campaign optimized notification error",
          );
        }
    });
  } catch (error) {
    if (error instanceof AIUnavailableError) {
      return res.status(error.statusCode).json({
        success: false,
        code: error.code,
        error: "Advertising campaign optimization is temporarily unavailable",
      });
    }
    logger.warn(
      { errorType: error instanceof Error ? error.name : typeof error },
      "Failed to optimize campaign",
    );
    res.status(500).json({ error: "Failed to optimize campaign" });
  }
});

// AI-powered content generation for ads
const manualAdGenerationSchema = z.object({
  campaignId: z.string().max(128).optional(),
  contentType: z.string().trim().min(1).max(80).default("promotional"),
  platform: z
    .enum(["instagram", "twitter", "facebook", "tiktok", "youtube", "linkedin"])
    .default("instagram"),
  topic: z.string().trim().max(500).optional(),
  tone: z
    .enum(["professional", "casual", "energetic", "promotional"])
    .default("energetic"),
  targetAudience: z
    .union([z.string().trim().max(500), z.record(z.unknown())])
    .optional(),
  musicData: z.record(z.unknown()).optional(),
  numCreatives: z.number().int().min(1).max(10).default(5),
  goal: z
    .enum(["streams", "merch", "fanbase", "tickets", "downloads", "conversions"])
    .default("streams"),
  intent: z.unknown().optional(),
  direction: z.unknown().optional(),
  context: z.unknown().optional(),
  awareness: z.unknown().optional(),
});

router.post("/generate-content", requireAuthOnly, async (req, res) => {
  try {
    const parsed = manualAdGenerationSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: "Invalid advertising content generation request",
        details: parsed.error.issues,
      });
    }
    const userId = req.user?.id;
    if (!userId) {
      return res
        .status(401)
        .json({ success: false, error: "Authentication required" });
    }

    const { musicData = {} } = parsed.data;
    const readMusicText = (...keys: string[]) => {
      for (const key of keys) {
        const value = musicData[key];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
      return "";
    };
    const product =
      parsed.data.topic?.trim() ||
      readMusicText("title", "trackTitle", "releaseTitle", "name");
    if (!product) {
      return res.status(400).json({
        success: false,
        error: "A theme or music title is required",
      });
    }

    const audienceContext =
      typeof parsed.data.targetAudience === "string"
        ? parsed.data.targetAudience.trim()
        : parsed.data.targetAudience
          ? JSON.stringify(parsed.data.targetAudience)
          : "";
    const musicContext = [
      readMusicText("artistName", "artist"),
      readMusicText("genre"),
      readMusicText("mood"),
      readMusicText("description"),
    ]
      .filter(Boolean)
      .join("; ");
    const instruction = [
      "Create copy for organic music promotion. Do not describe paid spend, paid targeting, or guaranteed performance.",
      `Requested tone: ${parsed.data.tone}.`,
      `Content type: ${parsed.data.contentType}.`,
      audienceContext &&
        `Audience context for wording only, not targeting: ${audienceContext}`,
      musicContext && `Music context: ${musicContext}`,
    ]
      .filter(Boolean)
      .join("\n");

    const generated = await generateAdsDirect({
      userId,
      platform: parsed.data.platform,
      product,
      adType: "text",
      goal: parsed.data.goal,
      numCreatives: parsed.data.numCreatives,
      connectedPlatforms: [parsed.data.platform],
      varySubtypes: false,
      targetSubtypes: ["text"],
      artistName: readMusicText("artistName", "artist") || undefined,
      genre: readMusicText("genre") || undefined,
      instruction,
      contentThemes: [product, parsed.data.contentType],
      intent: parsed.data.intent,
      direction: parsed.data.direction,
      context: parsed.data.context,
      awareness: parsed.data.awareness,
    });
    if (
      generated.creatives.length !== parsed.data.numCreatives ||
      generated.creatives.some((creative) => creative.content_type !== "text")
    ) {
      throw new AIUnavailableError(
        "MaxCore did not return the requested number of text creatives",
      );
    }

    return res.json({
      success: true,
      ...(parsed.data.campaignId
        ? { campaignId: parsed.data.campaignId }
        : {}),
      platform: parsed.data.platform,
      requestedCount: parsed.data.numCreatives,
      creatives: generated.creatives,
      source: "MaxCoreAI",
    });
  } catch (error) {
    if (error instanceof AIUnavailableError) {
      return res.status(error.statusCode).json({
        success: false,
        code: error.code,
        error: "MaxCore advertising content generation is temporarily unavailable",
      });
    }
    logger.warn(
      { errorType: error instanceof Error ? error.name : typeof error },
      "Failed to generate ad content",
    );
    res.status(500).json({
      success: false,
      error: "Advertising content generation failed",
    });
  }
});

/**
 * Generate a campaign for content selected on the Advertisement page.
 *
 * This is deliberately separate from the legacy social VEO route: the page's
 * Generate button must use the mounted advertising router and MaxCore's ads
 * contract, never the retired local/Python VEO pipeline.
 */
router.post(
  "/generate-campaign",
  requireAuthOnly,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res
          .status(401)
          .json({ success: false, error: "Authentication required" });
      }

      const {
        contentType,
        contentId,
        platforms,
        goal,
        ad_type,
        brand_notes,
        campaign_notes,
        intent,
        direction,
        context,
        awareness,
      } = (req.body ?? {}) as Record<string, unknown>;
      if (
        typeof contentType !== "string" ||
        !PROMOTABLE_CONTENT_TYPES.includes(contentType as any)
      ) {
        return res.status(400).json({
          success: false,
          error: `Invalid contentType. Must be one of: ${PROMOTABLE_CONTENT_TYPES.join(", ")}`,
        });
      }

      let source;
      try {
        source = await resolvePromotableContent(
          userId,
          contentType as any,
          typeof contentId === "string" ? contentId : undefined,
        );
      } catch (error) {
        if (error instanceof PromotableContentError) {
          return res
            .status(error.status)
            .json({ success: false, error: error.message });
        }
        throw error;
      }

      // Every selected social profile is a delivery conduit. The first one is
      // the primary platform column; all of them are stored for fan-out. When
      // the caller does not pin platforms, use the account's actual connected
      // profiles instead of a hardcoded default.
      let connectedPlatforms = Array.isArray(platforms)
        ? Array.from(
            new Set(
              platforms
                .filter(
                  (value): value is string =>
                    typeof value === "string" && value.trim().length > 0,
                )
                .map((value) => value.trim().toLowerCase()),
            ),
          )
        : [];
      if (connectedPlatforms.length === 0) {
        try {
          connectedPlatforms = await socialOAuth.getConnectedPlatforms(userId);
        } catch (err) {
          logger.warn(
            { err, userId },
            "Could not read connected social profiles for ad generation",
          );
        }
      }
      const selectedPlatform = connectedPlatforms[0] ?? "instagram";
      const campaignGoal =
        typeof goal === "string" &&
        ["streams", "merch", "fanbase", "tickets", "downloads", "conversions"].includes(
          goal,
        )
          ? goal
          : ["beat", "storefront"].includes(source.contentType)
            ? "conversions"
            : "streams";
      const campaignRequest = buildAdGenerationRequest(userId, source, {
        platform: selectedPlatform,
        goal: campaignGoal,
        adType:
          typeof ad_type === "string" && ad_type.trim() ? ad_type : "video",
        instruction: [brand_notes, campaign_notes]
          .filter((value): value is string => typeof value === "string")
          .join("\n"),
        intent,
        direction,
        context,
        awareness,
        connectedPlatforms:
          connectedPlatforms.length > 0
            ? connectedPlatforms
            : [selectedPlatform],
      });

      const generated = requireMaxCore(
        await MaxCoreAIClient.infer<Record<string, unknown>>(
          "/api/platform/ads/generate",
          campaignRequest,
          userId,
        ),
        "advertising campaign generation",
      );
      const campaign =
        (generated as Record<string, unknown>)?.data ?? generated;
      if (
        !campaign ||
        typeof campaign !== "object" ||
        Object.keys(campaign as Record<string, unknown>).length === 0 ||
        (campaign as Record<string, unknown>).success === false
      ) {
        throw new AIUnavailableError(
          "advertising campaign generation returned no campaign",
        );
      }

      const rawCreatives = (campaign as Record<string, unknown>).creatives;
      if (
        !Array.isArray(rawCreatives) ||
        rawCreatives.length === 0 ||
        rawCreatives.length > 20
      ) {
        throw new AIUnavailableError(
          "advertising campaign generation returned an invalid creative count",
        );
      }
      const creatives = rawCreatives.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw new AIUnavailableError(
            "advertising campaign generation returned an invalid creative",
          );
        }
        const creative = item as Record<string, unknown>;
        const textField = (value: unknown, name: string) => {
          if (value == null || value === "") return "";
          if (typeof value !== "string" || value.length > 4000) {
            throw new AIUnavailableError(
              `advertising campaign generation returned invalid ${name}`,
            );
          }
          return value.trim();
        };
        const hook = textField(creative.hook, "creative hook");
        const headline = textField(creative.headline, "creative headline");
        const body = textField(creative.body, "creative body");
        const cta = textField(creative.cta, "creative call to action");
        const sourceLabel = textField(creative.source, "creative source");
        if (![hook, headline, body, cta].some(Boolean)) {
          throw new AIUnavailableError(
            "advertising campaign generation returned empty creative copy",
          );
        }
        if (!sourceLabel || /template|fallback|heuristic/i.test(sourceLabel)) {
          throw new AIUnavailableError(
            "advertising campaign generation did not return model-generated copy",
          );
        }
        return {
          hook,
          headline,
          body,
          cta,
          source: sourceLabel,
          contentType:
            typeof creative.content_type === "string"
              ? creative.content_type.slice(0, 80)
              : typeof (campaign as any).ad_type === "string"
                ? (campaign as any).ad_type.slice(0, 80)
                : "text",
        };
      });
      const creativeTextBytes = creatives.reduce(
        (total, creative) =>
          total +
          Buffer.byteLength(
            `${creative.hook}\n${creative.headline}\n${creative.body}\n${creative.cta}\n${creative.source}`,
            "utf8",
          ),
        0,
      );
      if (creativeTextBytes > 48 * 1024) {
        throw new AIUnavailableError(
          "advertising campaign generation returned too much creative text",
        );
      }
      const campaignNameValue =
        (campaign as any).name ??
        (campaign as any).campaign_name ??
        (campaign as any).title;
      const campaignName =
        typeof campaignNameValue === "string" && campaignNameValue.trim()
          ? campaignNameValue.trim().slice(0, 160)
          : `${source.title} campaign`.slice(0, 160);
      const generatedCampaign = {
        platform: selectedPlatform,
        goal: campaignGoal,
        creatives,
      };

      // Keep the generated campaign inactive until the user reviews and
      // explicitly activates it. Persist both the campaign and its model copy
      // so the Generate button produces a durable result instead of a toast.
      const saved = await db.transaction(async (tx) => {
        const [savedCampaign] = await tx
          .insert(adCampaigns)
          .values({
            userId,
            name: campaignName,
            platform: selectedPlatform,
            objective: campaignGoal,
            startDate: null,
            endDate: null,
            targetAudience: null,
            creativeIds: [],
            status: "draft",
            metadata: {
              sourceSystem: "MaxCoreAI",
              sourceContentType: source.contentType,
              sourceContentId: source.contentId,
              sourceTitle: source.title,
              fanOutPlatforms:
                connectedPlatforms.length > 0
                  ? connectedPlatforms
                  : [selectedPlatform],
              generatedCampaign,
            },
          })
          .returning();
        if (!savedCampaign) {
          throw new Error("Campaign draft could not be saved");
        }

        const savedCreatives = await tx
          .insert(adCreatives)
          .values(
            creatives.map((creative, index) => ({
              userId,
              campaignId: savedCampaign.id,
              name:
                creative.headline ||
                creative.hook ||
                `${campaignName} — creative ${index + 1}`,
              type: creative.contentType,
              headline: creative.headline || creative.hook || null,
              description: [creative.body, creative.cta]
                .filter(Boolean)
                .join("\n\n") || null,
              callToAction: creative.cta || null,
              landingUrl: source.sourceUrl,
              status: "draft",
              variants: {
                hook: creative.hook,
                source: creative.source,
              },
            }))
          )
          .returning();
        const creativeIds = savedCreatives.map((creative) => creative.id);
        const [linkedCampaign] = await tx
          .update(adCampaigns)
          .set({ creativeIds })
          .where(eq(adCampaigns.id, savedCampaign.id))
          .returning();
        if (!linkedCampaign) {
          throw new Error("Generated creatives could not be linked to campaign");
        }
        return { campaign: linkedCampaign, creatives: savedCreatives };
      });

      return res.json({
        success: true,
        campaign: saved.campaign,
        creatives: saved.creatives,
        generatedCampaign,
        savedAsDraft: true,
        contentType: source.contentType,
        source: source.summary,
        sourceSystem: "MaxCoreAI",
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          error: "Advertising campaign generation is temporarily unavailable",
        });
      }
      logger.warn(
        { errorType: error instanceof Error ? error.name : typeof error },
        "Failed to generate ad campaign",
      );
      return res
        .status(500)
        .json({ success: false, error: "Campaign generation failed" });
    }
  },
);

router.post(
  "/generate-video",
  requireAuthOnly,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const {
        topic,
        platform,
        template,
        aspect_ratio,
        duration,
        tone,
        goal,
        artist_name,
        hook,
        body,
        cta,
        voiceover,
        quality,
        intent,
        direction,
        context,
        awareness,
      } = req.body;

      // Route through the Advanced Video Renderer (MaxCore only).
      const result = await renderAdvancedVideo({
        topic: topic || "music promotion",
        platform: platform || "instagram",
        template: template || "cinematic_promo",
        aspect_ratio,
        duration: duration || 10,
        tone: tone || "energetic",
        goal: goal || "growth",
        artist_name,
          hook,
          body,
          cta,
          voiceover: voiceover === true,
        quality: quality || "cinematic",
        userId: req.user!.id,
        intent,
        direction,
        context,
        awareness,
      });

      if (!result?.success) {
        throw new AIUnavailableError("advertising video generation");
      }

      logger.info(
        `[AdVideoGen] Video ready via ${result?.source || "renderer"}`,
      );
      res.json(result);
    } catch (error) {
      if (error instanceof AdvertisingRequestValidationError) {
        return res
          .status(400)
          .json({ success: false, message: error.message });
      }
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          error: "Advertising video generation is temporarily unavailable",
        });
      }
      logger.warn(
        { errorType: error instanceof Error ? error.name : typeof error },
        "Failed to generate ad video",
      );
      res
        .status(500)
        .json({ success: false, message: "Video generation failed" });
    }
  },
);

router.post(
  "/generate-image",
  requireAuthOnly,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const {
        prompt: requestedPrompt,
        topic,
        slots,
        intent,
        platform,
        tone,
        goal,
        artist_name,
        style,
        aspect_ratio,
        direction,
        context,
        awareness,
      } = req.body;
      // `prompt` is the MaxCore contract. Keep the legacy UI's `topic` alias
      // at this HTTP boundary until all clients have migrated.
      const prompt =
        typeof requestedPrompt === "string" && requestedPrompt.trim()
          ? requestedPrompt
          : topic;

      if (typeof prompt !== "string" || !prompt.trim()) {
        return res
          .status(400)
          .json({ success: false, message: "Prompt is required" });
      }

      // ── Tier 1: MaxCore (sole AI source) ─────────────────────────────────────
      type McImageResp = {
        url?: string;
        image_url?: string;
        path?: string;
        outputs?: Array<{ url?: string }>;
        width?: number;
        height?: number;
        format?: string;
        prompt_used?: string;
      };
      const mcImageData = requireMaxCore(
        await MaxCoreAIClient.infer<McImageResp>("/api/generate/image", {
          ...buildImageGenerationRequest({
            prompt: prompt.trim(),
            slots,
            intent,
            platform,
            tone,
            goal,
            artist_name,
            style,
            aspect_ratio,
            direction,
            context,
            awareness,
          }),
        }, req.user!.id),
        "advertising image generation",
      );

      const imageUrl = extractGeneratedImageUrl(mcImageData);
      if (imageUrl) {
        try {
          const media = await persistGeneratedImage(imageUrl, req.user!.id);
          return res.json({
            success: true,
            ...media,
            image_url: media.url,
          });
        } catch (mirrorError) {
          logger.warn(
            { err: mirrorError, userId: req.user!.id },
            "MaxCore image could not be mirrored to Pocket Dimension",
          );
          return res.status(502).json({
            success: false,
            error:
              "Image generation returned content that was not persisted to Pocket Dimension",
          });
        }
      }

      throw new AIUnavailableError(
        "advertising image generation returned no image",
      );
    } catch (error) {
      if (error instanceof AdvertisingRequestValidationError) {
        return res
          .status(400)
          .json({ success: false, message: error.message });
      }
      if (error instanceof AIUnavailableError || error instanceof MaxCoreControlError && (error.status >= 500 || error.status === 404)) {
        return res.status(503).json({
          success: false,
          code: error.code,
          error: "Advertising image generation is temporarily unavailable",
        });
      }
      logger.warn(
        { errorType: error instanceof Error ? error.name : typeof error },
        "Failed to generate ad image",
      );
      res
        .status(500)
        .json({ success: false, message: "Image generation failed" });
    }
  },
);

router.get(
  "/video-templates",
  requireAuthOnly,
  async (_req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await pythonAIService?.getCinematicTemplates();
      if (result?.success && result?.data) {
        res.json(result?.data);
      } else {
        res.status(503).json({
          error: "Video template service is unavailable",
        });
      }
    } catch (error) {
      logger.warn({ err: error }, "Failed to get ad video templates:");
      res
        .status(500)
        .json({ success: false, message: "Failed to get templates" });
    }
  },
);

export default router;
