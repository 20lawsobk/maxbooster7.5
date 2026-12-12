/**
 * MaxCore advertising engine boundary.
 *
 * Delivery planning and measurement decisions come from the MaxCore server.
 * The Node app never invents a plan locally: an unavailable engine is an
 * explicit failure, not a silent fallback.
 */
import { z } from "zod";
import { MaxCoreAIClient } from "./maxcoreClient.js";
import { requireMaxCore } from "../lib/aiSource.js";

export const adPlanCreativeSchema = z.object({
  creative_id: z.string().min(1).max(128),
  platform: z.string().min(1).max(64).nullable().optional(),
  impressions: z.number().int().min(0).default(0),
  engagements: z.number().int().min(0).default(0),
  clicks: z.number().int().min(0).default(0),
  conversions: z.number().int().min(0).default(0),
});

export const adRecentPostSchema = z.object({
  platform: z.string().min(1).max(64),
  posted_at: z.string().min(1).max(64).nullable().optional(),
});

const adPlanResponseSchema = z.object({
  success: z.literal(true),
  plan: z.object({
    strategy: z.string().min(1),
    slots: z.array(
      z.object({
        creative_id: z.string().min(1),
        platform: z.string().min(1),
        score: z.number(),
        exploration: z.boolean(),
        reason: z.string(),
      }),
    ),
    blocked_platforms: z
      .array(z.object({ platform: z.string(), reason: z.string() }))
      .default([]),
    deferred: z.boolean().default(false),
  }),
  measurement: z.object({
    signal_count: z.number().int().min(0),
    source: z.string(),
  }),
});

const adMeasureResponseSchema = z.object({
  success: z.literal(true),
  measurement: z.object({
    next_action: z.enum(["AMPLIFY", "MAINTAIN", "REFRESH", "TEST"]),
    confidence: z.enum(["high", "medium", "low"]),
    reason: z.string(),
    metrics: z.object({
      impressions: z.number(),
      engagements: z.number(),
      clicks: z.number(),
      conversions: z.number(),
      engagement_rate: z.number(),
      click_rate: z.number(),
      conversion_rate: z.number(),
    }),
    fatigue: z.object({
      level: z.enum(["none", "low", "medium", "high"]),
      decay_percent: z.number(),
      slope_per_day: z.number(),
      points: z.number(),
    }),
    forecast: z
      .object({
        forecast: z.number(),
        low: z.number(),
        high: z.number(),
        samples: z.number(),
      })
      .nullable(),
    forecast_horizon_days: z.number(),
    creative_scores: z.array(
      z.object({
        creative_id: z.string(),
        impressions: z.number(),
        click_rate: z.number(),
        wilson_lower: z.number(),
      }),
    ),
  }),
});

export type AdDeliveryPlan = z.infer<typeof adPlanResponseSchema>;
export type AdDeliveryMeasurement = z.infer<typeof adMeasureResponseSchema>["measurement"];

export class AdEngineContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdEngineContractError";
  }
}

export async function planAdDelivery(input: {
  userId: string;
  campaignId: string;
  objective?: string | null;
  platform?: string | null;
  platforms: string[];
  creatives: Array<z.input<typeof adPlanCreativeSchema>>;
  recentPosts?: Array<z.input<typeof adRecentPostSchema>>;
  dailyPostLimit?: number;
  minHoursBetweenPosts?: number;
}): Promise<AdDeliveryPlan> {
  const response = await MaxCoreAIClient.infer<unknown>(
    "/api/platform/ads/plan",
    {
      user_id: input.userId,
      campaign_id: input.campaignId,
      objective: input.objective ?? "awareness",
      platform: input.platform ?? null,
      platforms: input.platforms,
      creatives: input.creatives.map((creative) =>
        adPlanCreativeSchema.parse(creative),
      ),
      recent_posts: (input.recentPosts ?? []).map((post) =>
        adRecentPostSchema.parse(post),
      ),
      daily_post_limit: Math.max(0, Math.min(100, input.dailyPostLimit ?? 3)),
      min_hours_between_posts: Math.max(
        0,
        Math.min(168, input.minHoursBetweenPosts ?? 4),
      ),
    },
    input.userId,
  );
  const parsed = adPlanResponseSchema.safeParse(
    requireMaxCore(response, "advertising delivery plan"),
  );
  if (!parsed.success) {
    throw new AdEngineContractError(
      "MaxCore advertising delivery plan returned an invalid contract",
    );
  }
  return parsed.data;
}

export async function measureAdDelivery(input: {
  userId: string;
  campaignId: string;
  platform?: string | null;
  series: Array<{
    date?: string;
    impressions: number;
    engagements: number;
    clicks: number;
    conversions: number;
  }>;
  creatives?: Array<z.input<typeof adPlanCreativeSchema>>;
  horizonDays?: number;
}): Promise<AdDeliveryMeasurement> {
  const response = await MaxCoreAIClient.infer<unknown>(
    "/api/platform/ads/measure",
    {
      user_id: input.userId,
      campaign_id: input.campaignId,
      platform: input.platform ?? null,
      series: input.series,
      creatives: (input.creatives ?? []).map((creative) =>
        adPlanCreativeSchema.parse(creative),
      ),
      forecast_horizon_days: Math.max(1, Math.min(90, input.horizonDays ?? 7)),
    },
    input.userId,
  );
  const parsed = adMeasureResponseSchema.safeParse(
    requireMaxCore(response, "advertising delivery measurement"),
  );
  if (!parsed.success) {
    throw new AdEngineContractError(
      "MaxCore advertising measurement returned an invalid contract",
    );
  }
  return parsed.data.measurement;
}
