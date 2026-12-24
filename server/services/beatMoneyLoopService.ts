/**
 * Beat Money Loop Service
 * =======================
 * Admin-only autonomous revenue loop:
 *   1. SCAN   — pull live music-industry context (trending genre / mood / tempo)
 *               from musicIndustryContextFilter (which is fed by industryMonitorService).
 *   2. GENERATE — request a beat WAV from the INTERNAL MaxCore subsystem ONLY
 *               with fresh public awareness and explicit musical direction. There is
 *               NO local fallback — if MaxCore is unreachable the cycle fails
 *               explicitly. The scan context is forwarded so generation is
 *               biased toward what's trending.
 *   3. PRICE  — compute competitive price = median(recent published beats in
 *               same genre) × 0.95 (5 % undercut). Falls back to $29.99.
 *   4. UPLOAD — insert a row into `beats` (admin-owned, published) and upload
 *               the WAV bytes to PDIM via storageService.uploadFile.
 *   5. PROMOTE — generate and dispatch an organic social campaign for the
 *               marketplace listing (zero paid-ad budget).
 *   6. WAIT FOR SALE — social promotion points buyers to the marketplace;
 *               only a completed marketplace order marks the beat sold.
 *   7. RECORD — track listing, promotion outcome and verified sale state.
 *   8. ANALYSE — next cadence is computed from current industry confidence
 *               and recent cycle outcomes (consecutive failures back off).
 *
 * Heartbeat: the scheduler ticks every 30 min and calls `tick()`. A new cycle
 * runs only when (enabled && now ≥ state.nextRunAt). Adaptive cadence is
 * bounded to [1 h, 24 h].
 *
 * Admin gating: resolved at startup by querying users WHERE role='admin' AND
 * email=ADMIN_EMAIL. Cached in memory; the loop disables itself if no match is
 * found so a re-created admin account is picked up on next restart.
 *
 * Paused by default — operator flips `enabled=true` via POST /api/admin/beat-money-loop/enable.
 */

import { db, pool } from "../db.js";
import type { PoolClient } from "@neondatabase/serverless";
import {
  beats,
  listings,
  listingLicenseTiers,
  orders,
  commerceSources,
  commerceAllocations,
  beatMoneyLoopState,
  beatMoneyLoopCycles,
  adCampaigns,
  adCreatives,
  systemSettings,
  users,
  royaltySplits,
  type BeatMoneyLoopState,
  type BeatMoneyLoopCycle,
} from "@shared/schema";
import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { logger } from "../logger.js";
import { storageService } from "./storageService.js";
import { distributedCache } from "../infrastructure/distributedCache.js";
import { MaxCoreAIClient } from "./unifiedAIController.js";
import {
  captureGenerationPoll,
  runAccountOwnedGeneration,
} from "./generationLearningCapture.js";
import {
  getAwarenessContext,
} from "./awarenessContext.js";
import { prepareGenerationAwareness } from "./generationAwareness.js";
import { validateGeneratedArtifact } from "./generatedArtifactValidation.js";
import { generatedImageUrl, persistGeneratedImage } from "./generatedImageAsset.js";
import {
  normalizeHashtags,
  cleanMaxCoreContent,
  selectBestVariant,
} from "../lib/contentPostProcessor.js";
import { beatAudioInputs, beatAudioObservation, type BeatAudioContext } from "./beatAudioContext.js";
import { readAudioDurationSeconds, requireMediaBinary } from "./mediaBinaries.js";
import {
  CHART_TOPPER_MASTERING,
  CHART_TOPPER_TARGET_DURATION_SECONDS,
  DEFAULT_BEAT_AUDIO_SAMPLE_RATE,
  clampBeatDurationSeconds,
  maxAudioDurationSeconds,
} from "@shared/maxcoreAudioBudget";
import { getMaxcoreAudioSampleFrames } from "./maxcoreAudioCapabilities.js";
import { recordGeneration } from "./adaptiveGenerationEngine.js";
import { processUploadedBeat } from "./audioSeparatorService.js";
import {
  advertisingDispatchService,
  isSocialTokenOrConnectionError,
  notifySocialConnectionIssue,
} from "./advertisingDispatchService.js";
import path from "path";
import fsPromises from "fs/promises";
import os from "os";
import { randomBytes } from "crypto";
import {
  getMaxcoreGenerationKey,
  getMaxcoreOriginOrDefault,
  isAllowedMaxcoreMediaPath,
} from "./maxcoreConnector.js";
import {
  INITIAL_BEAT_MONEY_LOOP_INVENTORY_TARGET,
  MAX_BEAT_MONEY_LOOP_BATCH_SIZE,
  planBeatMoneyLoopInventory,
  type BeatMoneyLoopDemandMetrics,
  type BeatMoneyLoopInventoryStatus,
} from "./beatMoneyLoopInventory.js";

// ── Constants ─────────────────────────────────────────────────────────────────
const STATE_ROW_ID = "singleton";
const MIN_CADENCE_MS = 60 * 60 * 1000; // 1 h
const MAX_CADENCE_MS = 24 * 60 * 60 * 1000; // 24 h
const DEFAULT_CADENCE_MS = 4 * 60 * 60 * 1000; // 4 h
const FAILURE_BACKOFF_CADENCE_MS = 12 * 60 * 60 * 1000; // 12 h after 2+ consecutive failures
const FALLBACK_PRICE = 29.99;
const PRICE_UNDERCUT_FACTOR = 0.95;
const SETTINGS_KEY = "beat_money_loop.settings";

export interface BeatMoneyLoopLicenseMultipliers {
  basic: number;
  premium: number;
  unlimited: number;
  exclusive: number;
}

export interface BeatMoneyLoopSettings {
  reviewBeforePost: boolean;
  fallbackBasePrice: number;
  licenseMultipliers: BeatMoneyLoopLicenseMultipliers;
}

export const DEFAULT_BML_SETTINGS: BeatMoneyLoopSettings = {
  reviewBeforePost: false,
  fallbackBasePrice: FALLBACK_PRICE,
  licenseMultipliers: {
    basic: 1.0,
    premium: 2.5,
    unlimited: 5.0,
    exclusive: 15.0,
  },
};

export interface BeatLicenseTierSpec {
  licenseType: "basic" | "premium" | "unlimited" | "exclusive";
  label: string;
  price: number;
  priceCents: number;
  fileFormats: string[];
}

export function normalizeBeatMoneyLoopSettings(raw: unknown): BeatMoneyLoopSettings {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawMult =
    obj.licenseMultipliers && typeof obj.licenseMultipliers === "object"
      ? (obj.licenseMultipliers as Record<string, unknown>)
      : {};
  const clamp = (val: unknown, fallback: number, min: number, max: number) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, +n.toFixed(2))) : fallback;
  };
  return {
    reviewBeforePost:
      typeof obj.reviewBeforePost === "boolean"
        ? obj.reviewBeforePost
        : DEFAULT_BML_SETTINGS.reviewBeforePost,
    fallbackBasePrice: clamp(
      obj.fallbackBasePrice,
      DEFAULT_BML_SETTINGS.fallbackBasePrice,
      9.99,
      500,
    ),
    licenseMultipliers: {
      basic: clamp(rawMult.basic, DEFAULT_BML_SETTINGS.licenseMultipliers.basic, 0.5, 5),
      premium: clamp(rawMult.premium, DEFAULT_BML_SETTINGS.licenseMultipliers.premium, 1, 20),
      unlimited: clamp(rawMult.unlimited, DEFAULT_BML_SETTINGS.licenseMultipliers.unlimited, 1.5, 50),
      exclusive: clamp(rawMult.exclusive, DEFAULT_BML_SETTINGS.licenseMultipliers.exclusive, 2, 100),
    },
  };
}

export function buildBeatLicenseTiers(
  basePrice: number,
  multipliers: BeatMoneyLoopLicenseMultipliers = DEFAULT_BML_SETTINGS.licenseMultipliers,
): BeatLicenseTierSpec[] {
  const safeBase = Number.isFinite(basePrice) && basePrice >= 9.99 ? basePrice : FALLBACK_PRICE;
  const baseCents = Math.round(safeBase * 100);
  const priceFor = (mult: number) =>
    Math.max(9.99, Math.round(baseCents * mult) / 100);
  const basicPrice = priceFor(multipliers.basic);
  const premiumPrice = Math.max(basicPrice, priceFor(multipliers.premium));
  const unlimitedPrice = Math.max(premiumPrice, priceFor(multipliers.unlimited));
  const exclusivePrice = Math.max(unlimitedPrice, priceFor(multipliers.exclusive));
  return [
    {
      licenseType: "basic",
      label: "Basic MP3 Lease",
      price: basicPrice,
      priceCents: Math.round(basicPrice * 100),
      fileFormats: ["mp3"],
    },
    {
      licenseType: "premium",
      label: "Premium WAV + MP3",
      price: premiumPrice,
      priceCents: Math.round(premiumPrice * 100),
      fileFormats: ["mp3", "wav"],
    },
    {
      licenseType: "unlimited",
      label: "Unlimited Trackout Stems",
      price: unlimitedPrice,
      priceCents: Math.round(unlimitedPrice * 100),
      fileFormats: ["mp3", "wav", "stems"],
    },
    {
      licenseType: "exclusive",
      label: "Exclusive Rights",
      price: exclusivePrice,
      priceCents: Math.round(exclusivePrice * 100),
      fileFormats: ["mp3", "wav", "stems"],
    },
  ];
}

const DEFAULT_GENRE_LABEL = "instrumental";
const DEFAULT_MOOD_LABEL = "unspecified";

function getPublicAppOrigin(): string {
  const origin =
    process.env.PUBLIC_BASE_URL ||
    process.env.APP_URL ||
    (process.env.REPLIT_DEV_DOMAIN
      ? `https://${process.env.REPLIT_DEV_DOMAIN}`
      : "");
  if (!origin) {
    throw new Error(
      "PUBLIC_BASE_URL or APP_URL must be configured before Beat Money Loop can publish buyer-facing links",
    );
  }
  return origin.replace(/\/$/, "");
}

function getBeatLandingUrl(listingId: string): string {
  return `${getPublicAppOrigin()}/marketplace/beat/${listingId}`;
}

const PLATFORMS_FOR_CAMPAIGN = [
  "instagram",
  "facebook",
  "tiktok",
  "twitter",
  "threads",
  "linkedin",
] as const;

// ── Public types ──────────────────────────────────────────────────────────────

export interface BeatMoneyLoopCyclePreview {
  artworkUrl: string | null;
  previewUrl: string | null;
  videoUrl: string | null;
  caption: string | null;
  landingUrl: string | null;
  reviewStatus: "pending_review" | "approved" | "posted" | null;
  campaignStatus: string | null;
}

export type BeatMoneyLoopCycleWithPreview = BeatMoneyLoopCycle & {
  preview?: BeatMoneyLoopCyclePreview | null;
};

export interface BeatMoneyLoopStatus {
  enabled: boolean;
  nextRunAt: Date | null;
  lastCycleAt: Date | null;
  totalCycles: number;
  successfulCycles: number;
  failedCycles: number;
  consecutiveFailures: number;
  totalRevenueCents: number;
  currentCadenceMs: number;
  initialInventory: {
    target: number;
    playableListings: number;
    remaining: number;
    status: BeatMoneyLoopInventoryStatus;
  };
  msUntilNextRun: number | null;
  settings: BeatMoneyLoopSettings;
  recentCycles: BeatMoneyLoopCycleWithPreview[];
}

interface AdvertiseOutcome {
  campaignId: string | null;
  posted: boolean;
  creativeReady: boolean;
  pendingReview?: boolean;
  failureStage?: "creative_generation" | "social_dispatch";
  reason: string;
}

export interface RunCycleResult {
  cycleId: string;
  // Social promotion is independent from the sale: only a completed
  // marketplace order can move status from awaiting_sale to sold.
  status: "awaiting_sale" | "sold" | "failed";
  beatId?: string;
  campaignId?: string;
  advertised?: boolean;
  note?: string;
  durationMs: number;
  error?: string;
  stage?:
    | "beat_generation"
    | "pricing"
    | "upload_listing"
    | "promotion_creative"
    | "social_dispatch"
    | "cycle_finalization";
}

// ── Service ───────────────────────────────────────────────────────────────────

class BeatMoneyLoopService {
  private _runningCycle = false;
  /** Queue of overrides to run back-to-back once the current cycle finishes. */
  private _pendingQueue: Array<{ genre?: string; mood?: string; key?: string }> = [];
  /** Serializes promotion retries; never run two passes at once. */
  private _retryingPromotions = false;
  /** Resolved once at startup; null means no matching admin was found. */
  private _adminId: string | null = null;

  /** Used by the admin endpoint to avoid falsely accepting a run-now request
   * when an existing long-running MaxCore cycle already owns the single slot. */
  isCycleInFlight(): boolean {
    return this._runningCycle;
  }

