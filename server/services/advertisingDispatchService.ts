// @ts-nocheck
import { db } from "../db";
import { storage } from "../storage";
import { platformAPI } from "../platform-apis";
import {
  adCampaigns,
  adCreatives,
  contentCalendar,
  notifications,
  socialAccounts,
} from "@shared/schema";
import { eq, and, gte, inArray, lte, sql } from "drizzle-orm";
import { logger } from "../logger.js";
import { notificationService } from "./notificationService.js";
import { autopilotLearningService } from "./autopilotLearningService.js";
import { measureAdDelivery, planAdDelivery } from "./advertisingEngineService.js";
import { SharedMap } from "../lib/sharedMap.js";
import { screenContent, type SafetyVerdict } from "./contentSafetyScreen.js";
import {
  buildClickUrl,
  getPublicTrackingOrigin,
  signTrackingToken,
} from "./adTrackingToken.js";

const SOCIAL_TOKEN_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 h per user+platform
const recentSocialTokenAlerts = new SharedMap<number>("social-token-alerts", { stored: false });

const SOCIAL_TOKEN_ERROR_PATTERN =
  /\b(token|expired|unauthorized|invalid_grant|revoked|reconnect|oauth|not connected|no connected|no social media accounts|permission|401|403)\b/i;

export function isSocialTokenOrConnectionError(message: string | null | undefined): boolean {
  if (!message || typeof message !== "string") return false;
  return SOCIAL_TOKEN_ERROR_PATTERN.test(message);
}

export function resetSocialConnectionAlertCooldowns(): void {
  recentSocialTokenAlerts.clear();
}

export async function notifySocialConnectionIssue(params: {
  userId: string;
  platforms: string[];
  reason: string;
  source: "beat_money_loop" | "advertising_dispatch";
  campaignId?: string;
}): Promise<boolean> {
  const { userId, reason, source, campaignId } = params;
  if (!userId) return false;
  const normalizedPlatforms = Array.from(
    new Set(
      params.platforms
        .map((p) => String(p || "").trim().toLowerCase())
        .filter(Boolean),
    ),
  );
  const platformKey = normalizedPlatforms.length > 0 ? normalizedPlatforms.sort().join(",") : "all";
  const dedupeKey = `${userId}:${platformKey}`;
  const now = Date.now();
  const lastSent = recentSocialTokenAlerts.get(dedupeKey) ?? 0;
  if (now - lastSent < SOCIAL_TOKEN_ALERT_COOLDOWN_MS) {
    return false;
  }
  const durableDedupeKey = `social_token_alert:${dedupeKey}`;
  try {
    const recentNotification = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, userId),
          eq(notifications.type, "system"),
          eq(notifications.actionUrl, "/settings#social-connections"),
          gte(
            notifications.createdAt,
            new Date(now - SOCIAL_TOKEN_ALERT_COOLDOWN_MS),
          ),
          sql`${notifications.metadata}->>'dedupeKey' = ${durableDedupeKey}`,
        ),
      )
      .limit(1);
    if (recentNotification.length > 0) {
      recentSocialTokenAlerts.set(dedupeKey, now);
      return false;
    }
  } catch (err) {
    logger.warn(
      { err, userId, platforms: normalizedPlatforms },
      "Could not check durable social connection alert deduplication",
    );
  }

  const label =
    normalizedPlatforms.length > 0
      ? normalizedPlatforms
          .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
          .join(", ")
      : "your social media accounts";
  const title =
    normalizedPlatforms.length === 1
      ? `Reconnect ${label} to resume ad posting`
      : "Reconnect social profiles to resume ad posting";
  const message =
    normalizedPlatforms.length > 0
      ? `${source === "beat_money_loop" ? "Beat Money Loop" : "Organic ad dispatch"} could not post to ${label} (${reason.slice(0, 180)}). Reconnect your profile in Settings so campaigns can publish automatically.`
      : `${source === "beat_money_loop" ? "Beat Money Loop" : "Organic ad dispatch"} has no active connected social profiles (${reason.slice(0, 180)}). Connect at least one account in Settings to enable automatic promotion.`;

  recentSocialTokenAlerts.set(dedupeKey, now);
  try {
    await notificationService.send({
      userId,
      type: "system",
      title,
      message,
      link: "/settings#social-connections",
      metadata: {
        kind: "social_token_alert",
        dedupeKey: durableDedupeKey,
        source,
        platforms: normalizedPlatforms,
        ...(campaignId ? { campaignId } : {}),
      },
    });
    return true;
  } catch (err) {
    recentSocialTokenAlerts.delete(dedupeKey);
    logger.warn({ err, userId, platforms: normalizedPlatforms }, "Failed to send social connection alert notification");
    return false;
  }
}

/**
 * Advertising Dispatch Service
 *
 * Handles campaign activation by posting creatives to user's connected social media profiles.
 * This enables "Zero-Cost Advertising" through organic social media posting instead of paid ads.
 *
 * Key Features:
 * - Posts campaign creatives to all connected social platforms
 * - Creates content calendar entries for tracking
 * - Collects engagement metrics automatically
 * - Tracks measured organic reach and engagement
 * - Supports scheduled campaign posts
 */
