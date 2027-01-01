// @ts-nocheck
import { Router, Request, Response } from "express";
import { requireAuth } from "../middleware/auth.js";
import { logger } from "../logger.js";
import { db } from "../db.js";
import { aiModels, aiModelVersions } from "../../shared/schema.js";
import { eq, and } from "drizzle-orm";
import {
  unifiedAIController,
  type ContentGenerationOptions,
  type SentimentAnalysisOptions,
  type RecommendationOptions,
  type AdOptimizationOptions,
  type EngagementPredictionOptions,
  type ForecastOptions,
} from "../services/unifiedAIController.js";
import { aiRateLimiter } from "../middleware/rateLimiter.js";
import { AIUnavailableError } from "../lib/aiSource.js";
import { AppError } from "../lib/AppError.js";
import { MaxCoreControlError } from "../services/maxcoreControlTransport.js";
import {
  accountAnalyticsService,
  toDashboardInsightsEnvelope,
} from "../services/accountAnalyticsService.js";
import { notificationService } from "../services/notificationService.js";
import { loopbackUrl, runtimePorts } from "../config/ports.js";
import { aiContentService } from "../services/aiContentService.js";

const router = Router();

router.use(aiRateLimiter);

// Features with no live MaxCore contract. Returning 410 is deliberate: a
// silent 500 or a fabricated local answer would hide that the capability is
// gone. Callers can use /api/ai/features to see the current status.
const RETIRED_AI_PATHS: Record<string, string> = {
  "/recommendations/get": "recommendations",
  "/social/predict": "engagement prediction",
  "/forecast": "metric forecasting",
  "/content/adapt": "cross-platform content adaptation",
  "/trends": "social trend detection",
  "/anomalies": "anomaly detection",
  "/churn/predict": "churn prediction",
  "/revenue/forecast": "revenue forecasting",
};

router.use((req, res, next) => {
  const path = req.path.replace(/\/+$/, "") || "/";
  const feature = RETIRED_AI_PATHS[path];
  if (!feature) return next();
  return res.status(410).json({
    success: false,
    code: "AI_FEATURE_RETIRED",
    error: `${feature} is not available. No live MaxCore contract exists for it.`,
    feature: path,
  });
});