  /**
   * Resolve and cache the admin user ID from the DB.
   * Looks up users WHERE role='admin' AND email=ADMIN_EMAIL.
   * Called once at startup (and lazily on first enable/runCycle).
   * Returns the resolved ID, or null if no match.
   */
  async resolveAdminId(): Promise<string | null> {
    if (this._adminId) return this._adminId;
    const adminEmail = process.env.ADMIN_EMAIL;
    if (!adminEmail) {
      logger.warn(
        "[BeatMoneyLoop] ADMIN_EMAIL env var is not set — cannot resolve admin user; loop will be disabled",
      );
      return null;
    }
    try {
      const rows = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.role, "admin"), eq(users.email, adminEmail)))
        .limit(1);
      if (rows.length === 0) {
        logger.warn(
          `[BeatMoneyLoop] No admin user found with role='admin' AND email='${adminEmail}' — loop will be disabled until the account exists`,
        );
        return null;
      }
      this._adminId = rows[0].id;
      logger.info(
        `[BeatMoneyLoop] Admin user resolved: ${this._adminId} (${adminEmail})`,
      );
      return this._adminId;
    } catch (err) {
      logger.warn(
        { err },
        "[BeatMoneyLoop] DB error while resolving admin user ID — loop will be disabled",
      );
      return null;
    }
  }

  /**
   * Require that the admin ID has been resolved; throws with a clear message
   * if not. All cycle operations call this so failures are explicit.
   */
  private async _requireAdminId(): Promise<string> {
    const id = await this.resolveAdminId();
    if (!id) {
      throw new Error(
        "Beat Money Loop admin user not found — set ADMIN_EMAIL and ensure the account exists (role='admin')",
      );
    }
    return id;
  }

  /**
   * On startup, any cycle stuck in 'generating' was interrupted mid-flight by
   * a server restart. Mark them failed so the loop can start a fresh cycle.
   *
   * IMPORTANT: only orphan cycles that started BEFORE the current process. The
   * scheduler calls this ~75 s after boot — if a manual run-now was fired in
   * that window the cycle is still genuinely in-flight, not an orphan. We guard
   * with a cutoff = process start time − 30 s buffer so a fast manual trigger
   * right after restart is also protected.
   */
  async recoverOrphanedCycles(): Promise<void> {
    let client: PoolClient | null = null;
    try {
      if (this._runningCycle) return;
      client = await pool.connect();
      // Transaction-scoped lock: PgBouncer may keep a server connection alive
      // after the client closes, so a session lock can leak across attempts.
      await client.query("BEGIN");
      const result = await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired",
        ["beat-money-loop:cycle"],
      );
      // Another replica may own an older but still active generation cycle.
      if (!result.rows[0]?.acquired) return;
      // Cutoff: cycles started before (process start − 30 s) are orphans.
      // Cycles started at or after that are live in this process.
      const processStartMs = Date.now() - process.uptime() * 1_000;
      const cutoff = new Date(processStartMs - 30_000);
      const orphans = await db
        .update(beatMoneyLoopCycles)
        .set({
          status: "failed",
          errorMessage:
            "Interrupted by server restart — cycle was in-flight when process exited",
          completedAt: new Date(),
        })
        .where(
          and(
            // All non-terminal states — a restart can interrupt a cycle at any
            // stage, not just 'generating'.
            inArray(beatMoneyLoopCycles.status, [
              "pending",
              "generating",
              "uploading",
              "advertising",
            ]),
            // Only mark cycles that started before this server session.
            sql`${beatMoneyLoopCycles.startedAt} < ${cutoff}`,
          ),
        )
        .returning({ id: beatMoneyLoopCycles.id, status: beatMoneyLoopCycles.status });
      if (orphans.length > 0) {
        logger.warn(
          `[BeatMoneyLoop] Recovered ${orphans.length} orphaned cycle(s): ${orphans.map((r) => `${r.id}(${r.status})`).join(", ")}`,
        );
      }
    } catch (err) {
      logger.warn(
        { err },
        "[BeatMoneyLoop] Could not recover orphaned cycles",
      );
    } finally {
      if (client) {
        await client.query("ROLLBACK").catch(err => {
          logger.warn({ err }, "[BeatMoneyLoop] Recovery lock release failed");
        });
        // The transaction owns the lock; rollback releases it. Destroy the
        // connection so no aborted transaction returns to the pool.
        client.release(true);
      }
    }
  }

  /** Ensure the singleton state row exists; idempotent. */
  private async _ensureStateRow(): Promise<BeatMoneyLoopState> {
    const existing = await db
      .select()
      .from(beatMoneyLoopState)
      .where(eq(beatMoneyLoopState.id, STATE_ROW_ID))
      .limit(1);
    if (existing.length > 0) return existing[0];
    const [created] = await db
      .insert(beatMoneyLoopState)
      .values({
        id: STATE_ROW_ID,
        enabled: false,
        currentCadenceMs: DEFAULT_CADENCE_MS,
      })
      .onConflictDoNothing({ target: beatMoneyLoopState.id })
      .returning();
    if (created) return created;
    const [winner] = await db.select().from(beatMoneyLoopState)
      .where(eq(beatMoneyLoopState.id, STATE_ROW_ID)).limit(1);
    if (!winner) throw new Error("Beat Money Loop state could not be initialized");
    return winner;
  }

  /**
   * Idempotently mark a cycle sold only when the order has a completed
   * marketplace settlement for a listing created by this loop. The evidence is
   * re-read here instead of trusting checkout input from the caller.
   */
  async recordMarketplaceSale(orderId: string): Promise<boolean> {
    const beatIdExpression = sql<string>`${listings.metadata}->>'beatId'`;
    const [sale] = await db
      .select({
        beatId: beatIdExpression,
        settledAt: commerceSources.createdAt,
      })
      .from(orders)
      .innerJoin(
        commerceSources,
        and(
          eq(commerceSources.id, orders.id),
          eq(commerceSources.kind, "marketplace"),
        ),
      )
      .innerJoin(listings, eq(listings.id, orders.listingId))
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.status, "completed"),
          sql`${listings.metadata}->>'source' = 'beat-money-loop'`,
          sql`${beatIdExpression} IS NOT NULL`,
        ),
      )
      .limit(1);
    if (!sale?.beatId || !sale.settledAt) return false;

    const [cycle] = await db
      .select({
        id: beatMoneyLoopCycles.id,
        startedAt: beatMoneyLoopCycles.startedAt,
        status: beatMoneyLoopCycles.status,
      })
      .from(beatMoneyLoopCycles)
      .where(eq(beatMoneyLoopCycles.beatId, sale.beatId))
      .orderBy(asc(beatMoneyLoopCycles.startedAt))
      .limit(1);
    if (!cycle) {
      // Payment can race the beatId checkpoint by a few milliseconds. The
      // periodic analyzer reconciles the durable completed order afterward.
      logger.warn(
        { orderId, beatId: sale.beatId },
        "[BeatMoneyLoop] Completed marketplace sale has no visible cycle checkpoint yet",
      );
      return false;
    }
    if (cycle.status === "sold") return true;

    const [updated] = await db
      .update(beatMoneyLoopCycles)
      .set({
        status: "sold",
        completedAt: new Date(sale.settledAt),
      })
      .where(eq(beatMoneyLoopCycles.id, cycle.id))
      .returning({ id: beatMoneyLoopCycles.id });
    if (updated) {
      logger.info(
        { orderId, beatId: sale.beatId, cycleId: cycle.id },
        "[BeatMoneyLoop] Confirmed completed marketplace sale",
      );
    }
    return Boolean(updated);
  }

  async getSettings(): Promise<BeatMoneyLoopSettings> {
    const rows = await db
      .select({ value: systemSettings.value })
      .from(systemSettings)
      .where(eq(systemSettings.key, SETTINGS_KEY))
      .limit(1);
    if (rows.length === 0) {
      return {
        ...DEFAULT_BML_SETTINGS,
        licenseMultipliers: { ...DEFAULT_BML_SETTINGS.licenseMultipliers },
      };
    }
    return normalizeBeatMoneyLoopSettings(rows[0].value);
  }

  async updateSettings(
    partial: Partial<{
      reviewBeforePost: boolean;
      fallbackBasePrice: number;
      licenseMultipliers: Partial<BeatMoneyLoopLicenseMultipliers>;
    }>,
    updatedBy?: string,
  ): Promise<BeatMoneyLoopSettings> {
    const current = await this.getSettings();
    const merged = normalizeBeatMoneyLoopSettings({
      ...current,
      ...partial,
      licenseMultipliers: {
        ...current.licenseMultipliers,
        ...(partial.licenseMultipliers ?? {}),
      },
    });
    await db
      .insert(systemSettings)
      .values({
        key: SETTINGS_KEY,
        value: merged as unknown as Record<string, unknown>,
        description: "Beat Money Loop review-before-post and Day-1 pricing tier settings",
        ...(updatedBy ? { updatedBy } : {}),
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: systemSettings.key,
        set: {
          value: merged as unknown as Record<string, unknown>,
          ...(updatedBy ? { updatedBy } : {}),
          updatedAt: new Date(),
        },
      });
    logger.info({ settings: merged }, "[BeatMoneyLoop] Updated settings");
    return merged;
  }

  /**
   * Approve a cycle whose social ad creative was held in pending_review mode
   * and dispatch it to the owner's connected social profiles on demand.
   */
  async approveAndPostCycle(cycleId: string): Promise<{
    ok: boolean;
    cycleId: string;
    campaignId: string;
    posted: boolean;
    platformsUsed: string[];
    postsCreated: number;
    message: string;
  }> {
    const adminId = await this._requireAdminId();
    const [cycle] = await db
      .select()
      .from(beatMoneyLoopCycles)
      .where(eq(beatMoneyLoopCycles.id, cycleId))
      .limit(1);
    if (!cycle) {
      throw new Error(`Cycle ${cycleId} not found`);
    }
    if (!cycle.campaignId) {
      throw new Error(`Cycle ${cycleId} has no prepared ad campaign to post`);
    }
    const [campaign] = await db
      .select()
      .from(adCampaigns)
      .where(and(eq(adCampaigns.id, cycle.campaignId), eq(adCampaigns.userId, adminId)))
      .limit(1);
    if (!campaign) {
      throw new Error(`Ad campaign ${cycle.campaignId} not found for cycle ${cycleId}`);
    }
    const existingMeta =
      (campaign.metadata as Record<string, unknown> | null) ?? {};
    if (
      existingMeta.source !== "beat-money-loop" ||
      existingMeta.cycleId !== cycleId ||
      !["pending_review", "approved"].includes(
        String(existingMeta.reviewStatus ?? ""),
      )
    ) {
      throw new Error(`Cycle ${cycleId} has no campaign pending admin review`);
    }
    if (campaign.status === "active" || campaign.status === "running") {
      return {
        ok: true,
        cycleId,
        campaignId: campaign.id,
        posted: true,
        platformsUsed: [],
        postsCreated: 0,
        message: "Campaign was already posted",
      };
    }

    await db
      .update(adCampaigns)
      .set({
        metadata: {
          ...existingMeta,
          reviewStatus: "approved",
          approvedAt: new Date().toISOString(),
        },
      })
      .where(eq(adCampaigns.id, campaign.id));

    const result = await advertisingDispatchService.activateCampaign(campaign.id, adminId);
    const postsCreated = result.results?.postsCreated ?? 0;
    const platformsUsed = result.results?.platformsUsed ?? [];
    if (result.success && postsCreated > 0) {
      await db
        .update(beatMoneyLoopCycles)
        .set({ errorMessage: null })
        .where(eq(beatMoneyLoopCycles.id, cycleId));
      await db
        .update(adCampaigns)
        .set({
          metadata: {
            ...existingMeta,
            reviewStatus: "posted",
            approvedAt: new Date().toISOString(),
          },
        })
        .where(eq(adCampaigns.id, campaign.id));
      return {
        ok: true,
        cycleId,
        campaignId: campaign.id,
        posted: true,
        platformsUsed,
        postsCreated,
        message: result.message || `Posted to ${platformsUsed.join(", ")}`,
      };
    }

    const platformErrors = result.results?.errors ?? [];
    const details = platformErrors.length
      ? platformErrors.join("; ")
      : result.error || result.message || "No social posts were created";
    if (isSocialTokenOrConnectionError(details)) {
      await notifySocialConnectionIssue({
        userId: adminId,
        platforms: result.requiredConnections ?? [...PLATFORMS_FOR_CAMPAIGN],
        reason: details,
        source: "beat_money_loop",
        campaignId: campaign.id,
      });
    }
    await db
      .update(beatMoneyLoopCycles)
      .set({ errorMessage: `Social promotion not posted: ${details}`.slice(0, 1000) })
      .where(eq(beatMoneyLoopCycles.id, cycleId));
    return {
      ok: false,
      cycleId,
      campaignId: campaign.id,
      posted: false,
      platformsUsed,
      postsCreated,
      message: details,
    };
  }

  async getStatus(): Promise<BeatMoneyLoopStatus> {
    const [state, settings, recent, playableListings] = await Promise.all([
      this._ensureStateRow(),
      this.getSettings(),
      db
        .select()
        .from(beatMoneyLoopCycles)
        .orderBy(desc(beatMoneyLoopCycles.startedAt))
        .limit(20),
      this._countPlayableInventory(),
    ]);

    const campaignIds = Array.from(
      new Set(recent.map((c) => c.campaignId).filter((id): id is string => Boolean(id))),
    );
    const previewByCampaign = new Map<string, BeatMoneyLoopCyclePreview>();
    if (campaignIds.length > 0) {
      try {
        const [campRows, creativeRows] = await Promise.all([
          db
            .select({
              id: adCampaigns.id,
              status: adCampaigns.status,
              metadata: adCampaigns.metadata,
            })
            .from(adCampaigns)
            .where(inArray(adCampaigns.id, campaignIds)),
          db
            .select({
              campaignId: adCreatives.campaignId,
              description: adCreatives.description,
              mediaUrl: adCreatives.mediaUrl,
              thumbnailUrl: adCreatives.thumbnailUrl,
              landingUrl: adCreatives.landingUrl,
              variants: adCreatives.variants,
            })
            .from(adCreatives)
            .where(inArray(adCreatives.campaignId, campaignIds)),
        ]);
        const campMap = new Map(campRows.map((row) => [row.id, row]));
        const creativeMap = new Map(creativeRows.map((row) => [row.campaignId, row]));
        for (const cid of campaignIds) {
          const camp = campMap.get(cid);
          const creative = creativeMap.get(cid);
          const meta = (camp?.metadata as Record<string, unknown> | null) ?? {};
          const variants = (creative?.variants as Record<string, unknown> | null) ?? {};
          const rawReview = meta.reviewStatus;
          const reviewStatus: BeatMoneyLoopCyclePreview["reviewStatus"] =
            camp?.status === "active" || camp?.status === "running" || rawReview === "posted"
              ? "posted"
              : rawReview === "pending_review"
                ? "pending_review"
                : rawReview === "approved"
                  ? "approved"
                  : null;
          previewByCampaign.set(cid, {
            artworkUrl:
              creative?.thumbnailUrl ??
              (typeof meta.artworkUrl === "string" ? meta.artworkUrl : null),
            previewUrl:
              (typeof variants.previewUrl === "string" ? variants.previewUrl : null) ??
              (typeof meta.previewUrl === "string" ? meta.previewUrl : null),
            videoUrl: creative?.mediaUrl ?? null,
            caption: creative?.description ?? null,
            landingUrl: creative?.landingUrl ?? null,
            reviewStatus,
            campaignStatus: camp?.status ?? null,
          });
        }
      } catch (err) {
        logger.warn({ err }, "[BeatMoneyLoop] Failed to hydrate cycle previews (non-fatal)");
      }
    }

    const recentCycles: BeatMoneyLoopCycleWithPreview[] = recent.map((c) => ({
      ...c,
      preview: c.campaignId ? previewByCampaign.get(c.campaignId) ?? null : null,
    }));

    const msUntilNextRun = state.nextRunAt
      ? Math.max(0, state.nextRunAt.getTime() - Date.now())
      : null;
    const inventoryPlan = planBeatMoneyLoopInventory({
      enabled: state.enabled,
      initialInventoryStarted: Boolean(state.initialInventoryStartedAt),
      initialInventoryCompleted: Boolean(state.initialInventoryCompletedAt),
      playableListings,
      consecutiveFailures: state.consecutiveFailures,
      demand: {
        plays: 0,
        downloads: 0,
        settledSales: 0,
        settledRevenueCents: 0,
      },
    });
    return {
      enabled: state.enabled,
      nextRunAt: state.nextRunAt,
      lastCycleAt: state.lastCycleAt,
      totalCycles: state.totalCycles,
      successfulCycles: state.successfulCycles,
      failedCycles: state.failedCycles,
      consecutiveFailures: state.consecutiveFailures,
      totalRevenueCents: state.totalRevenueCents,
      currentCadenceMs: state.currentCadenceMs,
      initialInventory: {
        target: INITIAL_BEAT_MONEY_LOOP_INVENTORY_TARGET,
        playableListings,
        remaining: inventoryPlan.remaining,
        status: inventoryPlan.inventoryStatus,
      },
      msUntilNextRun,
      settings,
      recentCycles,
    };
  }

  /** Turn the marketplace listing loop on. */
  async enable(): Promise<BeatMoneyLoopStatus> {
    const state = await this._ensureStateRow();
    // Ensure we can resolve the admin before enabling the loop.
    const adminId = await this.resolveAdminId();
    if (!adminId) {
      logger.warn(
        "[BeatMoneyLoop] Cannot enable — admin user not found. Set ADMIN_EMAIL and ensure the account exists (role='admin').",
      );
      throw new Error(
        "Cannot enable Beat Money Loop: ADMIN_EMAIL is unset or does not identify an admin user",
      );
    }
    const nextRunAt = new Date(Date.now() + MIN_CADENCE_MS); // first cycle fires within ~1 h
    await db
      .update(beatMoneyLoopState)
      .set({
        enabled: true,
        nextRunAt,
        ...(!state.initialInventoryCompletedAt && !state.initialInventoryStartedAt
          ? { initialInventoryStartedAt: new Date() }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(beatMoneyLoopState.id, STATE_ROW_ID));
    logger.info(
      "[BeatMoneyLoop] ✅ Enabled — first cycle scheduled for " +
        nextRunAt.toISOString(),
    );

    this.registerReconnectHandler();

    return this.getStatus();
  }

  /**
   * Register after every process start, not only when an operator enables the
   * loop. The enabled flag and backoff are persisted, while this callback is not.
   */
  registerReconnectHandler(): void {
    MaxCoreAIClient.onReconnect = async () => {
      try {
        const st = await this._ensureStateRow();
        if (!st.enabled) return;
        const MAX_BACKOFF_BEFORE_RESCHEDULE = MIN_CADENCE_MS * 3;
        const msUntil = st.nextRunAt
          ? st.nextRunAt.getTime() - Date.now()
          : Infinity;
        if (msUntil > MAX_BACKOFF_BEFORE_RESCHEDULE) {
          const sooner = new Date(Date.now() + MIN_CADENCE_MS);
          await db
            .update(beatMoneyLoopState)
            .set({ nextRunAt: sooner, updatedAt: new Date() })
            .where(eq(beatMoneyLoopState.id, STATE_ROW_ID));
          logger.info(
            `[BeatMoneyLoop] MaxCore reconnected — rescheduled next cycle to ${sooner.toISOString()} (was ${msUntil / 60_000 | 0} min away)`,
          );
        }
      } catch (err) {
        logger.warn(
          { err },
          "[BeatMoneyLoop] MaxCore reconnect reschedule failed",
        );
      }
    };
  }

  async disable(): Promise<BeatMoneyLoopStatus> {
    this._pendingQueue.length = 0;
    await this._ensureStateRow();
    await db
      .update(beatMoneyLoopState)
      .set({ enabled: false, nextRunAt: null, updatedAt: new Date() })
      .where(eq(beatMoneyLoopState.id, STATE_ROW_ID));
    logger.info("[BeatMoneyLoop] ⏸  Disabled");
    return this.getStatus();
  }

  /**
   * Scheduler heartbeat — called every 30 min by autonomousJobScheduler.
   * Runs a cycle iff (enabled && now ≥ nextRunAt && no cycle currently in-flight).
   */
  async tick(): Promise<{ ran: boolean; reason: string; cycleId?: string }> {
    let state = await this._ensureStateRow();
    if (!state.enabled) return { ran: false, reason: "disabled" };
    if (this._runningCycle)
      return { ran: false, reason: "cycle-already-in-flight" };
    if (state.nextRunAt && state.nextRunAt.getTime() > Date.now()) {
      // No new beat is due, so this heartbeat can recover a campaign whose
      // listing was published but whose social post failed. The campaign row
      // and its attempt counter are the durable job; a process restart loses
      // nothing.
      await this.retryUnpostedPromotions().catch((err) =>
        logger.warn({ err }, "[BeatMoneyLoop] promotion retry pass failed"),
      );
      return {
        ran: false,
        reason: `not-yet-due (next=${state.nextRunAt.toISOString()})`,
      };
    }
    let playableListings = await this._countPlayableInventory();
    if (playableListings >= INITIAL_BEAT_MONEY_LOOP_INVENTORY_TARGET) {
      await this._markInitialInventoryComplete(playableListings);
      state = await this._ensureStateRow();
    } else if (!state.initialInventoryStartedAt) {
      // Existing enabled installations predate the lifecycle marker. Persist
      // their start before any generation so a restart resumes from listings.
      await db
        .update(beatMoneyLoopState)
        .set({ initialInventoryStartedAt: new Date(), updatedAt: new Date() })
        .where(eq(beatMoneyLoopState.id, STATE_ROW_ID));
      state = { ...state, initialInventoryStartedAt: new Date() };
    }

    let demand: BeatMoneyLoopDemandMetrics = {
      plays: 0,
      downloads: 0,
      settledSales: 0,
      settledRevenueCents: 0,
    };
    if (state.initialInventoryCompletedAt || playableListings >= INITIAL_BEAT_MONEY_LOOP_INVENTORY_TARGET) {
      // Reconcile first: production decisions must use current storefront and
      // completed-settlement data, never an old cache of cycle metrics.
      await this.analyseRecentCycles();
      demand = await this._recentDemandMetrics();
    }

    const plan = planBeatMoneyLoopInventory({
      enabled: state.enabled,
      initialInventoryStarted: Boolean(state.initialInventoryStartedAt),
      initialInventoryCompleted:
        Boolean(state.initialInventoryCompletedAt) ||
        playableListings >= INITIAL_BEAT_MONEY_LOOP_INVENTORY_TARGET,
      playableListings,
      consecutiveFailures: state.consecutiveFailures,
      demand,
    });
    if (plan.batchSize === 0) {
      return {
        ran: false,
        reason:
          plan.inventoryStatus === "complete"
            ? state.consecutiveFailures >= 2
              ? "production-paused-after-repeated-failures"
              : "no-storefront-demand"
            : plan.inventoryStatus === "paused"
              ? "production-paused-low-demand-or-reliability"
              : "initial-inventory-not-started",
      };
    }

    let firstResult: RunCycleResult | null = null;
    let completedInBatch = 0;
    for (let index = 0; index < Math.min(plan.batchSize, MAX_BEAT_MONEY_LOOP_BATCH_SIZE); index++) {
      if (plan.inventoryStatus === "in_progress") {
        playableListings = await this._countPlayableInventory();
        if (playableListings >= INITIAL_BEAT_MONEY_LOOP_INVENTORY_TARGET) break;
      }

      let result: RunCycleResult;
      try {
        result = await this.runCycle("schedule");
      } catch (err) {
        if (
          err instanceof Error &&
          err.message ===
            "A Beat Money Loop cycle is already in-flight on another worker"
        ) {
          if (!firstResult) {
            return { ran: false, reason: "cycle-already-in-flight" };
          }
          break;
        }
        throw err;
      }
      firstResult ??= result;
      if (result.status === "failed" || !result.beatId || result.error) {
        // Keep the successful prefix, but never continue generating after a
        // failed cycle. The next scheduler pass recomputes progress from live
        // published listings, so a restart cannot repeat completed work.
        break;
      }
      completedInBatch++;
    }

    playableListings = await this._countPlayableInventory();
    if (playableListings >= INITIAL_BEAT_MONEY_LOOP_INVENTORY_TARGET) {
      await this._markInitialInventoryComplete(playableListings);
    }
    if (!firstResult) {
      return { ran: false, reason: "initial-inventory-complete-no-work" };
    }
    return {
      ran: true,
      reason: `cycle-${firstResult.status}-batch-${completedInBatch}`,
      cycleId: firstResult.cycleId,
    };
  }

  private async _countPlayableInventory(): Promise<number> {
    const rows = await db
      .select({ beatId: beats.id })
      .from(listings)
      .innerJoin(beats, sql`${listings.metadata}->>'beatId' = ${beats.id}`)
      .where(
        and(
          eq(listings.isPublished, true),
          eq(beats.isPublished, true),
          sql`${listings.metadata}->>'source' = 'beat-money-loop'`,
          sql`${listings.audioUrl} IS NOT NULL AND ${listings.audioUrl} <> ''`,
          sql`${beats.audioUrl} IS NOT NULL AND ${beats.audioUrl} <> ''`,
        ),
      );
    return new Set(rows.map((row) => row.beatId)).size;
  }

  private async _markInitialInventoryComplete(
    playableListings: number,
  ): Promise<void> {
    if (playableListings < INITIAL_BEAT_MONEY_LOOP_INVENTORY_TARGET) return;
    await db
      .update(beatMoneyLoopState)
      .set({
        initialInventoryCompletedAt: sql<Date>`COALESCE(${beatMoneyLoopState.initialInventoryCompletedAt}, now())`,
        updatedAt: new Date(),
      })
      .where(eq(beatMoneyLoopState.id, STATE_ROW_ID));
  }

  private async _recentDemandMetrics(): Promise<BeatMoneyLoopDemandMetrics> {
    const rows = await db
      .select({
        status: beatMoneyLoopCycles.status,
        plays: beatMoneyLoopCycles.plays,
        downloads: beatMoneyLoopCycles.downloads,
        revenueCents: beatMoneyLoopCycles.revenueCents,
      })
      .from(beatMoneyLoopCycles)
      .where(
        and(
          inArray(beatMoneyLoopCycles.status, [
            "completed",
            "listed",
            "awaiting_sale",
            "sold",
          ]),
          gte(
            beatMoneyLoopCycles.startedAt,
            new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
          ),
        ),
      )
      .orderBy(desc(beatMoneyLoopCycles.startedAt))
      .limit(500);
    return rows.reduce<BeatMoneyLoopDemandMetrics>(
      (total, row) => ({
        plays: total.plays + Math.max(0, row.plays ?? 0),
        downloads: total.downloads + Math.max(0, row.downloads ?? 0),
        settledSales: total.settledSales + (row.status === "sold" ? 1 : 0),
        settledRevenueCents:
          total.settledRevenueCents + Math.max(0, row.revenueCents ?? 0),
      }),
      { plays: 0, downloads: 0, settledSales: 0, settledRevenueCents: 0 },
    );
  }

  /** Run a single cycle end-to-end. Records every outcome to beatMoneyLoopCycles. */
  async runCycle(
    triggeredBy: "schedule" | "manual",
    overrides?: { genre?: string; mood?: string; key?: string },
    options?: { onClaimed?: (cycleId: string) => void },
  ): Promise<RunCycleResult> {
    if (this._runningCycle) {
      throw new Error("A Beat Money Loop cycle is already in-flight");
    }
    this._runningCycle = true;
    const startedAt = Date.now();
    let scratchDir: string | null = null;
    let cycleId = "";
    let listedBeatId: string | null = null;
    let promotionOutcome: AdvertiseOutcome | null = null;
    let failureStage:
      | "beat_generation"
      | "pricing"
      | "upload_listing"
      | "promotion_creative"
      | "social_dispatch"
      | "cycle_finalization" = "beat_generation";
    let lockClient: PoolClient | null = null;
    let databaseLockAcquired = false;
    let databaseLockHealthy = true;
    let lockHeartbeat: ReturnType<typeof setInterval> | null = null;
    let heartbeatInFlight: Promise<unknown> | null = null;

    const assertCycleLock = () => {
      if (!databaseLockAcquired || !databaseLockHealthy) {
        throw new Error(
          "Beat Money Loop lost its database cycle lock; refusing further side effects",
        );
      }
    };

    try {
      // Transaction-scoped advisory lock shared by every app replica. The
      // transaction stays open for the cycle, so PgBouncer cannot hold or leak
      // a session lock on a pooled server connection after the client closes.
      const client = await pool.connect();
      lockClient = client;
      await client.query("BEGIN");
      const lockResult = await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired",
        ["beat-money-loop:cycle"],
      );
      if (!lockResult.rows[0]?.acquired) {
        throw new Error(
          "A Beat Money Loop cycle is already in-flight on another worker",
        );
      }
      databaseLockAcquired = true;
      lockHeartbeat = setInterval(() => {
        if (!lockClient || !databaseLockAcquired || heartbeatInFlight) return;
        const client = lockClient;
        heartbeatInFlight = client
          .query("SELECT 1")
          .catch((err: unknown) => {
            databaseLockHealthy = false;
            logger.error(
              { err },
              "[BeatMoneyLoop] Database cycle-lock heartbeat failed",
            );
          })
          .finally(() => {
            heartbeatInFlight = null;
          });
      }, 15_000);

      // Create the cycle row inside the guarded try so even an insert failure
      // releases both the process-local and cluster-wide locks.
      const [cycleRow] = await db
        .insert(beatMoneyLoopCycles)
        .values({
          triggeredBy,
          status: "pending",
        })
        .returning();
      cycleId = cycleRow.id;
      // The cluster lock and the pending row now exist. Callers may report
      // "started" only after this point, never before.
      options?.onClaimed?.(cycleId);
      logger.info(
        `[BeatMoneyLoop] ▶ Cycle ${cycleId} started (trigger=${triggeredBy})${overrides ? ` overrides=${JSON.stringify(overrides)}` : ""}`,
      );

      // 1. SCAN
      // No awareness-to-production planner: Core audio chooses unspecified fields.
      // Concrete genre/mood/tempo are resolved AFTER generation (step 2b), once
      // MaxCore's observations have landed on `scan` — pricing, record creation
      // and campaigns must reflect what was actually produced, not pre-generation
      // fallbacks.
      const scan = beatAudioInputs(overrides);
      await db
        .update(beatMoneyLoopCycles)
        .set({ status: "generating", scanContext: scan })
        .where(eq(beatMoneyLoopCycles.id, cycleId));
      logger.info(
        `[BeatMoneyLoop] ${cycleId} forwarding explicit audio preferences to MaxCore`,
      );

      // 2a. MaxCore pre-warm — if MaxCore is sleeping, wait up to 90 s for it
      //     to wake before attempting audio generation.  A cold /generate/audio
      //     call against a sleeping MaxCore returns the Replit "not live yet" 404
      //     and fails the whole cycle.  A single lightweight GET is enough to
      //     trigger the wake; subsequent calls will find it ready.
      const mcBase = getMaxcoreOriginOrDefault();
      const mcKey = getMaxcoreGenerationKey();
      const PREWARM_BUDGET_MS = 90_000;
      const prewarmStart = Date.now();
      let maxcoreReady = false;
      while (Date.now() - prewarmStart < PREWARM_BUDGET_MS) {
        try {
          const hRes = await fetch(`${mcBase}/api/health`, {
            headers: { Authorization: `Bearer ${mcKey}` },
            signal: AbortSignal.timeout(8_000),
          });
          // Accept 200 or any non-sleeping response (non-HTML content-type)
          const ct = hRes.headers.get("content-type") ?? "";
          if (hRes.ok && ct.includes("json")) { maxcoreReady = true; break; }
          if (hRes.status !== 200 && hRes.status !== 404) { maxcoreReady = true; break; }
        } catch (_) { /* timeout or network error — keep waiting */ }
        await new Promise((r) => setTimeout(r, 6_000));
      }
      if (!maxcoreReady) {
        logger.warn(
          `[BeatMoneyLoop] MaxCore pre-warm timed out after ${PREWARM_BUDGET_MS / 1000}s — attempting audio anyway`,
        );
      }

      // 2b. GENERATE
      const generated = await this._generateBeat(scan);
      failureStage = "pricing";
      Object.assign(scan, generated.observation);
      // Resolve concrete values now that MaxCore's observations are in: any
      // field the caller left unspecified was decided at generation time, so
      // downstream stages (pricing, record creation, campaigns) use the
      // observed values — not the pre-generation fallbacks.
      const concreteScan = {
        ...scan,
        genre: scan.genre ?? DEFAULT_GENRE_LABEL,
        mood: scan.mood ?? DEFAULT_MOOD_LABEL,
        tempo: scan.tempo ?? 120,
      };
      const {
        audioAbsPath,
        previewAbsPath,
        title,
        audioGenBackend,
        musicalKey,
      } = generated;
      scratchDir = generated.scratchDir;
      await db
        .update(beatMoneyLoopCycles)
        .set({
          status: "uploading",
          audioGenBackend,
          beatTitle: title,
          scanContext: scan,
        })
        .where(eq(beatMoneyLoopCycles.id, cycleId));

      // 3. PRICE
      const price = await this._competitivePrice(concreteScan.genre);

      // 4. UPLOAD (persist beat record + upload bytes to hybrid storage)
      failureStage = "upload_listing";
      assertCycleLock();
      const { beatId, listingId, previewUrl, artworkUrl, artworkAbsPath } =
        await this._createBeatRecord({
          scan: concreteScan,
          price,
          audioAbsPath,
          previewAbsPath,
          title,
          musicalKey,
          cycleId,
          assertBeforePublish: assertCycleLock,
        });
      listedBeatId = beatId;
      failureStage = "promotion_creative";
      // The cycle link is written in the same transaction as the listing. A
      // crash can no longer leave a purchasable beat that no cycle references.
      logger.info(
        `[BeatMoneyLoop] ${cycleId} beat ${beatId} listed at $${price.toFixed(2)}`,
      );

      // Anti-repetition memory: log what was ACTUALLY produced now that the
      // beat is durably persisted (never before _createBeatRecord succeeds —
      // a discarded/failed attempt must never pollute future repeat checks).
      // Attribute set MUST exactly match _distillScan's isRecentlyUsed() call
      // (genre+mood only) — the signature hash is keyed on the full
      // attribute set, so any mismatch (e.g. adding musicalKey here) would
      // make the two hashes never equal and silently defeat the check.
      try {
        await recordGeneration({
          userId: null,
          domain: "beat_generation",
          attributes: { genre: scan.genre, mood: scan.mood },
        });
      } catch (e) {
        logger.warn(
          `[BeatMoneyLoop] recordGeneration failed (non-fatal): ${(e as Error).message}`,
        );
      }

      // 5. PROMOTE the listed beat through organic social accounts. Promotion
      // is part of the loop, but never counts as a completed sale.
      await db
        .update(beatMoneyLoopCycles)
        .set({
          status: sql<string>`CASE WHEN ${beatMoneyLoopCycles.status} = 'sold' THEN 'sold' ELSE 'advertising' END`,
        })
        .where(eq(beatMoneyLoopCycles.id, cycleId));

      let ad: AdvertiseOutcome = {
        campaignId: null,
        posted: false,
        creativeReady: false,
        failureStage: "creative_generation",
        reason: "Social promotion was not attempted",
      };
      try {
        assertCycleLock();
        ad = await this._launchCampaign({
          cycleId,
          beatId,
          listingId,
          scan: concreteScan,
          price,
          title,
          previewAbsPath,
          previewUrl,
          artworkUrl,
          artworkAbsPath,
        });
      } catch (err) {
        ad = {
          campaignId: null,
          posted: false,
          creativeReady: false,
          failureStage: "creative_generation",
          reason: (err as Error).message || "Social promotion failed",
        };
        logger.warn({ err }, `[BeatMoneyLoop] ${cycleId} promotion step failed`);
      }
      promotionOutcome = ad;
      failureStage =
        ad.failureStage === "creative_generation"
          ? "promotion_creative"
          : ad.failureStage === "social_dispatch"
            ? "social_dispatch"
            : "cycle_finalization";

      // 6. Record sale state and promotion outcome independently. A post can
      // advertise the listing; only the marketplace order hook can mark sold.
      const durationMs = Date.now() - startedAt;
      const nextCadence = this._computeNextCadenceMs(
        scan,
        /* failed */ !ad.creativeReady,
        /* state */ null,
      );
      const nextRunAt = new Date(Date.now() + nextCadence);
      const [recordedCycle] = await db
        .update(beatMoneyLoopCycles)
        .set({
          status: sql<string>`CASE WHEN ${beatMoneyLoopCycles.status} = 'sold' THEN 'sold' ELSE 'awaiting_sale' END`,
          campaignId: ad.campaignId,
          errorMessage: ad.failureStage === "creative_generation"
            ? `Promotion creative generation failed: ${ad.reason}`.slice(0, 1000)
            : ad.posted
              ? null
              : ad.pendingReview
                ? "Promotion creative is ready; pending admin review before social dispatch"
                : `Social promotion not posted: ${ad.reason}`.slice(0, 1000),
          durationMs,
          completedAt: sql<Date | null>`CASE WHEN ${beatMoneyLoopCycles.status} = 'sold' THEN ${beatMoneyLoopCycles.completedAt} ELSE NULL END`,
        })
        .where(eq(beatMoneyLoopCycles.id, cycleId))
        .returning({ status: beatMoneyLoopCycles.status });
      if (!recordedCycle) {
        throw new Error(
          `Beat Money Loop cycle ${cycleId} disappeared before finalization`,
        );
      }
      const finalStatus = recordedCycle.status as "awaiting_sale" | "sold";
      // The marketplace listing is live regardless of whether it has sold yet,
      // so it remains available for sale even if promotion creative failed.
      // A cycle is counted successful only after the creative was persisted;
      // a dispatch failure still counts as creation success because its draft
      // campaign remains available to the bounded retry worker.
      await this._updateStateAfterCycle({
        success: ad.creativeReady,
        nextRunAt,
        cadence: ad.creativeReady
          ? nextCadence
          : this._computeNextCadenceMs(null, /* failed */ true, null),
      });
      logger.info(
        `[BeatMoneyLoop] Cycle ${cycleId} ${finalStatus}; promotion creative ${ad.creativeReady ? "ready" : "failed"}; social promotion ${ad.posted ? "posted" : `not posted: ${ad.reason}`} in ${durationMs}ms`,
      );

      // Backfill revenue metrics on this cycle immediately so the dashboard
      // reflects the new beat without waiting for the next scheduler heartbeat.
      this.analyseRecentCycles().catch((e: Error) =>
        logger.warn(`[BeatMoneyLoop] analyseRecentCycles after cycle failed: ${e.message}`),
      );

      return {
        cycleId,
        status: finalStatus,
        beatId,
        campaignId: ad.campaignId ?? undefined,
        advertised: ad.posted,
        note: ad.posted
          ? undefined
          : ad.failureStage === "creative_generation"
            ? `Promotion creative generation failed: ${ad.reason}`
            : ad.reason,
        durationMs,
        ...(ad.failureStage
          ? {
              stage:
                ad.failureStage === "creative_generation"
                  ? "promotion_creative" as const
                  : "social_dispatch" as const,
            }
          : {}),
        ...(!ad.creativeReady ? { error: `Promotion creative generation failed: ${ad.reason}` } : {}),
      };
    } catch (err) {
      const rawMessage = (err as Error).message ?? String(err);
      const stageLabel =
        failureStage === "beat_generation"
          ? "Beat generation failed"
          : failureStage === "pricing"
            ? "Beat pricing failed"
          : failureStage === "upload_listing"
            ? "Upload/listing failed"
            : failureStage === "promotion_creative"
              ? "Promotion creative generation failed"
              : failureStage === "social_dispatch"
                ? "Social dispatch failed"
                : "Cycle finalization failed";
      const msg = `${stageLabel}: ${rawMessage}`;
      // No durable cycle exists to update when lock acquisition or the initial
      // row insert failed. Propagate that infrastructure error after finally
      // releases the locks instead of inventing a cycle result.
      if (!cycleId) throw err;
      const durationMs = Date.now() - startedAt;
      logger.warn(
        { err },
        `[BeatMoneyLoop] ❌ Cycle ${cycleId} failed after ${durationMs}ms: ${msg}`,
      );
      // Surface to Sentry so operators are alerted to unexpected cycle failures.
      import("../instrument.js")
        .then(({ captureSentryException }) => {
          captureSentryException(err instanceof Error ? err : new Error(msg), {
            cycleId,
            durationMs,
          });
        })
        .catch(() => { /* instrument not yet loaded — non-fatal */ });
      const nextCadence = this._computeNextCadenceMs(
        null,
        /* failed */ true,
        null,
      );
      const nextRunAt = new Date(Date.now() + nextCadence);
      const [failureCycle] = await db
        .update(beatMoneyLoopCycles)
        .set({
          status: sql<string>`CASE WHEN ${beatMoneyLoopCycles.status} = 'sold' THEN 'sold' ELSE ${listedBeatId ? "awaiting_sale" : "failed"} END`,
          ...(listedBeatId ? { beatId: listedBeatId } : {}),
          ...(promotionOutcome
            ? { campaignId: promotionOutcome.campaignId }
            : {}),
          errorMessage: listedBeatId
            ? promotionOutcome?.failureStage === "creative_generation"
              ? `Promotion creative generation failed: ${promotionOutcome.reason}`.slice(0, 1000)
              : promotionOutcome?.posted
                ? msg.slice(0, 1000)
                : promotionOutcome
                  ? `Social promotion not posted: ${promotionOutcome.reason || msg}`.slice(0, 1000)
                  : msg.slice(0, 1000)
            : msg.slice(0, 1000),
          durationMs,
          completedAt: sql<Date | null>`CASE WHEN ${beatMoneyLoopCycles.status} = 'sold' THEN ${beatMoneyLoopCycles.completedAt} ELSE ${listedBeatId ? null : new Date()} END`,
        })
        .where(eq(beatMoneyLoopCycles.id, cycleId))
        .returning({ status: beatMoneyLoopCycles.status });
      const failureStatus =
        failureCycle?.status === "sold"
          ? "sold"
          : listedBeatId
            ? "awaiting_sale"
            : "failed";
      await this._updateStateAfterCycle({
        success: listedBeatId !== null && promotionOutcome?.creativeReady === true,
        nextRunAt,
        cadence: nextCadence,
      });
      return {
        cycleId,
        status: failureStatus,
        ...(listedBeatId ? { beatId: listedBeatId } : {}),
        ...(promotionOutcome?.campaignId
          ? { campaignId: promotionOutcome.campaignId }
          : {}),
        ...(promotionOutcome
          ? {
              advertised: promotionOutcome.posted,
              ...(!promotionOutcome.posted
                ? { note: promotionOutcome.reason }
                : {}),
            }
          : {}),
        durationMs,
        error: msg,
        stage: failureStage,
      };
    } finally {
      if (scratchDir) {
        try {
          await fsPromises.rm(scratchDir, { recursive: true, force: true });
        } catch (cleanupErr) {
          logger.warn(
            { err: cleanupErr, scratchDir },
            "[BeatMoneyLoop] Failed to remove local generation scratch directory",
          );
        }
      }
      if (lockHeartbeat) clearInterval(lockHeartbeat);
      if (heartbeatInFlight) await heartbeatInFlight;
      if (lockClient) {
        try {
          // Rollback ends the transaction that owns the advisory lock. It is
          // safe here because only the lock and its heartbeat use this client.
          await lockClient.query("ROLLBACK");
        } catch (unlockErr) {
          logger.warn(
            { err: unlockErr },
            "[BeatMoneyLoop] Database cycle-lock release failed; connection release will relinquish it",
          );
        }
        // Destroy the lock connection so an aborted transaction is never
        // returned to the shared pool.
        lockClient.release(true);
      }
      this._runningCycle = false;
      // Auto-chain: if someone enqueued more overrides while this cycle ran,
      // kick off the next one immediately rather than waiting for a scheduler tick.
      this._drainQueue();
    }
  }

  /**
   * Enqueue genre/mood/key overrides to run back-to-back once the current
   * cycle (if any) finishes.  Safe to call while a cycle is in flight.
   */
  queueOverrides(list: Array<{ genre?: string; mood?: string; key?: string }>): void {
    this._pendingQueue.push(...list);
    logger.info(`[BeatMoneyLoop] Queued ${list.length} override(s); queue depth = ${this._pendingQueue.length}`);
    // If nothing is running right now, start draining immediately.
    if (!this._runningCycle) this._drainQueue();
  }

  /** Internal: start the next queued override cycle (non-blocking). */
  private _drainQueue(): void {
    if (this._pendingQueue.length === 0) return;
    if (this._runningCycle) return; // will be called again in finally
    const next = this._pendingQueue.shift()!;
    logger.info(`[BeatMoneyLoop] Auto-chain → starting queued cycle (${this._pendingQueue.length} remaining after this)`);
    // Queued cycles are scheduler-driven batch work, not operator actions;
    // recording them as "manual" made cadence and audit reports misleading.
    this.runCycle("schedule", next).catch((e: Error) =>
      logger.warn(`[BeatMoneyLoop] Auto-chain cycle failed: ${e.message}`),
    );
  }

  /**
   * Retry social promotion for recent listings whose campaign never posted.
   *
   * `_launchCampaign` retries twice in-process. A longer outage (expired token,
   * provider 5xx, process restart) used to leave the beat permanently
   * unpromoted. The draft campaign plus `metadata.promotionAttempts` is the
   * durable queue: every scheduler heartbeat retries a bounded number of them
   * until a post exists, the attempt cap is reached, or an operator fixes the
   * connection. Partial posts are never retried because the campaign is then
   * `active`.
   */
  async retryUnpostedPromotions(
    limit = 2,
  ): Promise<{ retried: number; posted: number }> {
    if (this._retryingPromotions || this._runningCycle) {
      return { retried: 0, posted: 0 };
    }
    this._retryingPromotions = true;
    try {
      const adminId = await this._requireAdminId();
      const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const rows = await db
        .select({
          cycleId: beatMoneyLoopCycles.id,
          campaignId: beatMoneyLoopCycles.campaignId,
          campaignMetadata: adCampaigns.metadata,
        })
        .from(beatMoneyLoopCycles)
        .innerJoin(
          adCampaigns,
          eq(adCampaigns.id, beatMoneyLoopCycles.campaignId),
        )
        .where(
          and(
            gte(beatMoneyLoopCycles.startedAt, cutoff),
            inArray(beatMoneyLoopCycles.status, ["awaiting_sale", "failed"]),
            eq(adCampaigns.status, "draft"),
            eq(adCampaigns.userId, adminId),
          ),
        )
        .orderBy(desc(beatMoneyLoopCycles.startedAt))
        .limit(Math.max(1, Math.min(10, limit)));

      let retried = 0;
      let posted = 0;
      for (const row of rows) {
        if (!row.campaignId || this._runningCycle) break;
        const metadata = (row.campaignMetadata ?? {}) as Record<string, unknown>;
        const attempts = Number(metadata.promotionAttempts ?? 0);
        if (!Number.isFinite(attempts) || attempts >= 3) continue;
        retried++;
        const result = await advertisingDispatchService.activateCampaign(
          row.campaignId,
          adminId,
        );
        const created = result.results?.postsCreated ?? 0;
        await db
          .update(adCampaigns)
          .set({
            metadata: {
              ...metadata,
              promotionAttempts: attempts + 1,
              lastPromotionAttemptAt: new Date().toISOString(),
              lastPromotionResult:
                result.success && created > 0
                  ? "posted"
                  : String(result.error ?? result.message ?? "no_posts").slice(
                      0,
                      500,
                    ),
            },
          })
          .where(eq(adCampaigns.id, row.campaignId));
        if (result.success && created > 0) {
          posted++;
          // The cycle's error slot described the missing promotion; clear it
          // now that a real post exists.
          await db
            .update(beatMoneyLoopCycles)
            .set({ errorMessage: null })
            .where(eq(beatMoneyLoopCycles.id, row.cycleId));
          logger.info(
            `[BeatMoneyLoop] recovered promotion for cycle ${row.cycleId} (campaign ${row.campaignId})`,
          );
        }
      }
      if (retried > 0) {
        logger.info(
          `[BeatMoneyLoop] promotion retry pass: ${retried} attempted, ${posted} posted`,
        );
      }
      return { retried, posted };
    } catch (err) {
      logger.warn({ err }, "[BeatMoneyLoop] promotion retry pass failed");
      return { retried: 0, posted: 0 };
    } finally {
      this._retryingPromotions = false;
    }
  }

  // ── Internal helpers ───────────────────────────────────────────────────────

  /**
   * Call MaxCore /generate/audio directly.
   * Returns decoded WAV bytes + optional musical metadata from MaxCore.
   */
  private async _maxcoreAudio(
    scan: BeatAudioContext,
  ): Promise<{
    wavBytes: Buffer;
    observation: Partial<BeatAudioContext>;
    mcKey?: string;
    mcBpm?: number;
    mcMusicalKey?: string;
    backend: string;
    /** Creative concept name MaxCore sometimes returns (e.g. "midnight void") */
    concept?: string;
    /** Alternate field name MaxCore uses for the concept */
    styleHook?: string;
    /** Raw audio quality metrics from MaxCore (spectral/bass as strings per MaxCore schema) */
    audioAnalysis?: {
      loudness_db?: number;
      energy?: number;
      spectral_brightness?: string;
      bass_weight?: string;
    };
  }> {
    const ownerId = await this._requireAdminId();
    const base = getMaxcoreOriginOrDefault();
    const key = getMaxcoreGenerationKey();
    const authHeaders: Record<string, string> = key
      ? { Authorization: `Bearer ${key}`, "X-MaxCore-User-Id": ownerId }
      : { "X-MaxCore-User-Id": ownerId };
    // Keep the chart-topper target (three minutes at release quality). Read
    // MaxCore's live render budget so a server-side limit change cannot make
    // this request stale again.
    const maxSampleFrames = await getMaxcoreAudioSampleFrames({ base, key });
    const maxDurationSec = maxAudioDurationSeconds(
      DEFAULT_BEAT_AUDIO_SAMPLE_RATE,
      maxSampleFrames,
    );
    const requestedDurationSec =
      Number(process.env.BEAT_DURATION_SECONDS) ||
      CHART_TOPPER_TARGET_DURATION_SECONDS;
    const durationSec = clampBeatDurationSeconds(
      requestedDurationSec,
      DEFAULT_BEAT_AUDIO_SAMPLE_RATE,
      maxSampleFrames,
    );
    if (requestedDurationSec > maxDurationSec) {
      logger.warn(
        `[BeatMoneyLoop] chart-topper target ${requestedDurationSec}s exceeds the MaxCore ${maxDurationSec}s render budget; rendering ${durationSec}s at ${DEFAULT_BEAT_AUDIO_SAMPLE_RATE} Hz`,
      );
    }
    let body: Record<string, unknown> = {
      ...(scan.genre !== undefined ? { genre: scan.genre } : {}),
      ...(scan.tempo !== undefined ? { bpm: scan.tempo } : {}),
      ...(scan.mood !== undefined ? { mood: scan.mood } : {}),
      duration: durationSec,
      instrument: "ensemble",
      format: "wav",
      prompt: [
        "Chart-ready instrumental at chart-topping production quality.",
        scan.genre ? `${scan.genre} direction.` : "",
        scan.productionStyles.length
          ? `Production: ${scan.productionStyles.slice(0, 3).join(", ")}.`
          : "",
        "Streaming-optimized, radio-ready mix. No vocals.",
      ].filter(Boolean).join(" "),
      dedicated_controls: {
        duration_sec: durationSec, instrument: "ensemble", arrangement: "structured", sample_rate: DEFAULT_BEAT_AUDIO_SAMPLE_RATE,
        mastering: CHART_TOPPER_MASTERING,
        ...(scan.genre !== undefined ? { genre: scan.genre } : {}),
        ...(scan.mood !== undefined ? { mood: scan.mood } : {}),
        ...(scan.tempo !== undefined ? { bpm: scan.tempo } : {}),
        ...(scan.requestedKey !== undefined ? { key: scan.requestedKey } : {}),
      },
      // These public observations remain context, not promises that a
      // procedural synthesizer imitates a reference or creative style.
      context: { productionStyles: scan.productionStyles, hooks: scan.hooks,
        synthesis_scope: "parametric_instrumental", semantic_style_applied: false },
    };
    // Send the requested key so MaxCore generates in that tonality, giving
    // each cycle a different key rather than always defaulting to C Minor.
    if (scan.requestedKey) body.key = scan.requestedKey;

    type MaxCoreAudioResponse = {
      wav_b64?: string;
      audio_b64?: string;
      url?: string;
      audio_url?: string;
      job_id?: string;
      status?: string;
      mc_key?: string;
      mc_bpm?: number;
      bpm?: number;
      key?: string;
      audio_analysis?: {
        loudness_db?: number;
        energy?: number;
        spectral_brightness?: string;
        bass_weight?: string;
      };
      concept?: string;
      style_hook?: string;
      backend?: string;
      source?: string;
      capability?: { renderer?: string; trained?: boolean; kind?: string };
      generation_plan?: Record<string, unknown>;
      receipt?: { effective_controls?: Record<string, unknown> };
    };

    let awarenessPayload: Record<string, unknown> = {};
    const data = await runAccountOwnedGeneration<MaxCoreAudioResponse>(
      ownerId,
      "/api/generate/audio",
      body,
      async (intake) => {
        const conditioned = await prepareGenerationAwareness(
          "/api/generate/audio",
          body,
        );
        Object.assign(conditioned, {
          user_id: ownerId,
          userId: ownerId,
          owner_id: ownerId,
        });
        awarenessPayload =
          conditioned.awareness && typeof conditioned.awareness === "object"
            ? conditioned.awareness as Record<string, unknown>
            : {};
        logger.info(
          `[BeatMoneyLoop] _maxcoreAudio → POST ${base}/api/generate/audio (duration=${durationSec}s)`,
        );
        let response: Response | null = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            response = await fetch(`${base}/api/generate/audio`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                ...authHeaders,
                "X-MaxBooster-Generation-Metadata": JSON.stringify(intake.metadata),
              },
              body: JSON.stringify(conditioned),
              signal: AbortSignal.timeout(900_000),
            });
            break;
          } catch (fetchErr) {
            const isTimeout =
              (fetchErr as Error).name === "AbortError" ||
              (fetchErr as Error).name === "TimeoutError";
            if (isTimeout || attempt === 3) throw fetchErr;
            logger.warn(
              `[BeatMoneyLoop] _maxcoreAudio POST attempt ${attempt} failed; retrying in 15 s`,
            );
            await new Promise((resolve) => setTimeout(resolve, 15_000));
          }
        }
        if (!response) {
          throw new Error("MaxCore /generate/audio did not return an HTTP response");
        }
        logger.info(`[BeatMoneyLoop] _maxcoreAudio POST → HTTP ${response.status}`);
        if (!response.ok) {
          throw Object.assign(
            new Error(`MaxCore /generate/audio HTTP ${response.status}`),
            { status: response.status },
          );
        }
        return await response.json() as MaxCoreAudioResponse;
      },
    );

    const backend = data.capability?.renderer ?? data.source ?? data.backend ?? "maxcore";
    const validateWav = async (bytes: Buffer): Promise<Buffer> => {
      // A successful HTTP response is not sufficient evidence that MaxCore
      // produced playable audio: upstream error pages and truncated payloads
      // have previously been persisted as ".wav" files. Require the minimum
      // RIFF/WAVE container signature before a listing can ever be created.
      if (bytes.length < 1_024 || bytes.length > 256 * 1024 * 1024) {
        throw new Error(`MaxCore audio payload size is invalid (${bytes.length} bytes)`);
      }
      if (
        bytes.subarray(0, 4).toString("ascii") !== "RIFF" ||
        bytes.subarray(8, 12).toString("ascii") !== "WAVE"
      ) {
        throw new Error("MaxCore audio payload is not a RIFF/WAVE file");
      }
      const artifact = await validateGeneratedArtifact(bytes, "audio");
      if (!artifact.duration || artifact.duration < durationSec * 0.95) {
        throw new Error(`MaxCore returned a shortened beat (${artifact.duration}s; requested ${durationSec}s)`);
      }
      return bytes;
    };
    const finish = async (d: typeof data): Promise<{
      wavBytes: Buffer;
      observation: Partial<BeatAudioContext>;
      mcKey?: string;
      mcBpm?: number;
      mcMusicalKey?: string;
      audioAnalysis?: typeof data["audio_analysis"];
      concept?: string;
      styleHook?: string;
      backend: string;
    }> => {
      // Real BPM: prefer top-level `bpm` (audio engine output) over `mc_bpm`
      // which is the requested BPM echoed back. Key is only in the new field.
      const rendered = d.receipt?.effective_controls;
      const renderedBpm = typeof rendered?.bpm === "number" ? rendered.bpm : undefined;
      const renderedKey = typeof rendered?.key === "string" ? rendered.key : undefined;
      const mcBpm = d.bpm ?? renderedBpm;
      const extras = {
        observation: beatAudioObservation({ ...d,
          ...(renderedBpm !== undefined ? { bpm: renderedBpm } : {}),
          ...(renderedKey !== undefined ? { key: renderedKey } : {}),
          ...(typeof rendered?.genre === "string" && rendered.genre ? { genre: rendered.genre } : {}),
          ...(typeof rendered?.mood === "string" && rendered.mood ? { mood: rendered.mood } : {}),
        } as Record<string, unknown>, {
          ...awarenessPayload,
          ...(data as unknown as Record<string, unknown>).snapshot_id !== undefined
            ? { snapshot_id: (data as unknown as Record<string, unknown>).snapshot_id } : {},
          ...(d.generation_plan ? { generation_plan: d.generation_plan } : {}),
          renderer_provenance: { renderer: d.capability?.renderer ?? backend,
            trained: d.capability?.trained ?? null, effective_controls: rendered ?? null,
            semantic_style_applied: false, quality: "not_evaluated" },
        }),
        mcKey: d.mc_key,
        mcBpm,
        mcMusicalKey: d.key ?? renderedKey,
        audioAnalysis: d.audio_analysis,
        concept: d.concept,
        styleHook: d.style_hook,
        backend: d.capability?.renderer ?? d.source ?? d.backend ?? backend,
      };
      const b64 = d.wav_b64 ?? d.audio_b64;
      if (b64) {
        return { wavBytes: await validateWav(Buffer.from(b64, "base64")), ...extras };
      }
      const rawUrl = d.url ?? d.audio_url;
      if (rawUrl) {
        if (rawUrl.startsWith("/api/storage/file/")) {
          const storageKey = decodeURIComponent(rawUrl.slice("/api/storage/file/".length));
          if (!storageKey.startsWith(`users/${ownerId}/`) || /[\\\0%?#]/.test(storageKey) || storageKey.split("/").includes("..")) {
            throw new Error("MaxCore returned audio owned by a different user");
          }
          return { wavBytes: await validateWav(await storageService.downloadFile(storageKey)), ...extras };
        }
        const abs = /^https?:\/\//i.test(rawUrl) ? rawUrl : `${base}${rawUrl}`;
        // SSRF / credential-leak guard: only download from the MaxCore origin.
        // Never forward the Bearer token to a host we don't control.
        const assetUrl = new URL(abs);
        if (assetUrl.origin !== new URL(base).origin || !isAllowedMaxcoreMediaPath(assetUrl.pathname) ||
            assetUrl.username || assetUrl.password || assetUrl.search || assetUrl.hash) {
          throw new Error(
            `MaxCore returned audio URL on unexpected origin: ${new URL(abs).origin}`,
          );
        }
        const dl = await fetch(abs, {
          headers: authHeaders, redirect: "manual",
          // Full-length files are ~10× larger than the old 30 s clips.
          signal: AbortSignal.timeout(120_000),
        });
        if (!dl.ok) throw new Error(`MaxCore audio download HTTP ${dl.status}`);
        if (Number(dl.headers.get("content-length")) > 256 * 1024 * 1024 || !dl.body) {
          throw new Error("MaxCore audio download exceeds its limit or is empty");
        }
        const chunks: Buffer[] = []; let size = 0;
        const reader = dl.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > 256 * 1024 * 1024) throw new Error("MaxCore audio exceeds the 256 MB limit");
            chunks.push(Buffer.from(value));
          }
        } finally { await reader.cancel(); }
        const bytes = await validateWav(Buffer.concat(chunks));
        return { wavBytes: bytes, ...extras };
      }
      throw new Error("MaxCore returned no audio payload (no wav_b64/url)");
    };

    // Synchronous response — audio inline or via URL
    if (data.wav_b64 || data.audio_b64 || data.url || data.audio_url) {
      return finish(data);
    }

    // Async job contract — MaxCore now returns { job_id, status: "processing" }.
    // Poll /api/audio-job/:id until done. Budget scales with requested length:
    // rendering a full 3-min beat takes far longer than the old 30 s clip.
    if (data.job_id) {
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(data.job_id)) throw new Error("Invalid MaxCore audio job identifier");
      // Poll budget: at least 30 min — 30 s audio was historically completing in
      // ~18-20 min. The old 20-min cap caused us to bail 12 s before completion.
      // Use 40× duration with a 30 min floor so there's always plenty of headroom.
      const pollBudgetMs = Math.max(1_800_000, durationSec * 40_000);
      const deadline = Date.now() + pollBudgetMs;
      logger.info(
        `[BeatMoneyLoop] polling job ${data.job_id} (budget=${Math.round(pollBudgetMs / 1000)}s)`,
      );
      let lastLogAt = Date.now();
      try {
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 4_000));
          // Periodic heartbeat so the log shows progress even during long renders.
          if (Date.now() - lastLogAt >= 60_000) {
            const elapsedSec = Math.round((Date.now() - (deadline - pollBudgetMs)) / 1000);
            const remainSec = Math.round((deadline - Date.now()) / 1000);
            logger.info(
              `[BeatMoneyLoop] job ${data.job_id} still rendering… elapsed=${elapsedSec}s remain=${remainSec}s`,
            );
            lastLogAt = Date.now();
          }
          let jr: Response;
          try {
            jr = await fetch(`${base}/api/audio-job/${encodeURIComponent(data.job_id)}`, {
              headers: authHeaders,
              // MaxCore may hold the poll connection too — allow 60 s per poll.
              signal: AbortSignal.timeout(60_000),
            });
          } catch (pollFetchErr) {
            // Transient network error or per-request timeout — keep polling
            // within the overall budget rather than aborting the whole job.
            const name = (pollFetchErr as Error).name ?? "";
            if (name === "AbortError" || name === "TimeoutError") continue;
            throw pollFetchErr; // unexpected non-timeout error — propagate
          }
          // Terminal auth failures — will never recover within this budget.
          if (jr.status === 401 || jr.status === 403) {
            throw new Error(`MaxCore audio job poll HTTP ${jr.status}`);
          }
          // 404 on a poll = MaxCore cleaned up the job record after completion
          // or the server restarted and lost in-memory job state. Treat as
          // "job expired" — throw with a distinguishable message so the caller
          // can log it rather than continuing to spin for 30 min on a dead job.
          if (jr.status === 404) {
            throw new Error(`MaxCore audio job ${data.job_id} expired (404) — job record no longer exists on server`);
          }
          if (!jr.ok) {
            logger.warn(`[BeatMoneyLoop] job poll HTTP ${jr.status} — continuing`);
            continue; // transient 5xx — keep polling within budget
          }
          const job = (await jr.json()) as typeof data & { error?: string };
          await captureGenerationPoll(
            ownerId,
            `/api/audio-job/${data.job_id}`,
            job,
          );
          const st = (job.status ?? "").toLowerCase();
          logger.info(`[BeatMoneyLoop] job ${data.job_id} status=${st}`);
          if (["error", "failed", "cancelled", "canceled", "timeout", "timed_out", "expired"].includes(st)) {
            throw new Error(
              `MaxCore audio job failed: ${(job.error ?? "unknown").slice(0, 200)}`,
            );
          }
          if (
            st === "done" ||
            st === "completed" ||
            job.wav_b64 ||
            job.audio_b64 ||
            job.url ||
            job.audio_url
          ) {
            logger.info(`[BeatMoneyLoop] job ${data.job_id} ✅ complete`);
            MaxCoreAIClient.releaseGenerationJob(ownerId, data.job_id);
            return finish({ ...data, ...job });
          }
        }
        throw new Error(
          `MaxCore audio job did not complete within ${Math.round(pollBudgetMs / 1000)} s`,
        );
      } catch (error) {
        MaxCoreAIClient.releaseGenerationJob(ownerId, data.job_id);
        throw error;
      }
    }

    throw new Error("MaxCore returned no wav_b64");
  }

  /**
   * Generate a beat WAV — internal MaxCore subsystem ONLY (no other source).
   * Uses the native audio contract with live awareness. An unavailable renderer
   * fails the cycle before publication; no duplicate legacy-mode retry is used.
   *
   * The industry scan (genre / mood / tempo / production styles / viral hooks)
   * is forwarded to MaxCore so generation is biased toward what's trending.
   */
  private async _generateBeat(scan: BeatAudioContext): Promise<{
    audioAbsPath: string;
    previewAbsPath: string;
    scratchDir: string;
    title: string;
    audioGenBackend: string;
    musicalKey?: string;
    observation: Partial<BeatAudioContext>;
  }> {
    // MaxCore bytes are persisted to PDIM later in the pipeline.  A private
    // system temp directory is only an ffmpeg staging area; it is never served
    // and runCycle removes it in a finally block on both success and failure.
    const outputDir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), "beat-money-loop-"),
    );

    const titleAdj =
      scan.mood ? scan.mood.charAt(0).toUpperCase() + scan.mood.slice(1) : "";
    const titleGenre =
      scan.genre ? scan.genre.charAt(0).toUpperCase() + scan.genre.slice(1) : "";
    const stamp = new Date().toISOString().slice(5, 10).replace("-", "/");

    try {
        const mc = await this._maxcoreAudio(scan);
        const filename = `beat_${Date.now()}_${randomBytes(8).toString("hex")}.wav`;
        const audioAbsPath = path.join(outputDir, filename);
        await fsPromises.writeFile(audioAbsPath, mc.wavBytes);

        // Trim a 30 s preview from the full-length WAV using ffmpeg so buyers
        // can audition the beat before purchasing. A failed or empty preview
        // must stop publication; using the source WAV here would expose it.
        let previewAbsPath = audioAbsPath;
        const { execFile } = await import("child_process");
        const { promisify } = await import("util");
        const runFf = promisify(execFile);
        // A system ffprobe is preferred; when it is absent the shared resolver
        // reads the same duration from the WAV container metadata instead of
        // failing the whole revenue cycle on a missing host binary.
        const sourceDurationSeconds = await readAudioDurationSeconds(audioAbsPath);
        if (sourceDurationSeconds === null || sourceDurationSeconds < 2) {
          throw new Error(
            `generated audio duration is invalid (${sourceDurationSeconds ?? "missing"})`,
          );
        }
        const ffmpegBin = requireMediaBinary("ffmpeg");
        const levels = await runFf(ffmpegBin, ["-v", "info", "-i", audioAbsPath,
          "-af", "volumedetect", "-f", "null", "-"], { timeout: 90_000, maxBuffer: 1024 * 1024 });
        const meanDb = Number(levels.stderr.match(/mean_volume:\s*(-?[\d.]+) dB/)?.[1]);
        const peakDb = Number(levels.stderr.match(/max_volume:\s*(-?[\d.]+) dB/)?.[1]);
        if (!Number.isFinite(meanDb) || !Number.isFinite(peakDb) || (meanDb < -55 && peakDb < -35)) {
          throw new Error("Generated beat is silent or too quiet to publish");
        }
        // Keep the audition clip at or below 30 seconds and strictly shorter
        // than short source beats; a 30-second trim of a 16-second source would
        // otherwise copy the entire paid asset.
        const previewDurationSeconds = Math.min(30, sourceDurationSeconds / 2);
        const previewFilename = `preview_30s_${Date.now()}_${randomBytes(6).toString("hex")}.wav`;
        const previewAbs = path.join(outputDir, previewFilename);
        await runFf(ffmpegBin, [
          "-y", "-i", audioAbsPath,
          "-t", previewDurationSeconds.toFixed(3),
          "-c", "copy",
          previewAbs,
        ], { timeout: 30_000 });
        const [sourceStat, previewStat] = await Promise.all([
          fsPromises.stat(audioAbsPath),
          fsPromises.stat(previewAbs),
        ]);
        if (previewStat.size < 1_024 || previewStat.size >= sourceStat.size) {
          throw new Error(
            `trimmed preview is invalid (preview=${previewStat.size} bytes, source=${sourceStat.size} bytes)`,
          );
        }
        previewAbsPath = previewAbs;
        logger.info(`[BeatMoneyLoop] 30 s preview trimmed → ${previewFilename}`);

        // Listing metadata follows the rendered observations.
        const realBpm = mc.observation.tempo;
        const musicalKey = mc.observation.musicalKey;
        const keyStr = musicalKey ? ` (${musicalKey})` : "";
        const bpmStr = realBpm !== undefined ? ` ${realBpm} BPM` : "";

        // Use MaxCore's concept name when available — more evocative and
        // searchable than the generic "Dark Trap Type Beat" format.
        // Sanitise: take first line only (MaxCore sometimes returns multi-paragraph
        // text with embedded BPM/key metadata), strip quotes, strip any embedded
        // BPM/key/tempo that would duplicate the title suffix, cap at 50 chars.
        const conceptRaw = mc.concept ?? mc.styleHook ?? "";
        const conceptClean = conceptRaw
          .trim()
          // First line only — MaxCore sometimes returns multi-line paragraphs
          .split(/\r?\n/)[0]
          .trim()
          // Strip surrounding quote characters (ASCII + Unicode)
          .replace(/^["'«»\u201C\u201D\u2018\u2019]|["'«»\u201C\u201D\u2018\u2019]$/g, "")
          // Strip embedded "fast tempo", "slow tempo", BPM, key that would duplicate the suffix
          .replace(/\s*[,(]\s*(?:fast|slow|medium)\s+tempo[^)]*\)?/gi, "")
          .replace(/\s*[,(]\s*[\d.]+\s*BPM[^)]*\)?/gi, "")
          .replace(/\s*[,(]\s*[A-G][b#]?\s+(?:major|minor)[^)]*\)?/gi, "")
          .trim()
          // Cap at 50 chars — but cut at a word boundary so the title never
          // ends mid-word (e.g. "…away from the industr").
          .replace(/^([\s\S]{0,50})(?:\s[\s\S]*)?$/, (_m, head: string) =>
            head.length === 50 && /\S/.test(head.charAt(49))
              ? head.replace(/\s+\S*$/, "")
              : head,
          )
          .trim();
        // Build the genre phrase from the values that actually exist. Mood
        // and genre are both optional, and the old template always inserted
        // both fields, so an unspecified beat was listed as
        // "  Type Beat …" with a leading double space.
        const genreWords = [titleAdj, titleGenre]
          .map((value) => value.trim())
          .filter(Boolean)
          .join(" ");
        const baseTitle = `${genreWords ? `${genreWords} ` : ""}Type Beat${keyStr}${bpmStr}`;
        const title = (
          conceptClean
            ? `${conceptClean.charAt(0).toUpperCase() + conceptClean.slice(1)} — ${baseTitle}`
            : `${baseTitle} — ${stamp}`
        )
          .replace(/\s{2,}/g, " ")
          .trim();

        // Log audio quality metrics so near-silent or low-energy beats are
        // visible in the log and can be audited / gated later.
        if (mc.audioAnalysis) {
          const qa = mc.audioAnalysis;
          logger.info(
            `[BeatMoneyLoop] Audio quality — loudness=${qa.loudness_db ?? "?"}dB ` +
            `energy=${qa.energy ?? "?"} spectral=${qa.spectral_brightness ?? "?"} ` +
            `bass=${qa.bass_weight ?? "?"}`,
          );
          // Soft quality gate: reject near-silent files rather than listing
          // unplayable audio. Threshold is generous (-40 dB) to avoid false
          // positives — MaxCore sometimes renders very clean, quiet intros.
          if (
            typeof qa.loudness_db === "number" &&
            qa.loudness_db < -40 &&
            typeof qa.energy === "number" &&
            qa.energy < 0.05
          ) {
            throw new Error(
              `MaxCore audio quality too low (loudness=${qa.loudness_db}dB, energy=${qa.energy}) — rejecting beat`,
            );
          }
        }

        logger.info(
          `[BeatMoneyLoop] Beat generated via MaxCore (backend=${mc.backend}, key=${musicalKey}) → "${title}"`,
        );
        return {
          observation: mc.observation,
          audioAbsPath,
          previewAbsPath,
          scratchDir: outputDir,
          title,
          audioGenBackend: mc.backend,
          musicalKey,
        };
    } catch (err) {
      await fsPromises.rm(outputDir, { recursive: true, force: true }).catch(
        cleanupErr => logger.warn({ err: cleanupErr, outputDir },
          "[BeatMoneyLoop] Failed to remove unsuccessful generation scratch directory"),
      );
      throw new Error(`MaxCore audio generation failed — ${(err as Error).message}`, { cause: err });
    }
  }

  /**
   * Economy-based competitive pricing for a genre:
   *  1. Anchor on external marketplace supply (median asking price of the 50
   *     most-recent non-loop published beats in the same genre).
   *  2. Blend with actual settled clearing prices (60% sold median / 40% asking
   *     median) whenever at least 3 completed marketplace orders exist for the
   *     genre in the last 60 days so pricing reflects what buyers actually paid.
   *  3. Adjust for genre demand-to-supply sell-through and Beat Money Loop's
   *     own 60-day play/download conversion elasticity, bounded to [0.80, 1.20]
   *     with a $9.99 floor. Falls back to $29.99 if no comparable listings exist.
   */
  private async _competitivePrice(genre: string): Promise<number> {
    const settings = await this.getSettings();
    const fallbackPrice = settings.fallbackBasePrice;
    const loopListing = sql`NOT EXISTS (
      SELECT 1 FROM listings loop_listing
      WHERE loop_listing.metadata->>'beatId' = ${beats.id}
        AND loop_listing.metadata->>'source' = 'beat-money-loop'
    )`;
    const rows = await db
      .select({ price: beats.price })
      .from(beats)
      .where(and(eq(beats.isPublished, true), eq(beats.genre, genre), loopListing))
      .orderBy(desc(beats.createdAt))
      .limit(50);
    if (rows.length === 0) return fallbackPrice;
    const sorted = rows
      .map((r) => r.price)
      .filter((p) => p > 0)
      .sort((a, b) => a - b);
    if (sorted.length === 0) return fallbackPrice;
    const askingMedian = sorted[Math.floor(sorted.length / 2)];

    // Blend with actual settled clearing prices from completed marketplace orders.
    let anchorPrice = askingMedian;
    let soldMedian: number | null = null;
    let completedSalesCount = 0;
    try {
      const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
      const settledRows = await db
        .select({ amount: orders.amount })
        .from(orders)
        .innerJoin(listings, eq(orders.listingId, listings.id))
        .where(
          and(
            eq(orders.status, "completed"),
            eq(listings.category, genre),
            gte(orders.createdAt, sixtyDaysAgo),
            sql`COALESCE(${listings.metadata}->>'source', '') <> 'beat-money-loop'`,
          ),
        )
        .orderBy(desc(orders.createdAt))
        .limit(50);
      const settledPrices = settledRows
        .map((r) => Number(r.amount))
        .filter((p) => Number.isFinite(p) && p > 0)
        .sort((a, b) => a - b);
      completedSalesCount = settledPrices.length;
      if (completedSalesCount >= 3) {
        soldMedian = settledPrices[Math.floor(settledPrices.length / 2)];
        anchorPrice = 0.6 * soldMedian + 0.4 * askingMedian;
      }
    } catch {
      /* keep askingMedian anchor if settled-order lookup is unavailable */
    }

    // ── Self-optimization: adapt the price factor to real economy signals ─
    let factor = PRICE_UNDERCUT_FACTOR;
    const sellThrough = sorted.length > 0 ? completedSalesCount / sorted.length : 0;
    if (completedSalesCount >= 3 && sellThrough >= 0.25) {
      factor += 0.05;
    } else if (completedSalesCount === 0 && sorted.length >= 10) {
      factor -= 0.05;
    }

    try {
      const perf = await this._genrePerformance();
      const stats = perf.get(this._genreKey(genre));
      if (stats) {
        if (stats.downloads > 0) {
          factor += 0.05 * Math.min(4, stats.downloads);
        } else if (stats.cycles >= 3 || stats.plays >= 20) {
          // Unsold inventory or high audition plays with zero conversions signals price resistance.
          factor = Math.min(factor, 0.85);
        }
      }
    } catch {
      /* keep supply/demand factor */
    }

    factor = Math.min(1.2, Math.max(0.8, +factor.toFixed(2)));
    const competitive = Math.max(9.99, +(anchorPrice * factor).toFixed(2));
    if (factor !== PRICE_UNDERCUT_FACTOR || soldMedian !== null) {
      logger.info(
        `[BeatMoneyLoop] economy pricing: genre=${genre} askingMedian=$${askingMedian.toFixed(2)} soldMedian=${soldMedian !== null ? `$${soldMedian.toFixed(2)}` : "n/a"} sales60d=${completedSalesCount}/${sorted.length} factor=${factor.toFixed(2)} → $${competitive.toFixed(2)}`,
      );
    }
    return competitive;
  }

  /** Normalize genre spellings so history aggregates correctly (lo_fi/lofi, r&b/rnb). */
  private _genreKey(genre: string): string {
    return genre.toLowerCase().replace(/[-_\s]/g, "").replace("&", "n");
  }

  /**
   * Self-optimization data source: per-genre outcomes from recent cycles.
   * Uses ONLY real backfilled metrics (plays/downloads/revenueCents written
   * by analyseRecentCycles) — no fabricated scores.
   */
  private async _genrePerformance(): Promise<
    Map<
      string,
      { cycles: number; plays: number; downloads: number; revenueCents: number }
    >
  > {
    const rows = await db
      .select({
        scanContext: beatMoneyLoopCycles.scanContext,
        plays: beatMoneyLoopCycles.plays,
        downloads: beatMoneyLoopCycles.downloads,
        revenueCents: beatMoneyLoopCycles.revenueCents,
      })
      .from(beatMoneyLoopCycles)
      .where(
        and(
          inArray(beatMoneyLoopCycles.status, [
            "completed",
            "listed",
            "awaiting_sale",
            "sold",
          ]),
          gte(
            beatMoneyLoopCycles.startedAt,
            new Date(Date.now() - 60 * 24 * 60 * 60 * 1000),
          ),
        ),
      )
      .limit(500);

    const map = new Map<
      string,
      { cycles: number; plays: number; downloads: number; revenueCents: number }
    >();
    for (const row of rows) {
      const g = (row.scanContext as { genre?: string } | null)?.genre;
      if (!g) continue;
      const key = this._genreKey(g);
      const agg = map.get(key) ?? {
        cycles: 0,
        plays: 0,
        downloads: 0,
        revenueCents: 0,
      };
      agg.cycles += 1;
      agg.plays += row.plays ?? 0;
      agg.downloads += row.downloads ?? 0;
      agg.revenueCents += row.revenueCents ?? 0;
      map.set(key, agg);
    }
    return map;
  }


  /** Upload WAV bytes to hybrid storage + insert beats row. Returns beat id. */
  private async _createBeatRecord(args: {
    scan: { genre: string; mood: string; tempo: number; hooks: string[] };
    price: number;
    audioAbsPath: string;
    previewAbsPath?: string;
    title: string;
    musicalKey?: string;
    cycleId?: string;
    assertBeforePublish?: () => void;
  }): Promise<{
    beatId: string;
    listingId: string;
    previewUrl: string;
    artworkUrl: string | null;
    artworkAbsPath: string | null;
  }> {
    const adminId = await this._requireAdminId();
    const keyDisplay = args.musicalKey || null;

    // Read the WAV bytes from the private scratch directory and persist them
    // before creating any buyer-facing rows.
    const buf = await fsPromises.readFile(args.audioAbsPath);
    const filename = path.basename(args.audioAbsPath);
    // storageService.uploadFile(buffer, category, filename, contentType): Promise<string>
    const storageKey = await storageService.uploadFile(
      buf,
      "beats",
      filename,
      "audio/wav",
    );
    try {
      if (!(await storageService.downloadFile(storageKey)).equals(buf)) throw new Error("Beat audio read-back mismatch");
    } catch (err) {
      await storageService.deleteFile(storageKey).catch(() => {});
      throw err;
    }
    const audioUrl = `/api/marketplace/audio/${storageKey}`;

    // Upload the 30 s preview clip. Never expose a full-length source file as
    // an audition asset; a preview failure must fail the listing cycle.
    let previewUrl = "";
    let previewKey: string | null = null;
    if (args.previewAbsPath && args.previewAbsPath !== args.audioAbsPath) {
      try {
        const previewBuf = await fsPromises.readFile(args.previewAbsPath);
        const previewFilename = path.basename(args.previewAbsPath);
        previewKey = await storageService.uploadFile(
          previewBuf,
          "beats",
          previewFilename,
          "audio/wav",
        );
        if (!(await storageService.downloadFile(previewKey)).equals(previewBuf)) throw new Error("Beat preview read-back mismatch");
        previewUrl = `/api/marketplace/audio/${previewKey}`;
      } catch (previewUploadErr) {
        if (previewKey) await storageService.deleteFile(previewKey).catch(() => {});
        await storageService.deleteFile(storageKey).catch((cleanupErr) =>
          logger.warn(
            { err: cleanupErr },
            "[BeatMoneyLoop] Could not remove full audio after preview upload failed",
          ),
        );
        throw new Error(
          `Beat preview upload failed; listing was not created: ${(previewUploadErr as Error).message}`,
        );
      }
    } else {
      await storageService.deleteFile(storageKey).catch((cleanupErr) =>
        logger.warn(
          { err: cleanupErr },
          "[BeatMoneyLoop] Could not remove full audio after preview was missing",
        ),
      );
      throw new Error(
        "Beat preview is missing; refusing to publish a full-length file as the audition clip",
      );
    }

    // Optional artwork uses the same fresh awareness and listing owner as audio.
    let artworkUrl: string | null = null;
    let artworkAbsPath: string | null = null;
    let createdArtworkKey: string | null = null;
    try {
      const base = getMaxcoreOriginOrDefault();
      const aiKey = getMaxcoreGenerationKey();
      const requestBody: Record<string, unknown> = {
        prompt: args.title,
        platform: "instagram",
        dedicated_controls: { headline: args.title, mode: "poster", width: 640, height: 640,
          color_scheme: "high_contrast", img_format: "png" },
        context: { artwork_scope: "typographic_poster", subject_synthesis: false },
      };
      const imageData = await runAccountOwnedGeneration(
        adminId,
        "/api/generate/image",
        requestBody,
        async (intake) => {
          const conditioned = await prepareGenerationAwareness(
            "/api/generate/image",
            requestBody,
          );
          Object.assign(conditioned, {
            user_id: adminId,
            userId: adminId,
            owner_id: adminId,
          });
          const artRes = await fetch(`${base}/api/generate/image`, {
            method: "POST",
            redirect: "manual",
            headers: {
              "Content-Type": "application/json",
              "X-MaxCore-User-Id": adminId,
              "X-MaxBooster-Generation-Metadata": JSON.stringify(intake.metadata),
              ...(aiKey ? { Authorization: `Bearer ${aiKey}` } : {}),
            },
            body: JSON.stringify(conditioned),
            signal: AbortSignal.timeout(30_000),
          });
          if (!artRes.ok) {
            throw new Error(`MaxCore artwork HTTP ${artRes.status}`);
          }
          const output = await artRes.json();
          if (!generatedImageUrl(output)) {
            throw new Error("MaxCore returned no artwork artifact");
          }
          return output as Record<string, unknown>;
        },
      );
      const rawUrl = generatedImageUrl(imageData);
      if (!rawUrl) throw new Error("MaxCore returned no artwork artifact");
      const saved = await persistGeneratedImage(rawUrl, adminId);
      const savedKey = decodeURIComponent(saved.url.slice("/api/storage/file/".length));
      const image = await storageService.downloadFile(savedKey);
      // Publish only this validated cover through the image-only storefront
      // route; the generated owner asset and paid audio retain their grants.
      createdArtworkKey = await storageService.uploadFile(image, "storefronts/beat-artwork",
        `cover-${randomBytes(8).toString("hex")}.${saved.format}`,
        saved.format === "jpg" ? "image/jpeg" : `image/${saved.format}`);
      if (!(await storageService.downloadFile(createdArtworkKey)).equals(image)) throw new Error("Beat artwork read-back mismatch");
      artworkUrl = `/api/storage/public/${encodeURIComponent(createdArtworkKey)}`;
      const localCoverPath = path.join(
        path.dirname(args.previewAbsPath || args.audioAbsPath),
        `cover-${randomBytes(4).toString("hex")}.${saved.format}`,
      );
      await fsPromises.writeFile(localCoverPath, image);
      artworkAbsPath = localCoverPath;
    } catch (artErr) {
      if (createdArtworkKey) await storageService.deleteFile(createdArtworkKey).catch(() => {});
      createdArtworkKey = null;
      artworkAbsPath = null;
      logger.warn({ err: artErr }, "[BeatMoneyLoop] Artwork generation skipped (non-fatal)");
    }

    const tags = Array.from(
      new Set([
        args.scan.genre,
        args.scan.mood,
        "type beat",
        "beatsforsale",
        "producer",
        ...args.scan.hooks.filter((h): h is string => typeof h === "string").map((h) => h.toLowerCase().split(" ").slice(0, 2).join("")).slice(0, 3),
      ]),
    ).filter(Boolean);

    // Persist the real rendered length with the listing. The public listing
    // mapper reads `metadata.duration`; without it every card reported 0:00.
    const audioDurationSeconds = await readAudioDurationSeconds(args.audioAbsPath);

    // A beat is sellable only when all three records exist: the source beat,
    // the buyer-facing listing, and its royalty ownership. Keep those database
    // writes atomic; a failed split/listing must fail the cycle rather than
    // leave an invisible beat or a chargeable listing with no booked owner.
    try {
      args.assertBeforePublish?.();
      const settings = await this.getSettings();
      const licenseTiers = buildBeatLicenseTiers(args.price, settings.licenseMultipliers);
      const created = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(beats)
          .values({
            userId: adminId,
            title: args.title,
            description: this._buildBeatDescription(args.scan, args.price),
            price: args.price,
            genre: args.scan.genre,
            bpm: args.scan.tempo,
            key: keyDisplay,
            audioUrl,
            artworkUrl,
            licenseType: "basic",
            tags,
            isPublished: true,
          })
          .returning({ id: beats.id });

        await tx.insert(royaltySplits).values({
          releaseId: created.id,
          userId: adminId,
          collaboratorName: "Platform Admin",
          // _requireAdminId() above only resolves an admin matching this required
          // environment value, so the non-null assertion is a real invariant.
          collaboratorEmail: process.env.ADMIN_EMAIL!,
          role: "producer",
          percentage: 100,
          status: "active",
          metadata: {
            source: "beat-money-loop",
            beatId: created.id,
            genre: args.scan.genre,
            mood: args.scan.mood,
            listingDate: new Date().toISOString(),
          } as Record<string, unknown>,
        });

        const [listing] = await tx
          .insert(listings)
          .values({
            userId: adminId,
            title: args.title,
            description: this._buildBeatDescription(args.scan, args.price),
            priceCents: Math.round(args.price * 100),
            category: args.scan.genre,
            audioUrl,
            artworkUrl,
            previewUrl,
            isPublished: true,
            metadata: {
              source: "beat-money-loop",
              genre: args.scan.genre,
              mood: args.scan.mood,
              bpm: args.scan.tempo,
              genreSource: args.scan.genre === DEFAULT_GENRE_LABEL ? "unspecified" : "requested_or_render_controls",
              moodSource: args.scan.mood === DEFAULT_MOOD_LABEL ? "unspecified" : "requested_or_render_controls",
              key: keyDisplay,
              tempo: args.scan.tempo,
              duration:
                audioDurationSeconds !== null &&
                Number.isFinite(audioDurationSeconds)
                  ? Math.round(audioDurationSeconds)
                  : 0,
              licenseType: "basic",
              licenseTiers,
              tags,
              // `beatId` is the payment flow's royalty lookup key; retain
              // sourceBeatId for existing marketplace queries/backfills.
              beatId: created.id,
              sourceBeatId: created.id,
              ...(args.cycleId ? { cycleId: args.cycleId } : {}),
            },
          })
          .returning({ id: listings.id });

        await tx.insert(listingLicenseTiers).values(
          licenseTiers.map((tier, sortOrder) => ({
            listingId: listing.id,
            licenseType: tier.licenseType,
            label: tier.label,
            priceCents: tier.priceCents,
            fileFormats: tier.fileFormats,
            sortOrder,
          })),
        );

        if (args.cycleId) {
          await tx
            .update(beatMoneyLoopCycles)
            .set({
              status: sql<string>`CASE WHEN ${beatMoneyLoopCycles.status} = 'sold' THEN 'sold' ELSE 'awaiting_sale' END`,
              beatId: created.id,
              price: args.price,
            })
            .where(eq(beatMoneyLoopCycles.id, args.cycleId));
        }
        return { beatId: created.id, listingId: listing.id };
      });
      const { beatId, listingId } = created;
      distributedCache.invalidatePattern("marketplace:beats:*").catch(() => {});
      logger.info(
        `[BeatMoneyLoop] Marketplace listing ${listingId} and 100% royalty split created for beat ${beatId}`,
      );
      setImmediate(() => {
        void processUploadedBeat(listingId, adminId, storageKey, "exclusive")
          .then((result) => {
            logger.info(
              `[BeatMoneyLoop] Deliverables processed for listing ${listingId}: mp3=${Boolean(result.mp3Url)} stems=${result.stemsAvailable}`,
            );
          })
          .catch((err) => {
            logger.warn(
              { err, listingId },
              "[BeatMoneyLoop] Async license deliverable processing failed",
            );
          });
      });

      return { beatId, listingId, previewUrl, artworkUrl, artworkAbsPath };
    } catch (createErr) {
      await Promise.allSettled([
        storageService.deleteFile(storageKey),
        ...(previewKey ? [storageService.deleteFile(previewKey)] : []),
        ...(createdArtworkKey
          ? [storageService.deleteFile(createdArtworkKey)]
          : []),
      ]);
      throw createErr;
    }
  }

  /**
   * Render the marketplace storefront preview clip (and cover artwork when
   * available) as postable 30 s video for connected social platforms. Never
   * expose the full-length master audio in social ads.
   */
  private async _renderAdVideo(
    previewAbsPath: string,
    ownerId: string,
    artworkAbsPath?: string | null,
  ): Promise<{ absPath: string; storageUrl: string }> {
    const { execFile } = await import("child_process");
    const { promisify } = await import("util");
    const run = promisify(execFile);
    const outDir = path.dirname(previewAbsPath);
    const filename = `beat_ad_${Date.now()}_${randomBytes(6).toString("hex")}.mp4`;
    const absPath = path.join(outDir, filename);

    let hasArtwork = false;
    if (artworkAbsPath) {
      try {
        const artStat = await fsPromises.stat(artworkAbsPath);
        hasArtwork = artStat.isFile() && artStat.size > 0;
      } catch {
        hasArtwork = false;
      }
    }

    const ffmpegArgs = hasArtwork && artworkAbsPath
      ? [
          "-y",
          "-loop",
          "1",
          "-i",
          artworkAbsPath,
          "-i",
          previewAbsPath,
          "-filter_complex",
          "[0:v]scale=720:720:force_original_aspect_ratio=increase,crop=720:720,eq=brightness=-0.12:contrast=1.08[bg];" +
            "[1:a]showwaves=s=720x220:mode=cline:colors=0x8b5cf6|0x22d3ee[w];" +
            "[bg][w]overlay=0:H-h-24:shortest=1[v]",
          "-map",
          "[v]",
          "-map",
          "1:a",
          "-t",
          "30",
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          "-b:a",
          "192k",
          "-shortest",
          absPath,
        ]
      : [
          "-y",
          "-i",
          previewAbsPath,
          "-filter_complex",
          "color=c=0x0e0e16:s=720x720:d=30[bg];" +
            "[0:a]showwaves=s=720x600:mode=cline:colors=0x8b5cf6|0x22d3ee[w];" +
            "[bg][w]overlay=(W-w)/2:(H-h)/2[v]",
          "-map",
          "[v]",
          "-map",
          "0:a",
          "-t",
          "30",
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          "-b:a",
          "192k",
          "-shortest",
          absPath,
        ];

    await run(requireMediaBinary("ffmpeg"), ffmpegArgs, { timeout: 120_000 });

    const st = await fsPromises.stat(absPath);
    if (st.size < 10_240) {
      throw new Error(`rendered ad video too small (${st.size} bytes)`);
    }

    // PDIM is the durable media store. Store under the owning admin's private
    // prefix with read-back verification so foreign accounts cannot fetch it.
    const videoBuf = await fsPromises.readFile(absPath);
    const storageKey = await storageService.uploadGeneratedFile(
      videoBuf,
      ownerId,
      "beat-ad-videos",
      filename,
      "video/mp4",
    );
    try {
      if (!(await storageService.downloadFile(storageKey)).equals(videoBuf)) {
        throw new Error("Beat ad video read-back mismatch");
      }
    } catch (err) {
      await storageService.deleteFile(storageKey).catch(() => {});
      throw err;
    }
    const publicUrl =
      getPublicAppOrigin() + (await storageService.getDownloadUrl(storageKey));
    return { absPath, storageUrl: publicUrl };
  }

  /**
   * Create and dispatch a zero-budget organic campaign for this cycle's
   * marketplace listing. A campaign is never treated as evidence of a sale.
   */
  private async _launchCampaign(args: {
    cycleId: string;
    beatId: string;
    listingId: string;
    scan: { genre: string; mood: string; tempo: number; hooks: string[] };
    price: number;
    title: string;
    previewAbsPath?: string;
    previewUrl?: string;
    artworkUrl?: string | null;
    artworkAbsPath?: string | null;
    /** @deprecated Kept for legacy unit-test callers; production always passes previewAbsPath. */
    audioAbsPath?: string;
  }): Promise<AdvertiseOutcome> {
    let campaignId: string | null = null;
    let creativeReady = false;
    let failureStage: "creative_generation" | "social_dispatch" =
      "creative_generation";
    try {
      const adminId = await this._requireAdminId();
      const settings = await this.getSettings();
      const hashtags = normalizeHashtags([], args.scan.genre, "instagram");
      const captionResult = await this._generateMaxCoreCaption(args, hashtags);
      const caption = captionResult.text;

      let video: { absPath: string; storageUrl: string };
      try {
        const previewAudioPath = args.previewAbsPath || args.audioAbsPath;
        if (!previewAudioPath) {
          throw new Error("Beat preview audio path is missing");
        }
        video = await this._renderAdVideo(
          previewAudioPath,
          adminId,
          args.artworkAbsPath,
        );
      } catch (err) {
        // Do not post a raw WAV or a text-only substitute when the intended
        // creative is the beat itself.
        return {
          campaignId: null,
          posted: false,
          creativeReady: false,
          failureStage: "creative_generation",
          reason: `Ad video render failed; social dispatch skipped: ${(err as Error).message}`,
        };
      }
      const mediaUrl = video.storageUrl;
      const mediaLocalPath = video.absPath;

      // Persist the campaign, its usable creative, and the cycle link together.
      // A failed render never leaves an incomplete campaign that looks ready
      // for the dispatch retry worker.
      const campaign = await db.transaction(async (tx) => {
        const [createdCampaign] = await tx
          .insert(adCampaigns)
          .values({
            userId: adminId,
            name: `[BML] ${args.title}`,
            platform: PLATFORMS_FOR_CAMPAIGN[0],
            objective: "beat_sales",
            budget: 0,
            dailyBudget: 0,
            status: "draft",
            targetAudience: {
              genre: args.scan.genre,
              mood: args.scan.mood,
              tempo: args.scan.tempo,
              niche: "producers, artists, rappers, content creators",
              hooks: args.scan.hooks,
            },
            metadata: {
              source: "beat-money-loop",
              organicOnly: true,
              cycleId: args.cycleId,
              beatId: args.beatId,
              listingId: args.listingId,
              price: args.price,
              reviewStatus: settings.reviewBeforePost
                ? "pending_review"
                : "not_required",
              ...(args.previewUrl ? { previewUrl: args.previewUrl } : {}),
              ...(args.artworkUrl ? { artworkUrl: args.artworkUrl } : {}),
              fanOutPlatforms: [...PLATFORMS_FOR_CAMPAIGN],
              captionSource: captionResult.source,
              promotionAttempts: 0,
            },
          })
          .returning({ id: adCampaigns.id });
        const [creative] = await tx
          .insert(adCreatives)
          .values({
            userId: adminId,
            campaignId: createdCampaign.id,
            name: `[BML] ${args.title}`,
            type: "social_post",
            headline: args.title,
            description: caption,
            mediaUrl,
            ...(args.artworkUrl ? { thumbnailUrl: args.artworkUrl } : {}),
            callToAction: "License This Beat",
            landingUrl: getBeatLandingUrl(args.listingId),
            status: "active",
            variants: {
              localMediaPath: mediaLocalPath,
              kind: "beat-audio-video",
              mediaType: "video",
              ...(args.previewUrl ? { previewUrl: args.previewUrl } : {}),
            },
          })
          .returning({ id: adCreatives.id });
        await tx
          .update(adCampaigns)
          .set({ creativeIds: [creative.id] })
          .where(eq(adCampaigns.id, createdCampaign.id));
        await tx
          .update(beatMoneyLoopCycles)
          .set({ campaignId: createdCampaign.id })
          .where(eq(beatMoneyLoopCycles.id, args.cycleId));
        return { id: createdCampaign.id };
      });
      campaignId = campaign.id;
      creativeReady = true;

      if (settings.reviewBeforePost) {
        logger.info(
          `[BeatMoneyLoop] campaign ${campaign.id} held in pending_review (reviewBeforePost=true)`,
        );
        return {
          campaignId: campaign.id,
          posted: false,
          creativeReady: true,
          pendingReview: true,
          reason: "Pending admin review before social dispatch",
        };
      }

      // Provider and network failures are often transient. Retry the same
      // campaign while no post exists yet; a partial success is never retried.
      failureStage = "social_dispatch";
      let result = await advertisingDispatchService.activateCampaign(
        campaign.id,
        adminId,
      );
      let postsCreated = result.results?.postsCreated ?? 0;
      for (let attempt = 1; attempt <= 2 && !(result.success && postsCreated > 0); attempt++) {
        logger.warn(
          `[BeatMoneyLoop] campaign ${campaign.id} dispatch attempt ${attempt} created no post; retrying`,
        );
        await new Promise((resolve) => setTimeout(resolve, attempt === 1 ? 2_000 : 5_000));
        result = await advertisingDispatchService.activateCampaign(
          campaign.id,
          adminId,
        );
        postsCreated = result.results?.postsCreated ?? 0;
      }
      if (result.success && postsCreated > 0) {
        logger.info(
          `[BeatMoneyLoop] campaign ${campaign.id} posted to ${result.results!.platformsUsed.join(", ")} (${postsCreated} posts)`,
        );
        return {
          campaignId: campaign.id,
          posted: true,
          creativeReady: true,
          reason: result.message,
        };
      }

      const platformErrors = result.results?.errors ?? [];
      const details = platformErrors.length
        ? platformErrors.join("; ")
        : result.error || result.message || "No social posts were created";
      const reason = `No social posts were created: ${details}`;
      logger.warn(
        `[BeatMoneyLoop] campaign ${campaign.id} was not posted: ${reason}`,
      );
      return {
        campaignId: campaign.id,
        posted: false,
        creativeReady: true,
        failureStage: "social_dispatch",
        reason,
      };
    } catch (err) {
      const reason = (err as Error).message || String(err);
      logger.warn({ err }, "[BeatMoneyLoop] advertise step failed");
      return {
        campaignId,
        posted: false,
        creativeReady,
        failureStage,
        reason,
      };
    }
  }

  /**
   * Campaign copy: prefer MaxCore's learned model, but never lose the only
   * promotion because content inference is unavailable. The fallback below is
   * assembled only from the real listing record (title, genre, mood, tempo,
   * price, URL); it makes no quality claim and invents no metric.
   */
  private async _generateMaxCoreCaption(
    args: {
      beatId: string;
      listingId: string;
      scan: { genre: string; mood: string; tempo: number; hooks: string[] };
      price: number;
      title: string;
    },
    hashtags: string[],
  ): Promise<{ text: string; source: "maxcore" | "deterministic_fallback" }> {
    try {
      return {
        text: await this._generateMaxCoreCaptionWithModel(args, hashtags),
        source: "maxcore",
      };
    } catch (err) {
      logger.warn(
        `[BeatMoneyLoop] MaxCore caption unavailable (${(err as Error).message}); using the factual listing caption`,
      );
      return {
        text: this._buildListingCaption(args, hashtags),
        source: "deterministic_fallback",
      };
    }
  }

  /** Factual caption built only from the persisted listing fields. */
  private _buildListingCaption(
    args: {
      listingId: string;
      scan: { genre: string; mood: string; tempo: number; hooks: string[] };
      price: number;
      title: string;
    },
    hashtags: string[],
  ): string {
    const details = [
      args.scan.genre,
      args.scan.mood,
      Number.isFinite(args.scan.tempo) ? `${Math.round(args.scan.tempo)} BPM` : "",
    ].filter(Boolean).join(" • ");
    const tags = normalizeHashtags(
      hashtags,
      args.scan.genre,
      "instagram",
    ).join(" ");
    return [
      `New beat: ${args.title}`,
      details,
      `License from $${args.price.toFixed(2)}.`,
      getBeatLandingUrl(args.listingId),
      tags,
    ]
      .filter(Boolean)
      .join("\n")
      .trim();
  }

  /** Generate MaxCore-backed, listing-specific copy for the campaign. */
  private async _generateMaxCoreCaptionWithModel(
    args: {
      beatId: string;
      listingId: string;
      scan: { genre: string; mood: string; tempo: number; hooks: string[] };
      price: number;
      title: string;
    },
    hashtags: string[],
  ): Promise<string> {
    const listenUrl = getBeatLandingUrl(args.listingId);
    const awareness = await getAwarenessContext("music");
    const mcRaw = await MaxCoreAIClient.infer<{
      hook?: string;
      body?: string;
      cta?: string;
      caption?: string;
      hashtags?: string[];
      variants?: Array<{
        hook?: string;
        body?: string;
        cta?: string;
        hashtags?: string[];
      }>;
    }>("/api/generate/content", {
      ...awareness,
      platform: "instagram",
      content_type: "post",
      topic: args.title,
      tone: "hype",
      quality: "professional",
      content_tier: "peak",
      genre: args.scan.genre,
      mood: args.scan.mood,
      include_hashtags: true,
      goal: "drive_purchase",
      cta: "License this beat — link in bio",
      beat_context: {
        title: args.title,
        bpm: args.scan.tempo,
        price: args.price,
        license_type: "non-exclusive",
        marketplace: "MaxBooster",
        action: "license_beat",
        production_details:
          args.scan.hooks.slice(0, 3).join("; ") || args.scan.mood,
        listen_url: listenUrl,
        ...(awareness?.contextString
          ? { trend_context: awareness.contextString }
          : {}),
      },
      platform_constraints: {
        allow_link_in_bio: true,
        cta_style: "direct_sale",
      },
    });

    if (!mcRaw) throw new Error("MaxCore returned no caption");
    const candidate =
      mcRaw.variants && mcRaw.variants.length > 0
        ? selectBestVariant(mcRaw.variants)
        : mcRaw;
    const candidateCaption = (candidate as { caption?: string } | null)
      ?.caption;
    if (!candidate || (!candidate.hook && !candidateCaption)) {
      throw new Error("MaxCore returned no usable caption content");
    }

    const cleaned = cleanMaxCoreContent({
      body: candidate.body || candidateCaption || "",
      hook: candidate.hook || "",
      cta: candidate.cta || "",
      hashtags: Array.isArray(candidate.hashtags)
        ? candidate.hashtags
        : hashtags,
      genre: args.scan.genre,
      platform: "instagram",
      mood: args.scan.mood,
      title: args.title,
      isBeatPost: true,
    });
    const tagStr = normalizeHashtags(
      cleaned.hashtags,
      args.scan.genre,
      "instagram",
    ).join(" ");

    const caption = [cleaned.hook, cleaned.body, cleaned.cta, tagStr]
      .filter(Boolean)
      .join("\n")
      .trim();
    if (!caption) {
      throw new Error("MaxCore caption contained no usable text after validation");
    }
    return caption;
  }

  /** Describe applied controls and requested direction without inferred quality claims. */
  private _buildBeatDescription(
    scan: { genre: string; mood: string; tempo: number; hooks: string[] },
    price: number,
  ): string {
    return [
      `Instrumental synthesis at ${scan.tempo} BPM.`,
      scan.genre !== DEFAULT_GENRE_LABEL ? `Requested genre direction: ${scan.genre}.` : "",
      scan.mood !== DEFAULT_MOOD_LABEL ? `Requested mood direction: ${scan.mood}.` : "",
      "Preview the recording to decide whether its sound suits your project.",
      `Basic non-exclusive license: $${price.toFixed(2)}. Review the license terms at checkout.`,
    ].filter(Boolean).join(" ");
  }

  /**
   * Compute next cadence based on industry confidence + outcome history.
   * - failed cycle and consecutiveFailures will be ≥2  → 12 h backoff
   * - high confidence (≥0.7)                          → 2 h
   * - medium confidence (≥0.5)                        → 4 h
   * - low confidence (≥0.3)                           → 6 h
   * - else                                            → 12 h
   * Clamped to [MIN_CADENCE_MS, MAX_CADENCE_MS].
   */
  private _computeNextCadenceMs(
    scan: BeatAudioContext | null,
    failed: boolean,
    _state: BeatMoneyLoopState | null,
  ): number {
    if (failed) return FAILURE_BACKOFF_CADENCE_MS;
    if (!scan) return DEFAULT_CADENCE_MS;
    const confidence =
      typeof scan.confidence === "number" && Number.isFinite(scan.confidence)
        ? scan.confidence
        : null;
    // Missing confidence is not evidence of a low-confidence trend scan. Use
    // the documented normal cadence until a numeric awareness signal exists.
    if (confidence === null) return DEFAULT_CADENCE_MS;
    let ms: number;
    if (confidence >= 0.7) ms = 2 * 60 * 60 * 1000;
    else if (confidence >= 0.5) ms = 4 * 60 * 60 * 1000;
    else if (confidence >= 0.3) ms = 6 * 60 * 60 * 1000;
    else ms = 12 * 60 * 60 * 1000;
    return Math.max(MIN_CADENCE_MS, Math.min(MAX_CADENCE_MS, ms));
  }

  /** Update singleton state after a cycle. */
  private async _updateStateAfterCycle(args: {
    success: boolean;
    nextRunAt: Date;
    cadence: number;
  }): Promise<void> {
    await this._ensureStateRow();
    await db
      .update(beatMoneyLoopState)
      .set({
        nextRunAt: sql<Date | null>`CASE WHEN ${beatMoneyLoopState.enabled} THEN ${args.nextRunAt.toISOString()}::timestamp ELSE NULL END`,
        lastCycleAt: new Date(),
        totalCycles: sql<number>`${beatMoneyLoopState.totalCycles} + 1`,
        successfulCycles: sql<number>`${beatMoneyLoopState.successfulCycles} + ${args.success ? 1 : 0}`,
        failedCycles: sql<number>`${beatMoneyLoopState.failedCycles} + ${args.success ? 0 : 1}`,
        consecutiveFailures: args.success ? 0 : sql<number>`${beatMoneyLoopState.consecutiveFailures} + 1`,
        currentCadenceMs: args.cadence,
        updatedAt: new Date(),
      })
      .where(eq(beatMoneyLoopState.id, STATE_ROW_ID));
  }

  /**
   * Refresh beat engagement and marketplace-settled seller earnings.
   * Revenue is USD seller allocation net of current refund/dispute
   * compensation; cash payouts are not subtracted. Downloads and asking price
   * are not evidence of a paid sale.
   */
  async analyseRecentCycles(): Promise<{ updated: number }> {
    const cycles = await db
      .select()
      .from(beatMoneyLoopCycles);

    // A generated beat can be counted by more than one recovered cycle row.
    // Attribute its engagement and earnings once, to the earliest cycle.
    cycles.sort((a, b) => {
      const startedAtDelta =
        (a.startedAt?.getTime() ?? 0) - (b.startedAt?.getTime() ?? 0);
      return startedAtDelta || String(a.id).localeCompare(String(b.id));
    });
    const cycleByBeatId = new Map<string, string>();
    for (const cycle of cycles) {
      if (!cycle.beatId) continue;
      const firstCycleId = cycleByBeatId.get(cycle.beatId);
      if (firstCycleId) {
        logger.warn(
          { beatId: cycle.beatId, firstCycleId, duplicateCycleId: cycle.id },
          "Multiple Beat Money Loop cycles reference one beat; duplicate metrics are excluded",
        );
        continue;
      }
      cycleByBeatId.set(cycle.beatId, cycle.id);
    }

    const beatIds = [...cycleByBeatId.keys()];
    const beatRows = beatIds.length
      ? await db
          .select({
            id: beats.id,
            plays: beats.plays,
            downloads: beats.downloads,
          })
          .from(beats)
          .where(inArray(beats.id, beatIds))
      : [];
    const beatsById = new Map(beatRows.map((beat) => [beat.id, beat]));

    const beatIdExpression = sql<string>`${listings.metadata}->>'beatId'`;
    const completedMarketplaceSales = beatIds.length
      ? await db
          .select({
            beatId: beatIdExpression,
            settledAt: commerceSources.createdAt,
          })
          .from(listings)
          .innerJoin(orders, eq(orders.listingId, listings.id))
          .innerJoin(
            commerceSources,
            and(
              eq(commerceSources.id, orders.id),
              eq(commerceSources.kind, "marketplace"),
            ),
          )
          .where(
            and(
              sql`${listings.metadata}->>'source' = 'beat-money-loop'`,
              inArray(beatIdExpression, beatIds),
              eq(orders.status, "completed"),
            ),
          )
          .orderBy(asc(commerceSources.createdAt))
      : [];
    const settledAtByBeatId = new Map<string, Date>();
    for (const sale of completedMarketplaceSales) {
      if (sale.beatId && sale.settledAt && !settledAtByBeatId.has(sale.beatId)) {
        settledAtByBeatId.set(sale.beatId, new Date(sale.settledAt));
      }
    }

    const sellerEarnings = beatIds.length
      ? await db
          .select({
            beatId: beatIdExpression,
            orderCurrency: orders.currency,
            sourceCurrency: commerceSources.currency,
            allocationCurrency: commerceAllocations.currency,
            cents: sql<number>`COALESCE(SUM(GREATEST(
              ${commerceAllocations.amountCents} - ${commerceAllocations.reversedCents},
              0
            )), 0)`,
          })
          .from(listings)
          .innerJoin(orders, eq(orders.listingId, listings.id))
          .innerJoin(
            commerceSources,
            and(
              eq(commerceSources.id, orders.id),
              eq(commerceSources.kind, "marketplace"),
            ),
          )
          .innerJoin(
            commerceAllocations,
            and(
              eq(commerceAllocations.sourceId, commerceSources.id),
              eq(commerceAllocations.userId, orders.sellerId),
            ),
          )
          .where(
            and(
              sql`${listings.metadata}->>'source' = 'beat-money-loop'`,
              inArray(beatIdExpression, beatIds),
              eq(orders.status, "completed"),
            ),
          )
          .groupBy(
            beatIdExpression,
            orders.currency,
            commerceSources.currency,
            commerceAllocations.currency,
          )
      : [];
    const earningsByBeatId = new Map<string, number>();
    const excludedCurrencyByBeatId = new Map<string, Set<string>>();
    for (const row of sellerEarnings) {
      const orderCurrency = String(row.orderCurrency).toLowerCase();
      const sourceCurrency = String(row.sourceCurrency).toLowerCase();
      const allocationCurrency = String(row.allocationCurrency).toLowerCase();
      if (
        orderCurrency === "usd" &&
        sourceCurrency === orderCurrency &&
        allocationCurrency === orderCurrency
      ) {
        earningsByBeatId.set(
          row.beatId,
          (earningsByBeatId.get(row.beatId) ?? 0) +
            Math.max(0, Number(row.cents) || 0),
        );
        continue;
      }
      const currencies = excludedCurrencyByBeatId.get(row.beatId) ?? new Set();
      currencies.add(
        `${orderCurrency}/${sourceCurrency}/${allocationCurrency}`,
      );
      excludedCurrencyByBeatId.set(row.beatId, currencies);
    }
    if (excludedCurrencyByBeatId.size > 0) {
      logger.warn(
        {
          beats: excludedCurrencyByBeatId.size,
          currencyTriples: [
            ...new Set(
              [...excludedCurrencyByBeatId.values()].flatMap((values) => [
                ...values,
              ]),
            ),
          ],
        },
        "Non-USD or inconsistent commerce earnings were excluded from Beat Money Loop USD revenue",
      );
    }

    let updated = 0;
    for (const cycle of cycles) {
      const isPrimaryCycle =
        Boolean(cycle.beatId) &&
        cycleByBeatId.get(cycle.beatId!) === cycle.id;
      const beat = cycle.beatId ? beatsById.get(cycle.beatId) : undefined;
      const plays = isPrimaryCycle ? (beat?.plays ?? 0) : 0;
      const downloads = isPrimaryCycle ? (beat?.downloads ?? 0) : 0;
      const revenueCents =
        isPrimaryCycle && cycle.beatId
          ? earningsByBeatId.get(cycle.beatId) ?? 0
          : 0;
      const saleAt =
        isPrimaryCycle && cycle.beatId
          ? settledAtByBeatId.get(cycle.beatId)
          : undefined;
      const sold = Boolean(saleAt);
      const shouldUpdateStatus = sold && cycle.status !== "sold";
      if (
        plays !== cycle.plays ||
        downloads !== cycle.downloads ||
        revenueCents !== cycle?.revenueCents ||
        shouldUpdateStatus ||
        (saleAt && cycle.completedAt?.getTime() !== saleAt.getTime())
      ) {
        await db
          .update(beatMoneyLoopCycles)
          .set({
            plays,
            downloads,
            revenueCents,
            ...(saleAt
              ? {
                  status: "sold",
                  completedAt: saleAt,
                }
              : {}),
          })
          .where(eq(beatMoneyLoopCycles.id, cycle.id));
        updated++;
      }
    }
    const total = await db
      .select({
        sum: sql<number>`COALESCE(SUM(${beatMoneyLoopCycles.revenueCents}), 0)`,
      })
      .from(beatMoneyLoopCycles);
    await db
      .update(beatMoneyLoopState)
      .set({
        totalRevenueCents: Math.max(0, Number(total[0]?.sum) || 0),
        updatedAt: new Date(),
      })
      .where(eq(beatMoneyLoopState.id, STATE_ROW_ID));
    return { updated };
  }
}

export const beatMoneyLoopService = new BeatMoneyLoopService();