export class AdvertisingDispatchService {
  /**
   * Activate a campaign by posting creatives to user's social media profiles
   *
   * @param campaignId - Campaign to activate
   * @param userId - User ID (for auth and token lookup)
   * @returns Activation results with post IDs and errors
   */
  async activateCampaign(
    campaignId: string,
    userId: string,
  ): Promise<{
    success: boolean;
    message: string;
    results?: {
      postsCreated: number;
      platformsUsed: string[];
      postIds: Record<string, string>;
      calendarEntries: string[];
      errors: string[];
    };
    error?: string;
    code?: string;
    requiredConnections?: string[];
    connectUrl?: string;
  }> {
    try {
      // 1. Get campaign
      const campaigns = await db
        .select()
        .from(adCampaigns)
        .where(
          and(eq(adCampaigns.id, campaignId), eq(adCampaigns.userId, userId)),
        )
        .limit(1);

      if (campaigns?.length === 0) {
        return {
          success: false,
          message: "Campaign not found",
          error:
            "Campaign not found or you do not have permission to activate it",
        };
      }

      const campaign = campaigns[0];

      // 2. Check if campaign is already active
      if (campaign?.status === "active" || campaign?.status === "running") {
        return {
          success: false,
          message: "Campaign is already active",
          error: "This campaign has already been activated",
        };
      }

      // 3. Get campaign creatives
      const creatives = await db
        .select()
        .from(adCreatives)
        .where(eq(adCreatives.campaignId, campaignId));

      if (creatives?.length === 0) {
        return {
          success: false,
          message: "No creatives found",
          error:
            "This campaign has no creatives to post. Please create at least one creative first.",
        };
      }

      // 4. Determine target platforms.
      // NOTE: adCampaigns has a singular `platform` column (NOT `platforms`).
      // Additional fan-out platforms may be supplied via metadata?.fanOutPlatforms.
      const meta = (campaign?.metadata as Record<string, unknown> | null) || {};
      const fanOut = Array.isArray(meta?.fanOutPlatforms)
        ? (meta?.fanOutPlatforms as unknown[]).filter(
            (p): p is string => typeof p === "string",
          )
        : [];
      const requestedPlatforms = Array.from(
        new Set([campaign?.platform, ...fanOut].filter((p): p is string => !!p)),
      );

      // 5. Verify user has connected social accounts
      const connectedPlatforms = await this.getConnectedPlatforms(userId);
      const expiredPlatforms = await this.getExpiredConnectedPlatforms(
        userId,
        requestedPlatforms,
      );
      if (expiredPlatforms.length > 0) {
        await notifySocialConnectionIssue({
          userId,
          platforms: expiredPlatforms,
          reason: "OAuth access token expired; reconnect the affected profiles",
          source: meta?.source === "beat-money-loop"
            ? "beat_money_loop"
            : "advertising_dispatch",
          campaignId,
        });
      }

      if (connectedPlatforms?.length === 0) {
        const isBml = meta?.source === "beat-money-loop";
        if (expiredPlatforms.length === 0) {
          await notifySocialConnectionIssue({
            userId,
            platforms: requestedPlatforms,
            reason: "No social media accounts connected",
            source: isBml ? "beat_money_loop" : "advertising_dispatch",
            campaignId,
          });
        }
        return {
          success: false,
          message: "No social media accounts connected",
          error:
            "You must connect at least one social media account before activating campaigns.",
          requiredConnections: [
            "Twitter",
            "Facebook",
            "Instagram",
            "LinkedIn",
            "TikTok",
          ],
          connectUrl: "/settings#social-connections",
        };
      }

      // Filter to only use platforms that are both requested AND connected
      let platformsToUse = requestedPlatforms?.filter((p) =>
        connectedPlatforms?.includes(p?.toLowerCase()),
      );

      // Self-optimization feedback: optimizeTargeting() persists
      // targetAudience.priorityPlatforms ranked by real engagement — dispatch
      // in that order (and include any connected priority platform even if it
      // wasn't in the original request) so targeting changes take real effect.
      const ta = (campaign?.targetAudience as Record<string, unknown> | null) || {};
      const priority = Array.isArray(ta?.priorityPlatforms)
        ? (ta.priorityPlatforms as unknown[]).filter(
            (p): p is string => typeof p === "string",
          )
        : [];
      if (priority.length > 0) {
        const connectedPriority = priority.filter((p) =>
          connectedPlatforms?.includes(p.toLowerCase()),
        );
        const rank = (p: string) => {
          const i = connectedPriority.findIndex(
            (q) => q.toLowerCase() === p.toLowerCase(),
          );
          return i === -1 ? Number.MAX_SAFE_INTEGER : i;
        };
        platformsToUse = Array.from(
          new Set([...connectedPriority, ...platformsToUse]),
        ).sort((a, b) => rank(a) - rank(b));
      }

      if (platformsToUse?.length === 0) {
        const isBml = meta?.source === "beat-money-loop";
        if (expiredPlatforms.length === 0) {
          await notifySocialConnectionIssue({
            userId,
            platforms: requestedPlatforms,
            reason: `Campaign targets ${requestedPlatforms?.join(", ")} but none are connected`,
            source: isBml ? "beat_money_loop" : "advertising_dispatch",
            campaignId,
          });
        }
        return {
          success: false,
          message: "No connected platforms match campaign targets",
          error: `Campaign targets ${requestedPlatforms?.join(", ")} but you have only connected ${connectedPlatforms?.join(", ")}`,
          requiredConnections: requestedPlatforms,
          connectUrl: "/settings#social-connections",
        };
      }

      // 5b. The delivery plan is MaxCore's decision. It ranks creative ×
      // connected-profile slots from measured delivery, applies the daily cap,
      // and blocks a profile that has not reached its minimum spacing. An
      // unavailable engine is an explicit failure — never a silent plan.
      let deliveryPlan: Awaited<ReturnType<typeof planAdDelivery>>;
      try {
        deliveryPlan = await planAdDelivery({
          userId,
          campaignId,
          objective: campaign.objective,
          platform: campaign.platform,
          platforms: platformsToUse,
          creatives: creatives.map((creative) => {
            const performance =
              (creative.performance as Record<string, unknown> | null) ?? {};
            return {
              creative_id: creative.id,
              platform: null,
              impressions: Math.max(0, Number(performance.impressions ?? 0) || 0),
              engagements: Math.max(0, Number(performance.engagements ?? 0) || 0),
              clicks: Math.max(0, Number(performance.clicks ?? 0) || 0),
              conversions: Math.max(0, Number(performance.conversions ?? 0) || 0),
            };
          }),
          recentPosts: this.recentPostWindows(campaign),
          dailyPostLimit: this.dailyPostLimit(campaign),
          minHoursBetweenPosts: 4,
        });
      } catch (error: unknown) {
        logger.warn(
          { err: error, campaignId, userId },
          "MaxCore advertising delivery plan unavailable",
        );
        return {
          success: false,
          code: "AD_ENGINE_UNAVAILABLE",
          message: "Advertising delivery planning is unavailable",
          error:
            "MaxCore could not produce a delivery plan. No post was published.",
        };
      }

      const slotScore = new Map<string, number>();
      for (const slot of deliveryPlan.plan.slots) {
        slotScore.set(`${slot.creative_id}:${slot.platform}`, slot.score);
      }
      if (deliveryPlan.plan.slots.length === 0) {
        const reasons = deliveryPlan.plan.blocked_platforms
          .map((blocked) => `${blocked.platform}: ${blocked.reason}`)
          .join("; ");
        return {
          success: false,
          code: "AD_DELIVERY_CAPPED",
          message: "No delivery slot is open right now",
          error:
            reasons ||
            "Every connected profile for this campaign has reached its measured delivery limit.",
        };
      }

      // Order both axes by the plan. A profile the planner blocked is not
      // posted to, even if the campaign asked for it.
      const allowedPlatforms = new Set(
        deliveryPlan.plan.slots.map((slot) => slot.platform),
      );
      platformsToUse = platformsToUse.filter((platform) =>
        allowedPlatforms.has(platform),
      );
      const creativeRank = (creativeId: string) =>
        Math.max(
          ...platformsToUse.map(
            (platform) => slotScore.get(`${creativeId}:${platform}`) ?? -1,
          ),
          -1,
        );
      const orderedCreatives = [...creatives].sort(
        (a, b) => creativeRank(b.id) - creativeRank(a.id),
      );

      // 5c. Nothing is claimed or published until the words pass the content
      // policy. When the check cannot run, the whole activation stops here and
      // can simply be tried again; no post went out.
      let verdicts: Map<string, SafetyVerdict>;
      try {
        verdicts = new Map(await Promise.all(orderedCreatives.map(async (creative) => [
          creative.id,
          await screenContent(
            [creative?.headline, creative?.description, creative?.callToAction]
              .filter((part) => typeof part === "string" && part)
              .join("\n"),
            userId,
          ),
        ] as const)));
      } catch (error: unknown) {
        logger.warn({ err: error, campaignId, userId }, "Content policy check unavailable");
        return {
          success: false,
          code: "AD_ENGINE_UNAVAILABLE",
          message: "The content check is unavailable",
          error: "The content check could not run. No post was published.",
        };
      }

      // 6. Post creatives to platforms
      const postResults: Record<string, string> = {};
      const calendarEntries: string[] = [];
      const errors: string[] = [];
      let successfulPosts = 0;
      const deliveredKeys = new Set(
        (((campaign.organicMetrics as Record<string, unknown> | null)?.posts as
          | Array<{ platform?: string; creativeId?: string }>
          | undefined) ?? [])
          .filter((post) => post?.platform && post?.creativeId)
          .map((post) => `${post.creativeId}:${post.platform}`),
      );

      for (const creative of orderedCreatives) {
        // Prepare content for posting.
        // NOTE: adCreatives stores copy in `description`/`headline` and media in
        // `mediaUrl` (there are no `normalizedContent`/`rawContent`/`assetUrls`
        // columns), so read the real columns here.
        const copy = creative?.description || creative?.headline || "";
        // Beat Money Loop creatives carry the beat's audio rendered into a
        // postable video; variants.localMediaPath points at the local file so
        // platforms that upload bytes (Twitter) don't have to re-fetch the URL.
        const variants = (creative?.variants ?? {}) as Record<string, unknown>;
        const localMediaPath =
          typeof variants.localMediaPath === "string"
            ? variants.localMediaPath
            : null;
        // URL-fetching platforms (IG/FB/TikTok) can only use an ABSOLUTE
        // http(s) URL pointing at postable media (video/image). Never hand
        // them a relative path or a raw WAV — post text-only instead, and
        // let byte-upload platforms (Twitter) use the local file.
        const rawMediaUrl = creative.mediaUrl || null;
        const isAbsolute = !!rawMediaUrl && /^https?:\/\//i.test(rawMediaUrl);
        const isPostableMedia =
          isAbsolute && !/\.(wav|mp3|flac|ogg|aiff?)(\?|$)/i.test(rawMediaUrl!);

        // The creative's landingUrl/callToAction were previously generated
        // (e.g. by the Beat Money Loop) but dropped here, so the post that
        // actually reached the user's connected social account never carried
        // the buy link or CTA — only the caption body. Social platforms don't
        // accept a separate "link" field on an organic text post, so the link
        // and CTA must be appended into the copy itself. Skip if the caption
        // already embeds the same link (MaxCore-generated captions already do).
        const landingUrl =
          typeof creative.landingUrl === "string" && creative.landingUrl
            ? creative.landingUrl
            : null;
        const callToAction =
          typeof creative.callToAction === "string" && creative.callToAction
            ? creative.callToAction
            : null;
        const hashtags = this.extractHashtags(copy);
        const verdict = verdicts.get(creative.id);
        if (!verdict?.allowed) {
          errors.push(
            `${creative.id}: held by the content policy (${verdict?.categories.join(", ") || verdict?.severity || "not checked"})`,
          );
          continue;
        }

        const publishResults: Array<{
          success?: boolean;
          postId?: string;
          platform: string;
          error?: string;
          deliveryLogId?: string;
        }> = [];
        const creativePlatforms = platformsToUse
          .filter((platform) => slotScore.has(`${creative.id}:${platform}`))
          .sort(
            (a, b) =>
              (slotScore.get(`${creative.id}:${b}`) ?? 0) -
              (slotScore.get(`${creative.id}:${a}`) ?? 0),
          );

        for (const platform of creativePlatforms) {
          const deliveryKey = `${campaignId}:${creative.id}:${platform}`;
          if (deliveredKeys.has(`${creative.id}:${platform}`)) continue;

          // Claim the delivery before publishing. A retried activation or a
          // second worker conflicts on the unique key and will not post twice.
          let claim: { claimed: boolean; id?: string };
          try {
            claim = await storage.claimAdDelivery({
              variantId: creative.id,
              platform,
              deliveryKey,
              platformResponse: {
                type: "organic_post_claim",
                campaignId,
                creativeId: creative.id,
              },
            });
          } catch (error: unknown) {
            errors.push(
              `${platform}: could not claim delivery (${(error as Error)?.message})`,
            );
            continue;
          }
          if (!claim.claimed) {
            errors.push(`${platform}: delivery already claimed`);
            continue;
          }

          // Every destination link is a signed first-party click URL, so the
          // click is measured by this app and redirects to the owned landing
          // page. If no public origin is configured, the original link stays
          // and the delivery log records that measurement was unavailable.
          const finalLink = this.trackedLinkFor(
            creative,
            campaign,
            platform,
            landingUrl,
          );
          const linkAlreadyInCopy = !!finalLink && copy.includes(finalLink);
          const linkAlreadyInCopyLegacy =
            !!landingUrl && copy.includes(landingUrl);
          const copyWithCta = [
            copy,
            !linkAlreadyInCopy && !linkAlreadyInCopyLegacy && callToAction && finalLink
              ? `${callToAction}: ${finalLink}`
              : !linkAlreadyInCopy && !linkAlreadyInCopyLegacy && finalLink
                ? finalLink
                : null,
          ]
            .filter(Boolean)
            .join("\n")
            .trim();

          const content = {
            text: copyWithCta,
            body: copyWithCta,
            mediaUrl: isPostableMedia ? rawMediaUrl : null,
            mediaLocalPath: localMediaPath,
            hashtags,
            ...(finalLink ? { landingUrl: finalLink } : {}),
            ...(callToAction ? { callToAction } : {}),
          };

          // One profile at a time, in planned order. A failed profile is
          // retried once with a short backoff before it is recorded as failed.
          let results: Array<{
            success?: boolean;
            postId?: string;
            platform: string;
            error?: string;
            deliveryLogId?: string;
          }> = [];
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              results = (await platformAPI?.publishContent(
                content,
                [platform],
                userId,
              )) ?? [];
            } catch (error: unknown) {
              results = [
                {
                  platform,
                  success: false,
                  error: (error as Error)?.message || "publish failed",
                },
              ];
            }
            if (results.some((result) => result?.success && result?.postId)) break;
            if (attempt === 0) {
              await new Promise((resolve) => setTimeout(resolve, 500));
            }
          }
          publishResults.push(
            ...results.map((result) => ({
              ...result,
              deliveryLogId: claim.id,
            })),
          );
        }

        // Process results
        for (const result of publishResults) {
          if (result?.success && result?.postId) {
            postResults[`${result.platform}_${creative.id}`] = result?.postId;
            successfulPosts++;

            // Create content calendar entry
            try {
              const calendarEntry = await this.createCalendarEntry(
                userId,
                creative,
                result?.platform,
                result?.postId,
                campaign,
              );
              calendarEntries?.push((calendarEntry as any)?.id);
            } catch (err: unknown) {
              logger.warn({ err: err }, "Failed to create calendar entry:");
              errors?.push(
                `Calendar entry failed for ${result?.platform}: ${(err as any)?.message}`,
              );
            }

            // Complete the claimed delivery log.
            try {
              const delivered = {
                platformAdId: result.postId,
                deliveryStatus: "active" as const,
                platformResponse: {
                  type: "organic_post",
                  posted_at: new Date().toISOString(),
                  campaignId,
                  creativeId: creative.id,
                  deliveryKey: `${campaignId}:${creative.id}:${result.platform}`,
                },
                deliveredAt: new Date(),
              };
              if (result.deliveryLogId) {
                await storage.updateAdDeliveryLog(result.deliveryLogId, delivered);
              } else {
                await storage.createAdDeliveryLog({
                  variantId: creative.id,
                  platform: result.platform,
                  ...delivered,
                  deliveryKey: delivered.platformResponse.deliveryKey,
                });
              }
            } catch (err: unknown) {
              logger.warn({ err: err }, "Failed to complete delivery log:");
            }
          } else {
            errors?.push(
              `${result?.platform}: ${result?.error || "Unknown error"}`,
            );
            if (isSocialTokenOrConnectionError(result?.error)) {
              const isBml = meta?.source === "beat-money-loop";
              await notifySocialConnectionIssue({
                userId,
                platforms: result?.platform ? [result.platform] : [],
                reason: result?.error || "OAuth token expired or invalid",
                source: isBml ? "beat_money_loop" : "advertising_dispatch",
                campaignId,
              });
            }

            // Record the failed delivery on its claimed row.
            try {
              if (result.deliveryLogId) {
                await storage.updateAdDeliveryLog(result.deliveryLogId, {
                  deliveryStatus: "failed",
                  errorMessage: result.error || "Unknown error",
                  retryCount: 1,
                });
              } else {
                await storage.createAdDeliveryLog({
                  variantId: creative.id,
                  platform: result.platform,
                  deliveryStatus: "failed",
                  errorMessage: result.error || "Unknown error",
                  retryCount: 1,
                });
              }
            } catch (err: unknown) {
              logger.warn({ err: err }, "Failed to update delivery log:");
            }
          }
        }
      }