// Honest feature inventory for the UI and support tooling. This is static on
// purpose: it reports what the code actually serves, not a model health probe.
const AI_FEATURES = {
  content_generation: { status: "live", route: "POST /api/ai/content/generate" },
  social_variants: { status: "live", route: "POST /api/social/ai/generate" },
  ad_copy: { status: "live", route: "POST /api/advertising/generate-content" },
  ad_optimization: {
    status: "live",
    route: "POST /api/ai/ads/optimize",
    note: "Scores measured organic reach and engagement on connected social profiles. No spend, CPC, or ROAS.",
  },
  image_generation: {
    status: "degraded",
    route: "POST /api/generate/image",
    note: "In-house PIL compositor. Not a diffusion image model.",
  },
  audio_generation: {
    status: "live",
    route: "POST /api/generate/audio",
    note: "MaxCore's creative model composes the song; dataset synthesis and DSP answer when the model is not in use.",
  },
  video_generation: { status: "live", route: "POST /api/generate-video" },
  mixing: { status: "live", route: "POST /api/audio/mixing-recommendation" },
  mastering: { status: "live", route: "POST /api/audio/mastering-recommendation" },
  stem_separation: {
    status: "degraded",
    route: "POST /api/audio/apart",
    note: "MaxCore's creative model takes a recording roughly apart: what hits, what is low, the middle, the rest. Not a trained separation model.",
  },
  chord_detection: {
    status: "live",
    route: "POST /api/audio/chords",
    note: "Tempo, bars, key and the chord of every bar of a recording of the artist's own, with how sure each is.",
  },
  band_under_recording: { status: "live", route: "POST /api/audio/band" },
  recording_continuation: { status: "live", route: "POST /api/audio/continue" },
  recording_cover: { status: "live", route: "POST /api/audio/cover" },
  sound_profile: { status: "live", route: "POST /api/audio/profile" },
  voice_building: {
    status: "live",
    route: "POST /api/voice/build",
    note: "A voice of the artist's own from their recordings, only with the consent line spoken first.",
  },
  voice_like: { status: "live", route: "POST /api/voice/like" },
  voice_personas: { status: "live", route: "POST /api/voice/personas" },
  film_change: { status: "live", route: "POST /api/video/change" },
  machine_mark: {
    status: "live",
    route: "POST /api/video/mark",
    note: "Every film of the creative model carries a mark in picture, sound and file details; this reads it.",
  },
  film_scopes: { status: "live", route: "POST /api/video/scopes" },
  editor_project: {
    status: "live",
    route: "POST /api/video/project",
    note: "Clips, sound in parts, subtitles, FCPXML, Premiere/Resolve XML and EDL in one .zip.",
  },
  film_projects: {
    status: "live",
    route: "POST /api/video/projects",
    note: "Versions, branches, comments at a frame and review links anyone with the link can open.",
  },
  film_templates: { status: "live", route: "GET /api/video/templates" },
  film_stock: { status: "live", route: "GET /api/awareness/stock" },
  studio_models: { status: "live", route: "GET /api/studio/models" },
  hashtags: { status: "live", route: "POST /api/ai/hashtags/generate" },
  sentiment: { status: "live", route: "POST /api/ai/sentiment/analyze" },
  analytics_prediction: { status: "live", route: "POST /api/ai/analytics/predict" },
  analytics_insights: { status: "live", route: "POST /api/ai/analytics/insights" },
  social_autopilot: { status: "live", route: "POST /api/platform/social/autopilot" },
  ads_autopilot: { status: "live", route: "POST /api/platform/ads/autopilot" },
  assistant: {
    status: "degraded",
    route: "POST /api/assistant/chat",
    note: "Local knowledge base. No language model in the chat path.",
  },
  help_desk: { status: "live", route: "POST /api/help-desk/chat" },
  training: { status: "live", route: "POST /api/training/fast/start" },
  recommendations: { status: "retired", route: "/api/ai/recommendations/get" },
  engagement_prediction: { status: "retired", route: "/api/ai/social/predict" },
  trends: { status: "retired", route: "/api/ai/trends" },
  content_adaptation: { status: "retired", route: "/api/ai/content/adapt" },
  metric_forecast: { status: "retired", route: "/api/ai/forecast" },
  anomalies: { status: "retired", route: "/api/ai/anomalies" },
  churn: { status: "retired", route: "/api/ai/churn/predict" },
  revenue_forecast: { status: "retired", route: "/api/ai/revenue/forecast" },
  image_model: { status: "missing", note: "Requires a local diffusion checkpoint." },
  music_model: {
    status: "live",
    note: "MaxCore's own creative model, trained in-house, composes songs with a recorded band, voices and the artist's own sounds.",
  },
  stem_model: { status: "missing", note: "A trained source-separation model; until then stems are split roughly (see stem_separation)." },
} as const;

router.get("/features", requireAuth, (_req: Request, res: Response) => {
  res.json({ success: true, data: AI_FEATURES });
});

router.post(
  "/content/generate",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const VALID_TONES = [
        "professional",
        "casual",
        "energetic",
        "promotional",
      ] as const;
      const VALID_PLATFORMS = [
        "twitter",
        "instagram",
        "tiktok",
        "youtube",
        "facebook",
        "linkedin",
      ] as const;
      const VALID_CONTENT_TYPES = [
        "release",
        "behind-the-scenes",
        "announcement",
        "engagement",
        "promotional",
      ] as const;

      const rawTone = req.body.tone as string;
      const rawPlatform = req.body.platform as string;
      const rawContentType = req.body.contentType as string;

      const tone = (VALID_TONES as readonly string[]).includes(rawTone)
        ? (rawTone as (typeof VALID_TONES)[number])
        : "casual";
      const platform = (VALID_PLATFORMS as readonly string[]).includes(
        rawPlatform,
      )
        ? (rawPlatform as (typeof VALID_PLATFORMS)[number])
        : "instagram";
      const contentType = (VALID_CONTENT_TYPES as readonly string[]).includes(
        rawContentType,
      )
        ? (rawContentType as (typeof VALID_CONTENT_TYPES)[number])
        : "release";

      const options: ContentGenerationOptions = {
        tone,
        platform,
        contentType,
        topic: req.body.topic,
        maxLength: req.body.maxLength,
        genre: req.body.genre,
        trackTitle: req.body.trackTitle,
        artistName: req.body.artistName,
        extraContext:
          typeof req.body.customPrompt === "string"
            ? req.body.customPrompt
            : undefined,
        userId: req.user?.id,
        projectId: req.body.projectId,
      };

      const result = await unifiedAIController?.generateContent(options);

      if (!result?.success) {
        return res.status(500).json({ error: result.error });
      }

      res.json({
        success: true,
        data: result.data,
        processingTimeMs: result.processingTimeMs,
        confidence: result.confidence,
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      if (error instanceof MaxCoreControlError && (error.status >= 500 || error.status === 404)) {
        return res.status(503).json({ error: "Content generation is temporarily unavailable" });
      }
      logger.warn({ err: error }, "Content generation route error:");
      res.status(500).json({ error: "Failed to generate content" });
    }
  },
);