      // 7. Update campaign status and metrics
      const organicMetrics = {
        posts: Object.entries(postResults).map(([key, postId]) => {
          const [platform] = key?.split("_") ?? [];
          // Key format is `${platform}_${creative.id}` — recover the creative
          // id so per-creative performance can drive optimizeCreative().
          const creativeId = key?.slice((platform?.length ?? 0) + 1) || undefined;
          return {
            platform,
            creativeId,
            posted: true,
            postId,
            metrics: {
              impressions: 0,
              engagements: 0,
              shares: 0,
              clicks: 0,
              reach: 0,
              engagementRate: 0,
            },
            postedAt: new Date().toISOString(),
            organicBoost: 0,
            lastUpdated: new Date().toISOString(),
          };
        }),
        totalPosts: successfulPosts,
        platformsUsed: platformsToUse,
        activatedAt: new Date().toISOString(),
      };

      // Only mark "active" when at least one post actually went through.
      // Keeping status as "draft" when 0 posts succeed allows the campaign to
      // be re-dispatched later (e.g. once expired tokens are refreshed) without
      // the "already active" guard blocking it.
      await db
        .update(adCampaigns)
        .set({
          status: successfulPosts > 0 ? "active" : "draft",
          organicMetrics: organicMetrics as Record<string, unknown>,
          connectedPlatforms: platformsToUse as unknown as Record<string, unknown>,
          aiOptimizations: {
            ...((campaign.aiOptimizations as Record<string, unknown> | null) ?? {}),
            deliveryPlan: {
              strategy: deliveryPlan.plan.strategy,
              slots: deliveryPlan.plan.slots,
              blockedPlatforms: deliveryPlan.plan.blocked_platforms,
              signalCount: deliveryPlan.measurement.signal_count,
              plannedAt: new Date().toISOString(),
            },
          },
        })
        .where(eq(adCampaigns.id, campaignId));