router.post(
  "/sentiment/analyze",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const {
        text,
        includeEmotions,
        includeToxicity,
        includeAspects,
        aspects,
      } = req.body;

      if (!text || typeof text !== "string") {
        return res
          .status(400)
          .json({ error: "Text is required for sentiment analysis" });
      }

      const options: SentimentAnalysisOptions = {
        text,
        includeEmotions: includeEmotions ?? false,
        includeToxicity: includeToxicity ?? false,
        includeAspects: includeAspects ?? false,
        aspects,
      };

      const result = await unifiedAIController?.analyzeSentiment(options);

      if (!result?.success) {
        return res.status(500).json({ error: result.error });
      }

      res.json({
        success: true,
        data: result.data,
        processingTimeMs: result.processingTimeMs,
        confidence: result.confidence,
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      logger.warn({ err: error }, "Sentiment analysis route error:");
      res.status(500).json({ error: "Failed to analyze sentiment" });
    }
  },
);

router.post(
  "/recommendations/get",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { type, seedIds, limit, hybridWeight } = req.body;

      if (!type || !["tracks", "artists", "similar"].includes(type)) {
        return res
          .status(400)
          .json({
            error:
              "Valid recommendation type is required (tracks, artists, similar)",
          });
      }

      const options: RecommendationOptions = {
        userId: req.user?.id,
        type,
        seedIds,
        limit: limit ?? 20,
        hybridWeight: hybridWeight ?? 0.5,
      };

      const result = await unifiedAIController?.getRecommendations(options);

      if (!result?.success) {
        return res.status(500).json({ error: result.error });
      }

      res.json({
        success: true,
        data: result.data,
        processingTimeMs: result.processingTimeMs,
        confidence: result.confidence,
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      logger.warn({ err: error }, "Recommendations route error:");
      res.status(500).json({ error: "Failed to get recommendations" });
    }
  },
);