      // 8. Return success
      return {
        success: true,
        message: `Campaign activated! Posted ${successfulPosts} times across ${platformsToUse?.length} platforms.`,
        results: {
          postsCreated: successfulPosts,
          platformsUsed: platformsToUse,
          postIds: postResults,
          calendarEntries,
          errors,
        },
      };
    } catch (error: unknown) {
      logger.warn({ err: error }, "Campaign activation error:");
      return {
        success: false,
        message: "Campaign activation failed",
        error:
          (error as any)?.message ||
          "An unexpected error occurred during campaign activation",
      };
    }
  }

  /**
   * Collect engagement metrics for active campaigns
   * Should be called periodically (e?.g., every 6-24 hours)
   *
   * @param campaignId - Campaign to update metrics for
   * @param userId - User ID for auth
   */
  async collectCampaignEngagement(
    campaignId: string,
    userId: string,
  ): Promise<void> {
    try {
      // Get campaign
      const campaigns = await db
        .select()
        .from(adCampaigns)
        .where(
          and(eq(adCampaigns.id, campaignId), eq(adCampaigns.userId, userId)),
        )
        .limit(1);

      if (campaigns?.length === 0) {
        throw new Error("Campaign not found");
      }

      const campaign = campaigns[0];
      const organicMetrics = campaign?.organicMetrics as Record<string, unknown>;

      if (!organicMetrics || !organicMetrics?.posts) {
        logger.info({ value: campaignId }, "No organic posts to track for campaign");
        return;
      }

      // Update metrics for each post
      const updatedPosts = [];
      const creatives = await db
        .select()
        .from(adCreatives)
        .where(
          and(
            eq(adCreatives.campaignId, campaignId),
            eq(adCreatives.userId, userId),
          ),
        );
      const creativesById = new Map(
        creatives.map((creative) => [creative.id, creative]),
      );
      let totalImpressions = 0;
      let totalEngagements = 0;
      let totalReach = 0;
      const creativeMetrics = new Map<
        string,
        { impressions: number; engagements: number; reach: number }
      >();

      for (const post of organicMetrics?.posts ?? []) {
        if (!post?.postId) continue;

        try {
          // Collect engagement data from platform
          const engagement = await platformAPI?.collectEngagementData(
            post?.postId,
            post?.platform,
            userId,
          );

          // Update post metrics
          const updatedPost = {
            ...post,
            metrics: {
              impressions: Number(engagement?.impressions ?? engagement?.views) || 0,
              likes: Number(engagement?.likes) || 0,
              comments: Number(engagement?.comments) || 0,
              shares: Number(engagement?.shares) || 0,
              saves: Number(engagement?.saves) || 0,
              clicks: Number(engagement?.clicks) || 0,
              engagements:
                (Number(engagement?.likes) || 0) +
                (Number(engagement?.comments) || 0) +
                (Number(engagement?.shares) || 0),
              reach: Number(engagement?.reach ?? engagement?.impressions) || 0,
              engagementRate: Number(engagement?.engagementRate) || 0,
            },
            organicBoost: this.calculateOrganicBoost(engagement),
            lastUpdated: new Date().toISOString(),
          };

          updatedPosts?.push(updatedPost);
          const oldMetrics = (post.metrics || {}) as Record<string, unknown>;
          const currentMetrics = updatedPost.metrics;
          const hasObservedData =
            currentMetrics.impressions > 0 ||
            currentMetrics.engagements > 0 ||
            currentMetrics.reach > 0;
          const metricsChanged = [
            "impressions",
            "likes",
            "comments",
            "shares",
            "saves",
            "clicks",
            "engagements",
            "reach",
            "engagementRate",
          ].some(
            (key) =>
              Number(oldMetrics[key] || 0) !==
              Number(currentMetrics[key as keyof typeof currentMetrics] || 0),
          );
          if (hasObservedData && metricsChanged) {
            const creative =
              typeof post.creativeId === "string"
                ? creativesById.get(post.creativeId)
                : undefined;
            const source =
              (campaign.metadata as Record<string, unknown> | null)?.source ===
              "advertising-autopilot"
                ? "advertising_autopilot"
                : "advertising_campaign";
            const variants = (creative?.variants || {}) as Record<
              string,
              unknown
            >;
            const declaredMediaType = String(
              variants.content_type ?? variants.mediaType ?? "",
            );
            const mediaType = ["text", "image", "video", "audio"].includes(
              declaredMediaType,
            )
              ? declaredMediaType
              : creative?.mediaUrl
                ? "unknown"
                : "text";
            try {
              await autopilotLearningService.recordPerformance(
                userId,
                {
                  platform: post.platform,
                  contentType: "advertising_campaign_post",
                  hashtags: this.extractHashtags(
                    creative?.description || creative?.headline || "",
                  ),
                  contentText: creative?.description || creative?.headline || "",
                  mediaType,
                  ...(mediaType !== "text" &&
                  mediaType !== "unknown" &&
                  typeof creative?.id === "string" &&
                  typeof creative?.mediaUrl === "string" &&
                  creative.mediaUrl.trim().length > 0 &&
                  typeof currentMetrics.engagementRate === "number" &&
                  Number.isFinite(currentMetrics.engagementRate)
                    ? {
                        media: [
                          {
                            modality: mediaType as
                              | "image"
                              | "audio"
                              | "video",
                            assetId: creative.id,
                            engagementRate: currentMetrics.engagementRate,
                          },
                        ],
                      }
                    : {}),
                  postId: post.postId,
                  postedAt: post.postedAt
                    ? new Date(post.postedAt)
                    : new Date(
                        (organicMetrics.activatedAt as string | undefined) ??
                          Date.now(),
                      ),
                  metadata: {
                    source,
                    campaignId,
                    creativeId:
                      typeof post.creativeId === "string"
                        ? post.creativeId
                        : undefined,
                  },
                },
                {
                  impressions: currentMetrics.impressions,
                  clicks: currentMetrics.clicks,
                  shares: currentMetrics.shares,
                  likes: currentMetrics.likes,
                  comments: currentMetrics.comments,
                  saves: currentMetrics.saves,
                  reach: currentMetrics.reach,
                  engagementRate: currentMetrics.engagementRate,
                },
              );
            } catch (learningError) {
              logger.warn(
                { err: learningError, campaignId, postId: post.postId, userId },
                "Failed to send measured advertising outcome to MaxCore learning",
              );
            }
          }
          if (typeof post.creativeId === "string") {
            const current = creativeMetrics.get(post.creativeId) ?? {
              impressions: 0,
              engagements: 0,
              reach: 0,
            };
            current.impressions += Number(updatedPost.metrics.impressions) || 0;
            current.engagements += Number(updatedPost.metrics.engagements) || 0;
            current.reach += Number(updatedPost.metrics.reach) || 0;
            creativeMetrics.set(post.creativeId, current);
          }

          // Aggregate totals
          totalImpressions += updatedPost?.metrics.impressions;
          totalEngagements += updatedPost?.metrics.engagements;
          totalReach += updatedPost?.metrics.reach;
        } catch (err: unknown) {
          logger.warn(
            `Failed to collect engagement for ${post?.platform} post ${post?.postId}:`,
            (err as any)?.message,
          );
          updatedPosts?.push(post); // Keep existing data
        }
      }

      // Update campaign with new metrics
      const updatedOrganicMetrics = {
        ...organicMetrics,
        posts: updatedPosts,
        totalImpressions,
        totalEngagements,
        totalReach,
        avgEngagementRate:
          totalImpressions > 0 ? totalEngagements / (totalImpressions || 1) : 0,
        lastCollected: new Date().toISOString(),
      };

      await db
        .update(adCampaigns)
        .set({
          impressions: totalImpressions,
          clicks: totalEngagements, // Using clicks field for total engagements
          organicMetrics: updatedOrganicMetrics as Record<string, unknown>,
        })
        .where(eq(adCampaigns.id, campaignId));
      // A/B-test and creative-fatigue reads are per creative. Persist the
      // actual post measurements there as well instead of leaving their
      // performance JSON permanently at zero.
      await Promise.all(
        Array.from(creativeMetrics.entries()).map(([creativeId, metrics]) =>
          db
            .update(adCreatives)
            .set({
              performance: {
                impressions: metrics.impressions,
                clicks: metrics.engagements,
                engagements: metrics.engagements,
                reach: metrics.reach,
              },
            })
            .where(
              and(
                eq(adCreatives.id, creativeId),
                eq(adCreatives.campaignId, campaignId),
                eq(adCreatives.userId, userId),
              ),
            ),
        ),
      );

      // The measurement decision also comes from MaxCore. Collection already
      // succeeded, so a failed decision is logged and does not discard data.
      try {
        const series = (updatedPosts as Array<Record<string, unknown>>).map(
          (post) => {
            const metrics = (post.metrics ?? {}) as Record<string, unknown>;
            return {
              ...(typeof post.postedAt === "string"
                ? { date: post.postedAt }
                : {}),
              impressions: Number(metrics.impressions ?? 0) || 0,
              engagements: Number(metrics.engagements ?? 0) || 0,
              clicks: Number(metrics.clicks ?? 0) || 0,
              conversions: Number(metrics.conversions ?? 0) || 0,
            };
          },
        );
        const measurement = await measureAdDelivery({
          userId,
          campaignId,
          platform: campaign?.platform,
          series,
          creatives: Array.from(creativeMetrics.entries()).map(
            ([creativeId, metrics]) => ({
              creative_id: creativeId,
              platform: null,
              impressions: metrics.impressions,
              engagements: metrics.engagements,
              clicks: 0,
              conversions: 0,
            }),
          ),
          horizonDays: 7,
        });
        await db
          .update(adCampaigns)
          .set({
            aiOptimizations: {
              ...((campaign?.aiOptimizations as Record<string, unknown> | null) ?? {}),
              measurement: {
                ...measurement,
                measuredAt: new Date().toISOString(),
              },
            },
            updatedAt: new Date(),
          })
          .where(eq(adCampaigns.id, campaignId));
      } catch (measurementError) {
        logger.warn(
          { err: measurementError, campaignId, userId },
          "MaxCore advertising measurement unavailable for this collection",
        );
      }

      logger.info(
        `✅ Updated engagement metrics for campaign ${campaignId}: ${totalImpressions} impressions, ${totalEngagements} engagements`,
      );
    } catch (error: unknown) {
      logger.warn({ err: error }, "Failed to collect campaign engagement:");
    }
  }

  /**
   * Get list of connected social media platforms for a user
   *
   * @param userId - User ID
   * @returns Array of connected platform names (lowercase)
   */
  private async getConnectedPlatforms(userId: string): Promise<string[]> {
    const rows = await db
      .select({ platform: socialAccounts.platform })
      .from(socialAccounts)
      .where(
        and(
          eq(socialAccounts.userId, userId),
          eq(socialAccounts.isActive, true),
          // Exclude accounts whose OAuth tokens have already expired.
          // Platforms that don't use token_expires_at (e.g. Instagram, Facebook,
          // Threads) leave it NULL — treat NULL as "never expires" (still valid).
          sql`(${socialAccounts.tokenExpiresAt} IS NULL OR ${socialAccounts.tokenExpiresAt} > NOW())`,
        ),
      );
    return rows.map((r) => r.platform.toLowerCase());
  }

  private async getExpiredConnectedPlatforms(
    userId: string,
    requestedPlatforms: string[],
  ): Promise<string[]> {
    if (requestedPlatforms.length === 0) return [];
    const rows = await db
      .select({ platform: socialAccounts.platform })
      .from(socialAccounts)
      .where(
        and(
          eq(socialAccounts.userId, userId),
          eq(socialAccounts.isActive, true),
          inArray(socialAccounts.platform, requestedPlatforms),
          lte(socialAccounts.tokenExpiresAt, new Date()),
        ),
      );
    return Array.from(new Set(rows.map((row) => row.platform.toLowerCase())));
  }

  /** Per-campaign daily cap from metadata, clamped to a production range. */
  private dailyPostLimit(campaign: { metadata?: unknown }): number {
    const configured = Number(
      (campaign.metadata as Record<string, unknown> | null)?.dailyPostLimit,
    );
    return Number.isInteger(configured) && configured >= 0 && configured <= 10
      ? configured
      : 3;
  }

  /**
   * Recent post timestamps per connected profile, used by the planner's
   * minimum-spacing rule. Only measured post records are returned.
   */
  private recentPostWindows(campaign: {
    organicMetrics?: unknown;
  }): Array<{ platform: string; posted_at: string | null }> {
    const posts =
      ((campaign.organicMetrics as Record<string, unknown> | null)?.posts as
        | Array<{ platform?: string; postedAt?: string }>
        | undefined) ?? [];
    return posts
      .filter((post) => typeof post?.platform === "string" && post.platform)
      .map((post) => ({
        platform: String(post.platform),
        posted_at: typeof post.postedAt === "string" ? post.postedAt : null,
      }));
  }

  /**
   * Signed first-party click link for one creative on one profile. Falls back
   * to the owned landing page when no public tracking origin is configured so
   * a post never ships a broken relative link.
   */
  private trackedLinkFor(
    creative: { id: string; userId: string },
    campaign: { id: string },
    platform: string,
    landingUrl: string | null,
  ): string | null {
    if (!landingUrl) return null;
    const origin = getPublicTrackingOrigin();
    if (!origin) return landingUrl;
    try {
      const token = signTrackingToken({
        userId: creative.userId,
        campaignId: campaign.id,
        creativeId: creative.id,
        platform,
        kind: "click",
      });
      return buildClickUrl(token, origin) ?? landingUrl;
    } catch (error) {
      logger.warn(
        { err: error, creativeId: creative.id },
        "Could not sign first-party click link; using the owned landing page",
      );
      return landingUrl;
    }
  }

  /**
   * Create a content calendar entry for a posted creative
   *
   * @param userId - User ID
   * @param creative - Creative that was posted
   * @param platform - Platform where it was posted
   * @param postId - Post ID from the platform
   * @param campaign - Campaign the creative belongs to
   */
  private async createCalendarEntry(
    userId: string,
    creative: unknown,
    platform: string,
    _postId: string,
    campaign: unknown,
  ): Promise<unknown> {
    const entry = await db
      .insert(contentCalendar)
      .values({
        userId,
        title: `${(campaign as any)?.name} - ${platform}`,
        scheduledAt: new Date(), // Already published
        platform,
        status: "published",
        contentType: "campaign_post",
        campaignId: (campaign as any)?.id ?? null,
        content: (creative as any)?.description || (creative as any)?.headline || "",
        mediaUrls: ((creative as unknown as any)?.mediaUrl ? [(creative as any).mediaUrl] : null) as Record<string, unknown>,
        tags: this.extractHashtags(
          (creative as any)?.description || (creative as any)?.headline || "",
        ) as Record<string, unknown>,
        publishedAt: new Date(),
      })
      .returning();

    return entry[0];
  }

  /**
   * Extract hashtags from content text
   *
   * @param text - Content text
   * @returns Array of hashtags
   */
  private extractHashtags(text: string): string[] {
    const hashtagRegex = /#[\w]+/g;
    const matches = text?.match(hashtagRegex);
    return matches || [];
  }

  /**
   * Calculate organic boost compared to paid ads
   *
   * @param engagement - Engagement metrics from platform
   * @returns Organic boost percentage
   */
  private calculateOrganicBoost(engagement: unknown): number {
    // Organic posts typically get 100-300% more engagement per impression than paid ads
    // This is a simplified calculation
    const engagementRate = (engagement as any)?.engagementRate || 0;
    const avgPaidAdEngagementRate = 0.01; // 1% baseline for paid ads

    if (engagementRate > avgPaidAdEngagementRate) {
      return (
        ((engagementRate - avgPaidAdEngagementRate) / avgPaidAdEngagementRate) *
        100
      );
    }

    return 0;
  }

  /**
   * Batch collect engagement for all active campaigns
   * This should be called by a cron job every 6-24 hours
   *
   * @param userId - Optional user ID to limit to specific user
   */
  async collectAllActiveEngagement(userId?: string): Promise<void> {
    try {
      // Get all active campaigns
      const activeCampaigns = userId
        ? await db
            .select()
            .from(adCampaigns)
            .where(
              and(
                eq(adCampaigns.status, "active"),
                eq(adCampaigns.userId, userId),
              ),
            )
            .limit(200)
        : await db
            .select()
            .from(adCampaigns)
            .where(eq(adCampaigns.status, "active"))
            .limit(200);

      logger.info(
        `🔄 Collecting engagement for ${activeCampaigns?.length} active campaigns...`,
      );

      for (const campaign of activeCampaigns) {
        await this.collectCampaignEngagement(campaign?.id, campaign?.userId);

        // Small delay to avoid rate limits
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }

      logger.info(
        `✅ Finished collecting engagement for ${activeCampaigns?.length} campaigns`,
      );
    } catch (error: unknown) {
      logger.warn({ err: error }, "Failed to collect all engagement:");
    }
  }

  /**
   * Legacy method for variant-based dispatch (backwards compatibility)
   * Now uses the new platformAPI system under the hood
   */
  async dispatchToPlatform(
    platform: string,
    variant: unknown,
    userId: string,
    _campaign: unknown,
  ): Promise<unknown> {
    try {
      // Prepare content from variant
      const content = {
        text: (variant as any).content || (variant as any)?.normalizedContent || "",
        body: (variant as any).content || (variant as any)?.normalizedContent || "",
        mediaUrl:
          (variant as any)?.assetUrls && (variant as any)?.assetUrls.length > 0
            ? (variant as any)?.assetUrls[0]
            : null,
        hashtags: this.extractHashtags((variant as any)?.content || ""),
      };

      // Post using platformAPI
      const results = await platformAPI?.publishContent(
        content,
        [platform],
        userId,
      );
      const result = results[0];

      if (result?.success && result?.postId) {
        // Log success
        await storage.createAdDeliveryLog({
          variantId: (variant as any).id,
          platform: result.platform,
          platformAdId: result.postId,
          deliveryStatus: "active",
          platformResponse: {
            type: "organic_post",
            posted_at: new Date().toISOString(),
          },
          deliveredAt: new Date(),
        });

        return {
          id: result.postId,
          type: "organic_post",
          status: "published",
          reach_type: "organic",
          posted_at: new Date().toISOString(),
        };
      } else {
        throw new Error(result?.error || "Failed to post to platform");
      }
    } catch (error: unknown) {
      // Log failure
      await storage.createAdDeliveryLog({
        variantId: (variant as any).id,
        platform,
        deliveryStatus: "failed",
        errorMessage: (error as Error).message,
        retryCount: 1,
      });
      throw error;
    }
  }

  /**
   * Load a campaign by id (internal/autonomous context — no user filter).
   */
  private async getCampaignById(campaignId: string) {
    const rows = await db
      .select()
      .from(adCampaigns)
      .where(eq(adCampaigns.id, campaignId))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * Aggregate real stored delivery metrics for a campaign.
   * Derived entirely from data collected by collectCampaignEngagement —
   * returns zeros when nothing has been collected yet (never fabricated).
   */
  async getCampaignMetrics(campaignId: string): Promise<{
    impressions: number;
    engagements: number;
    ctr: number;
    conversionRate: number;
    perPlatform: Record<
      string,
      { impressions: number; engagements: number; posts: number }
    >;
  }> {
    const campaign = await this.getCampaignById(campaignId);
    if (!campaign) throw new Error(`Campaign ${campaignId} not found`);

    const organic = (campaign.organicMetrics ?? {}) as {
      posts?: Array<{
        platform?: string;
        metrics?: {
          impressions?: number;
          engagements?: number;
          clicks?: number;
        };
      }>;
      totalImpressions?: number;
      totalEngagements?: number;
    };

    const impressions =
      organic.totalImpressions ?? campaign.impressions ?? 0;
    const engagements = organic.totalEngagements ?? campaign.clicks ?? 0;

    const perPlatform: Record<
      string,
      { impressions: number; engagements: number; posts: number }
    > = {};
    for (const post of organic.posts ?? []) {
      const platform = post.platform || "unknown";
      if (!perPlatform[platform])
        perPlatform[platform] = { impressions: 0, engagements: 0, posts: 0 };
      perPlatform[platform].impressions += post.metrics?.impressions ?? 0;
      perPlatform[platform].engagements += post.metrics?.engagements ?? 0;
      perPlatform[platform].posts += 1;
    }

    const ctr = impressions > 0 ? engagements / impressions : 0;
    // Organic delivery has no conversion pixel; approximate conversion rate
    // as engagement depth (engagements per impression) — same source data,
    // clearly a proxy, never invented.
    const conversionRate = ctr;

    return { impressions, engagements, ctr, conversionRate, perPlatform };
  }

  /**
   * Refocus targeting on the platforms that actually perform.
   * Real side effect: rewrites targetAudience.priorityPlatforms (read on the
   * next dispatch) and appends to aiOptimizations.history.
   */
  async optimizeTargeting(campaignId: string): Promise<boolean> {
    const campaign = await this.getCampaignById(campaignId);
    if (!campaign) return false;
    const metrics = await this.getCampaignMetrics(campaignId);

    const ranked = Object.entries(metrics.perPlatform)
      .map(([platform, m]) => ({
        platform,
        rate: m.impressions > 0 ? m.engagements / m.impressions : 0,
      }))
      .sort((a, b) => b.rate - a.rate);

    if (ranked.length === 0) {
      logger.info(
        `[AdDispatch] optimizeTargeting(${campaignId}): no per-platform data yet — skipping`,
      );
      return false;
    }

    const priorityPlatforms = ranked
      .filter((r) => r.rate > 0)
      .map((r) => r.platform);
    const targetAudience = {
      ...((campaign.targetAudience as Record<string, unknown>) ?? {}),
      priorityPlatforms:
        priorityPlatforms.length > 0
          ? priorityPlatforms
          : ranked.map((r) => r.platform),
    };

    await db
      .update(adCampaigns)
      .set({
        targetAudience,
        aiOptimizations: this.appendOptimization(campaign, {
          type: "targeting",
          priorityPlatforms: targetAudience.priorityPlatforms,
          basis: ranked,
        }),
        updatedAt: new Date(),
      })
      .where(eq(adCampaigns.id, campaignId));
    logger.info(
      `[AdDispatch] optimizeTargeting(${campaignId}): priority=${(targetAudience.priorityPlatforms as string[]).join(",")}`,
    );
    return true;
  }

  /**
   * Reorder creatives so best-engaging variants dispatch first.
   * Real side effect: rewrites creativeIds order + aiOptimizations.history.
   */
  async optimizeCreative(campaignId: string): Promise<boolean> {
    const campaign = await this.getCampaignById(campaignId);
    if (!campaign) return false;
    const ids = campaign.creativeIds ?? [];
    if (ids.length < 2) {
      logger.info(
        `[AdDispatch] optimizeCreative(${campaignId}): ${ids.length} creative(s) — nothing to reorder`,
      );
      return false;
    }

    // Score creatives by engagement recorded on delivery logs / organic posts.
    const organic = (campaign.organicMetrics ?? {}) as {
      posts?: Array<{
        creativeId?: string;
        metrics?: { engagements?: number; impressions?: number };
      }>;
    };
    const score = new Map<string, number>();
    for (const post of organic.posts ?? []) {
      if (!post.creativeId) continue;
      const imp = post.metrics?.impressions ?? 0;
      const eng = post.metrics?.engagements ?? 0;
      const rate = imp > 0 ? eng / imp : 0;
      score.set(post.creativeId, Math.max(score.get(post.creativeId) ?? 0, rate));
    }
    if (score.size === 0) {
      logger.info(
        `[AdDispatch] optimizeCreative(${campaignId}): no creative-level metrics yet — skipping`,
      );
      return false;
    }

    const reordered = [...ids].sort(
      (a, b) => (score.get(b) ?? 0) - (score.get(a) ?? 0),
    );
    if (reordered.join() === ids.join()) return false; // no change → no claim

    await db
      .update(adCampaigns)
      .set({
        creativeIds: reordered,
        aiOptimizations: this.appendOptimization(campaign, {
          type: "creative",
          order: reordered,
          scores: Object.fromEntries(score),
        }),
        updatedAt: new Date(),
      })
      .where(eq(adCampaigns.id, campaignId));
    logger.info(
      `[AdDispatch] optimizeCreative(${campaignId}): reordered ${reordered.length} creatives by engagement`,
    );
    return true;
  }

  /** Append an entry to aiOptimizations.history, preserving existing keys. */
  private appendOptimization(
    campaign: { aiOptimizations?: unknown },
    entry: Record<string, unknown>,
  ): Record<string, unknown> {
    const existing =
      (campaign.aiOptimizations as Record<string, unknown>) ?? {};
    const history = Array.isArray(existing.history) ? existing.history : [];
    return {
      ...existing,
      realTimeOptimization: true,
      history: [...history, { ...entry, at: new Date().toISOString() }].slice(
        -50,
      ),
    };
  }
}

export const advertisingDispatchService = new AdvertisingDispatchService();