router.post(
  "/ads/optimize",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { campaign, action } = req.body;

      if (!campaign) {
        return res.status(400).json({ error: "Campaign data is required" });
      }

      // Max Booster's ad system is organic promotion on connected social
      // profiles. Only measured reach, engagement, clicks, and conversions
      // have a contract. Budget and ROAS actions are gone.
      if (action !== "score") {
        return res
          .status(400)
          .json({
            error:
              "Valid action is required (score). Budget allocation and ROI forecasting are not available.",
          });
      }

      const defaultMetrics = {
        impressions: 0,
        organicReach: 0,
        engagements: 0,
        clicks: 0,
        conversions: 0,
      };
      const defaultTargeting = {
        ageMin: 18,
        ageMax: 65,
        interests: [],
        locations: [],
        gender: "all",
        customAudiences: [],
        lookalikes: [],
        excludedAudiences: [],
      };
      const enrichedCampaign = {
        ...campaign,
        // The authenticated owner, not a caller-supplied ID, scopes any peak
        // performer that MaxCore records from this request.
        userId: req.user?.id,
        metrics: campaign.metrics || defaultMetrics,
        targeting: campaign.targeting || defaultTargeting,
        creatives: campaign.creatives || [],
        historicalData: campaign.historicalData || [],
        platform: campaign.platform || "instagram",
        objective: campaign.objective || "engagement",
        status: campaign.status || "active",
        startDate: campaign.startDate || new Date().toISOString(),
        endDate:
          campaign?.endDate ||
          new Date(Date?.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      };
      const options: AdOptimizationOptions = {
        campaign: enrichedCampaign,
        action,
      };

      const result = await unifiedAIController?.optimizeAd(options);

      if (!result?.success) {
        return res.status(500).json({ error: result.error });
      }

      res.json({
        success: true,
        data: result.data,
        processingTimeMs: result.processingTimeMs,
        confidence: result.confidence,
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      logger.warn({ err: error }, "Ad optimization route error:");
      res.status(500).json({ error: "Failed to optimize ads" });
    }
  },
);

router.post(
  "/social/predict",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { platform, content, action, postsPerWeek } = req.body;

      if (!platform) {
        return res.status(400).json({ error: "Platform is required" });
      }

      if (
        !action ||
        ![
          "predict_engagement",
          "viral_potential",
          "best_time",
          "recommend_type",
          "optimize_schedule",
        ].includes(action)
      ) {
        return res
          .status(400)
          .json({
            error:
              "Valid action is required (predict_engagement, viral_potential, best_time, recommend_type, optimize_schedule)",
          });
      }

      const options: EngagementPredictionOptions = {
        platform,
        content: {
          text: content.text ?? "",
          contentType: content.contentType ?? "text",
          hashtags: content.hashtags ?? [],
          topics: content.topics ?? [],
          hasEmoji: content.hasEmoji ?? false,
          scheduledTime: content.scheduledTime,
        },
        action,
        postsPerWeek,
      };

      const result = await unifiedAIController?.predictEngagement(options);

      if (!result?.success) {
        return res.status(500).json({ error: result.error });
      }

      if (action === "viral_potential" && result?.data && req.user?.id) {
        const score: number =
          (result?.data as unknown as Record<string, unknown>).overallScore ?? 0;
        if (score >= 0.75) {
          const pct = Math.round(score * 100);
          const platformLabel =
            platform?.charAt(0).toUpperCase() + platform?.slice(1);
          notificationService
            .send({
              userId: req.user.id,
              type: "platform_trending_topic",
              title: `🔥 High Viral Potential Detected on ${platformLabel}`,
              message: `Your content scored ${pct}% viral potential — above the 75% threshold. Post it soon to maximize reach while engagement conditions are favorable.`,
              link: "/social?tab=compose",
              metadata: {
                platform,
                viralScore: score,
                confidence: result.confidence,
              },
            })
            .catch((err) =>
              logger.warn(
                { err: err },
                "Failed to send viral opportunity notification:",
              ),
            );
        }
      }

      res.json({
        success: true,
        data: result.data,
        processingTimeMs: result.processingTimeMs,
        confidence: result.confidence,
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      logger.warn({ err: error }, "Social prediction route error:");
      res.status(500).json({ error: "Failed to predict social engagement" });
    }
  },
);

router.post("/forecast", requireAuth, async (req: Request, res: Response) => {
  try {
    const { metric, horizon, historicalData, timestamps } = req.body;

    if (
      !metric ||
      !["streams", "revenue", "followers", "engagement"].includes(metric)
    ) {
      return res
        .status(400)
        .json({
          error:
            "Valid metric is required (streams, revenue, followers, engagement)",
        });
    }

    if (!horizon || ![7, 30, 90].includes(horizon)) {
      return res
        .status(400)
        .json({ error: "Valid horizon is required (7, 30, or 90 days)" });
    }

    if (
      !historicalData ||
      !Array.isArray(historicalData) ||
      historicalData.length < 10 ||
      historicalData.some(
        (value: unknown) =>
          typeof value !== "number" || !Number.isFinite(value),
      )
    ) {
      return res
        .status(400)
        .json({
          error:
            "At least 10 finite numeric historical data points are required",
        });
    }

    let parsedTimestamps: Date[] | undefined;
    if (timestamps !== undefined) {
      if (
        !Array.isArray(timestamps) ||
        timestamps.length !== historicalData.length ||
        timestamps.some(
          (timestamp: unknown) =>
            (typeof timestamp !== "string" &&
              typeof timestamp !== "number") ||
            (typeof timestamp === "string" && timestamp.trim() === ""),
        )
      ) {
        return res.status(400).json({
          error:
            "Timestamps must be an array with one valid date for each historical data point",
        });
      }

      parsedTimestamps = timestamps.map(
        (timestamp: string | number) => new Date(timestamp),
      );
      if (parsedTimestamps.some((timestamp) => Number.isNaN(timestamp.getTime()))) {
        return res.status(400).json({
          error:
            "Timestamps must be an array with one valid date for each historical data point",
        });
      }
    }

    const options: ForecastOptions = {
      metric,
      horizon,
      historicalData,
      ...(parsedTimestamps ? { timestamps: parsedTimestamps } : {}),
    };

    const result = await unifiedAIController?.forecastMetrics(options);

    if (!result?.success) {
      return res.status(500).json({ error: result.error });
    }

    res.json({
      success: true,
      data: result.data,
      processingTimeMs: result.processingTimeMs,
      confidence: result.confidence,
    });
  } catch (error) {
    if (error instanceof AIUnavailableError) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    logger.warn({ err: error }, "Forecast route error:");
    res.status(500).json({ error: "Failed to generate forecast" });
  }
});

router.get("/health", requireAuth, async (_req: Request, res: Response) => {
  try {
    const health = await unifiedAIController?.getAIHealthStatus();

    // Python AI / external model services are optional probes — never block
    // the caller with a 503. Unhealthy AI services degrade gracefully and the
    // platform falls back to MaxCore. Return 207 (multi-status) at worst so
    // deployment health checks and uptime monitors stay green.
    const statusCode = health?.overall === "healthy" ? 200 : 207;

    res.status(statusCode).json({
      success: true,
      data: health,
    });
  } catch (error) {
    logger.warn({ err: error }, "AI health check route error:");
    // Always return 200 — AI service failures are non-fatal, platform still works
    res.status(200).json({
      success: false,
      error: "Failed to get AI health status",
      data: {
        overall: "degraded",
        lastChecked: new Date(),
        services: {},
        modelStats: { registeredModels: 0, activeModels: 0, trainedModels: 0 },
      },
    });
  }
});

router.post(
  "/hashtags/generate",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { topic, genre, platform, tone, count } = req.body;

      if (!topic || typeof topic !== "string" || !topic.trim()) {
        return res
          .status(400)
          .json({ error: "topic is required for hashtag generation" });
      }

      const limit = Math.min(Math.max(Number(count) || 10, 1), 30);
      const suggestions = await aiContentService.optimizeHashtags(
        [topic, genre, tone].filter(Boolean).join(" "),
        typeof platform === "string" && platform.trim()
          ? platform.trim()
          : "instagram",
        "engagement",
        req.user!.id,
      );
      const hashtags = suggestions
        .map((suggestion) => suggestion.hashtag)
        .filter((hashtag): hashtag is string => typeof hashtag === "string")
        .slice(0, limit);

      res.json({
        success: true,
        data: { hashtags, source: "MaxCoreAI" },
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      logger.warn({ err: error }, "Hashtag generation route error:");
      res.status(500).json({ error: "Failed to generate hashtags" });
    }
  },
);

router.post(
  "/toxicity/analyze",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { text } = req.body;

      if (!text || typeof text !== "string") {
        return res
          .status(400)
          .json({ error: "Text is required for toxicity analysis" });
      }

      const result = await unifiedAIController?.analyzeToxicity(text);

      res.json({
        success: true,
        data: result,
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      logger.warn({ err: error }, "Toxicity analysis route error:");
      res.status(500).json({ error: "Failed to analyze toxicity" });
    }
  },
);

router.post(
  "/emotions/detect",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { text } = req.body;

      if (!text || typeof text !== "string") {
        return res
          .status(400)
          .json({ error: "Text is required for emotion detection" });
      }

      const result = await unifiedAIController?.detectEmotions(text);

      res.json({
        success: true,
        data: result,
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      logger.warn({ err: error }, "Emotion detection route error:");
      res.status(500).json({ error: "Failed to detect emotions" });
    }
  },
);

router.get("/trends", requireAuth, async (req: Request, res: Response) => {
  try {
    const platforms = req.query.platforms
      ? (req.query.platforms as string).split(",")
      : ["twitter", "instagram", "tiktok"];

    const trends = unifiedAIController?.detectTrends(
      platforms as unknown as Record<string, unknown>,
    );

    res.json({
      success: true,
      data: trends,
    });
  } catch (error) {
    if (error instanceof AIUnavailableError) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    logger.warn({ err: error }, "Trends detection route error:");
    res.status(500).json({ error: "Failed to detect trends" });
  }
});

router.post(
  "/content/adapt",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { content, originalPlatform, targetPlatform } = req.body;

      if (!content || !originalPlatform || !targetPlatform) {
        return res
          .status(400)
          .json({
            error: "Content, originalPlatform, and targetPlatform are required",
          });
      }

      const adaptedContent = unifiedAIController?.adaptContent(
        content,
        originalPlatform,
        targetPlatform,
      );

      res.json({
        success: true,
        data: adaptedContent,
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      logger.warn({ err: error }, "Content adaptation route error:");
      res.status(500).json({ error: "Failed to adapt content" });
    }
  },
);

router.get("/models", requireAuth, async (req: Request, res: Response) => {
  try {
    const { status, type } = req.query;

    let query = db.select().from(aiModels);
    const conditions: unknown[] = [];
    if (status && typeof status === "string") {
      conditions?.push(eq(aiModels.status, status));
    }
    if (type && typeof type === "string") {
      conditions?.push(eq(aiModels.modelType, type));
    }

    let models;
    if (conditions?.length > 0) {
      models = await query?.where(and(...conditions)).limit(500);
    } else {
      models = await query?.limit(500);
    }

    res.json({
      success: true,
      data: models,
    });
  } catch (error) {
    if (error instanceof AIUnavailableError) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    logger.warn({ err: error }, "Get models route error:");
    res.status(500).json({ error: "Failed to get registered models" });
  }
});

router.get(
  "/models/:modelId/performance",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { modelId } = req.params as Record<string, string>;

      const versions = await db
        .select()
        .from(aiModelVersions)
        .where(eq(aiModelVersions.modelId, modelId))
        .limit(100);
      const [model] = await db
        .select()
        .from(aiModels)
        .where(eq(aiModels.id, modelId))
        .limit(1);

      res.json({
        success: true,
        data: {
          model: model || null,
          versions,
          performance: model.performance || {},
        },
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      logger.warn({ err: error }, "Get model performance route error:");
      res.status(500).json({ error: "Failed to get model performance" });
    }
  },
);

router.get("/stats", requireAuth, async (_req: Request, res: Response) => {
  try {
    const stats = unifiedAIController?.getServiceStats();

    res.json({
      success: true,
      data: stats,
    });
  } catch (error) {
    if (error instanceof AIUnavailableError) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    logger.warn({ err: error }, "Get AI stats route error:");
    res.status(500).json({ error: "Failed to get AI stats" });
  }
});

router.post(
  "/analytics/predict",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { metric, timeframe } = req.body;

      if (!metric || !["streams", "engagement", "revenue"].includes(metric)) {
        return res
          .status(400)
          .json({
            error: "Valid metric is required (streams, engagement, revenue)",
          });
      }

      if (!timeframe || !["7d", "30d", "90d"].includes(timeframe)) {
        return res
          .status(400)
          .json({ error: "Valid timeframe is required (7d, 30d, 90d)" });
      }

      const prediction = await unifiedAIController.predictAnalyticsMetric(req.user!.id, {
        metric,
        timeframe,
      });

      res.json({
        success: true,
        data: prediction,
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      if (error instanceof MaxCoreControlError) {
        return res.status(error.status).json({ error: "MaxCore analytics is temporarily unavailable" });
      }
      logger.warn({ err: error }, "Analytics prediction route error:");
      res.status(500).json({ error: "Failed to predict analytics metric" });
    }
  },
);

// Dedicated MaxCore statistics use only this session owner's aggregates.
// Public awareness remains a separate read-only context receipt; account data
// never enters its public-content ingestion or learning systems.
router.get(
  "/analytics/insights/capability",
  requireAuth,
  async (_req: Request, res: Response) => {
    try { res.json(await accountAnalyticsService.capability()); }
    catch (error) {
      const status = error instanceof MaxCoreControlError ? error.status :
        error instanceof AIUnavailableError ? error.statusCode : 500;
      res.status(status).json({ available: false, capability: "analytics-insights",
        error: status === 500 ? "Failed to check analytics capability" : "MaxCore analytics is temporarily unavailable" });
    }
  },
);

router.post(
  "/analytics/insights",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      res.json(await accountAnalyticsService.insights(req.user!.id, req.body?.timeframe ?? "30d"));
    } catch (error) {
      if (error instanceof AIUnavailableError || error instanceof MaxCoreControlError ||
          error && typeof error === "object" && "statusCode" in error) {
        const status = error instanceof MaxCoreControlError ? error.status : Number(error.statusCode);
        return res.status(status >= 400 && status < 600 ? status : 500).json({
          error: status === 400 ? error.message : "MaxCore analytics is temporarily unavailable" });
      }
      logger.warn({ err: error }, "Account analytics insight route error:");
      res.status(500).json({ error: "Failed to generate account analytics insights" });
    }
  },
);

router.get("/insights", requireAuth, async (req: Request, res: Response) => {
  try {
    const insights = await accountAnalyticsService.insights(
      req.user!.id,
      req.query.range ?? "30d",
    );
    res.json(toDashboardInsightsEnvelope(insights));
  } catch (error) {
    if (error instanceof AppError) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    if (error instanceof AIUnavailableError) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    if (error instanceof MaxCoreControlError) {
      return res
        .status(error.status)
        .json({ error: "Account analytics is temporarily unavailable" });
    }
    logger.warn({ err: error }, "Generate insights route error:");
    res.status(500).json({ error: "Failed to load account analytics" });
  }
});

router.get("/anomalies", requireAuth, async (_req: Request, res: Response) => {
  try {
    const anomalies = await unifiedAIController?.detectAnomalies();

    res.json({
      success: true,
      data: anomalies,
    });
  } catch (error) {
    if (error instanceof AIUnavailableError) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    logger.warn({ err: error }, "Detect anomalies route error:");
    res.status(500).json({ error: "Failed to detect anomalies" });
  }
});

router.post(
  "/churn/predict",
  requireAuth,
  async (_req: Request, res: Response) => {
    try {
      const prediction = await unifiedAIController?.predictChurn();

      res.json({
        success: true,
        data: prediction,
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      logger.warn({ err: error }, "Churn prediction route error:");
      res.status(500).json({ error: "Failed to predict churn" });
    }
  },
);

router.post(
  "/revenue/forecast",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { timeframe } = req.body;

      const forecast = await unifiedAIController?.forecastRevenue(
        timeframe || "30d",
      );

      res.json({
        success: true,
        data: forecast,
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      logger.warn({ err: error }, "Revenue forecast route error:");
      res.status(500).json({ error: "Failed to forecast revenue" });
    }
  },
);

// ============================================================================
// PERSONAL AD NETWORK - ORGANIC GROWTH ENDPOINTS
// Promotion runs through the user's connected social profiles
// ============================================================================

router.post(
  "/organic/optimize",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { profiles, content, goals } = req.body;

      if (!profiles || !Array.isArray(profiles)) {
        return res
          .status(400)
          .json({ error: "Social profiles array is required" });
      }

      if (!content || !content?.text) {
        return res.status(400).json({ error: "Content with text is required" });
      }

      const result = await unifiedAIController?.optimizeOrganicGrowth({
        profiles,
        content,
        goals: goals || {},
      });

      res.json({
        success: true,
        data: result,
        message: "Personal Ad Network optimization complete",
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      logger.warn({ err: error }, "Organic optimization route error:");
      res.status(500).json({ error: "Failed to optimize organic growth" });
    }
  },
);

router.post(
  "/organic/roi",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { platformResults } = req.body;

      if (!platformResults) {
        return res
          .status(400)
          .json({ error: "Platform results data is required" });
      }

      const result = await unifiedAIController?.calculateOrganicROI({
        platformResults,
        totalReach: Object.values(
          platformResults as Record<string, { impressions: number }>,
        ).reduce(
          (sum: number, p: { impressions: number }) => sum + p?.impressions,
          0,
        ),
        totalEngagements: Object.values(
          platformResults as Record<string, { engagements: number }>,
        ).reduce(
          (sum: number, p: { engagements: number }) => sum + p?.engagements,
          0,
        ),
      });

      res.json({
        success: true,
        data: result,
        message:
          "Organic reach and engagement measured on connected social profiles",
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      logger.warn({ err: error }, "Organic ROI route error:");
      res.status(500).json({ error: "Failed to calculate organic ROI" });
    }
  },
);

router.post(
  "/organic/schedule",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { profiles, contentQueue, goals } = req.body;

      if (!profiles || !Array.isArray(profiles)) {
        return res
          .status(400)
          .json({ error: "Social profiles array is required" });
      }

      if (!contentQueue || !Array.isArray(contentQueue)) {
        return res
          .status(400)
          .json({ error: "Content queue array is required" });
      }

      const result = await unifiedAIController?.generateOrganicSchedule({
        profiles,
        contentQueue,
        goals: goals || {},
      });

      res.json({
        success: true,
        data: result,
        message: "Optimal organic posting schedule generated",
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      logger.warn({ err: error }, "Organic schedule route error:");
      res.status(500).json({ error: "Failed to generate organic schedule" });
    }
  },
);

router.get(
  "/organic/network-analysis",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const networkAnalysis =
        await unifiedAIController?.analyzePersonalAdNetwork(req.user?.id);

      res.json({
        success: true,
        data: networkAnalysis,
        message: "Personal Ad Network analysis complete",
      });
    } catch (error) {
      if (error instanceof AIUnavailableError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      logger.warn({ err: error }, "Network analysis route error:");
      res.status(500).json({ error: "Failed to analyze personal ad network" });
    }
  },
);

// ── MaxCore Diffusion / Training Time Simulator status endpoints ──────────────
// Port 8008 (api_server_v4?.py) is the primary content generation gateway.
// These routes expose its training state and simulator progress to the frontend.

const DIT24_BASE = loopbackUrl(runtimePorts.diffusionGateway);

router.get(
  "/diffusion/status",
  requireAuth,
  async (_req: Request, res: Response) => {
    try {
      const ctrl = await fetch(`${DIT24_BASE}/status`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!ctrl?.ok) {
        return res
          .status(502)
          .json({ error: "Diffusion gateway unavailable", port: runtimePorts.diffusionGateway });
      }
      const data = await ctrl?.json();
      res.json({ success: true, data });
    } catch (err) {
      res
        .status(503)
        .json({
          error: "Diffusion gateway not running",
          port: 8008,
          detail: String(err),
        });
    }
  },
);

router.get(
  "/simulator/status",
  requireAuth,
  async (_req: Request, res: Response) => {
    try {
      const ctrl = await fetch(`${DIT24_BASE}/train/simulator/status`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!ctrl?.ok) {
        return res
          .status(502)
          .json({ error: "Simulator endpoint unavailable", port: 8008 });
      }
      const data = await ctrl?.json();
      res.json({ success: true, data });
    } catch (err) {
      res
        .status(503)
        .json({
          error: "Diffusion gateway not running",
          port: 8008,
          detail: String(err),
        });
    }
  },
);

router.get("/diffusion/ready", async (_req: Request, res: Response) => {
  try {
    const ctrl = await fetch(`${DIT24_BASE}/ready`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (ctrl?.ok) {
      res.json({ success: true, data: await ctrl.json() });
    } else {
      // Upstream answered but is not ready — surface it so load balancers
      // and monitors do not treat an unavailable gateway as healthy.
      res.status(502).json({ success: false, data: { ready: false } });
    }
  } catch {
    res.status(503).json({
      success: false,
      data: { ready: false, reason: "gateway_offline" },
    });
  }
});

export default router;
