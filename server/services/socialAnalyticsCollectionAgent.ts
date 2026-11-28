import { createHash } from "node:crypto";
import { Queue } from "bullmq";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  lte,
  ne,
} from "drizzle-orm";
import { db } from "../db.js";
import { logger } from "../logger.js";
import { audit } from "../safety/auditLogger.js";
import { newBullMQRedisConnection } from "../lib/redisClient.js";
import {
  socialAccounts,
  socialAnalyticsPreferences,
  socialAnalyticsSnapshots,
  socialAnalyticsSources,
} from "@shared/schema";
import { syncPlatformData } from "./socialSyncService.js";
import {
  ANALYTICS_POLICY_VERSION,
  collectionIntervalMs,
  deriveSnapshotAnalytics,
  evaluateAnalyticsSourcePolicy,
  normalizeAnalyticsMetrics,
} from "./analyticsCollectionPolicy.js";

export const SOCIAL_ANALYTICS_QUEUE = "social-analytics";
export const SOCIAL_ANALYTICS_RETENTION_DAYS = 30;
export const SOCIAL_ANALYTICS_COLLECTION_CONCURRENCY = 1;
export const SOCIAL_ANALYTICS_REQUEST_INTERVAL_MS = 1_000;
const MAX_DISPATCH_ACCOUNTS = 50;
const DEFAULT_RATE_LIMIT_DELAY_MS = 60 * 60 * 1000;
const MAX_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;
const SUPPORTED_PLATFORM_KEYS = new Set([
  "facebook",
  "instagram",
  "twitter",
  "x",
  "youtube",
  "tiktok",
  "threads",
  "googlebusiness",
  "google_business",
  "linkedin",
]);

export interface SocialAnalyticsJobData {
  userId: string;
  socialAccountId: string;
  accountHash: string;
  platform: string;
}

export interface SocialAnalyticsJobResult {
  status: string;
  platform: string;
  metricKeys?: string[];
}

let socialAnalyticsQueue: Queue | null = null;

function getSocialAnalyticsQueue(): Queue {
  if (!socialAnalyticsQueue) {
    socialAnalyticsQueue = new Queue(SOCIAL_ANALYTICS_QUEUE, {
      connection: newBullMQRedisConnection() as any,
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true,
      },
    });
  }
  return socialAnalyticsQueue;
}

export async function closeSocialAnalyticsQueue(): Promise<void> {
  if (!socialAnalyticsQueue) return;
  const queue = socialAnalyticsQueue;
  socialAnalyticsQueue = null;
  await queue.close();
}

export function canonicalAnalyticsPlatform(platform: string): string {
  if (platform === "twitter") return "x";
  if (platform === "googlebusiness") return "google_business";
  return platform;
}

export function hashAnalyticsAccount(input: {
  userId: string;
  platform: string;
  socialAccountId: string;
  platformUserId?: string | null;
}): string {
  return createHash("sha256")
    .update(
      [
        "social-analytics-v1",
        input.userId,
        canonicalAnalyticsPlatform(input.platform),
        input.socialAccountId,
        input.platformUserId ?? "",
      ].join("\0"),
    )
    .digest("hex");
}

function sourceKey(userId: string, platform: string, accountHash: string): string {
  return `${userId}\0${canonicalAnalyticsPlatform(platform)}\0${accountHash}`;
}

function metricAudience(metrics: Record<string, number>, fallback: number): number {
  return metrics.followers ?? metrics.subscribers ?? fallback;
}

function bucketStart(now: Date, intervalMs: number): Date {
  return new Date(Math.floor(now.getTime() / intervalMs) * intervalMs);
}

function retryDelay(providerStatus: number | undefined, retryAfterMs: number | undefined, failureCount: number): number {
  if (providerStatus === 429) {
    return retryAfterMs && retryAfterMs > 0
      ? retryAfterMs
      : DEFAULT_RATE_LIMIT_DELAY_MS;
  }
  return Math.min(15 * 60 * 1000 * 2 ** Math.max(0, failureCount), MAX_RETRY_DELAY_MS);
}

function safeFailureCode(providerStatus?: number): string {
  if (providerStatus === 401 || providerStatus === 403) {
    return "authorization_required";
  }
  if (providerStatus === 429) return "rate_limited";
  if (providerStatus && providerStatus >= 400 && providerStatus < 500) {
    return "provider_rejected";
  }
  return "temporary_provider_failure";
}

async function updateSourceState(
  values: typeof socialAnalyticsSources.$inferInsert,
  executor: any = db,
): Promise<void> {
  const set = Object.fromEntries(
    Object.entries({
      status: values.status,
      lastAttemptAt: values.lastAttemptAt,
      lastSuccessAt: values.lastSuccessAt,
      nextCollectionAt: values.nextCollectionAt,
      nextAllowedAt: values.nextAllowedAt,
      failureCount: values.failureCount,
      lastFailureCode: values.lastFailureCode,
      policyVersion: ANALYTICS_POLICY_VERSION,
      updatedAt: values.updatedAt,
    }).filter(([, value]) => value !== undefined),
  );
  await executor
    .insert(socialAnalyticsSources)
    .values(values)
    .onConflictDoUpdate({
      target: [
        socialAnalyticsSources.userId,
        socialAnalyticsSources.platform,
        socialAnalyticsSources.accountHash,
      ],
      set: set as any,
    });
}

async function withCollectionAuthorization(
  userId: string,
  socialAccountId: string,
  action: (tx: any) => Promise<void>,
): Promise<boolean> {
  // Serialize final writes with opt-out and account disconnect so an in-flight job
  // cannot recreate snapshots after the user's deletion request completes.
  return db.transaction(async (tx: any) => {
    const [preference] = await tx
      .select({
        collectionEnabled: socialAnalyticsPreferences.collectionEnabled,
      })
      .from(socialAnalyticsPreferences)
      .where(eq(socialAnalyticsPreferences.userId, userId))
      .for("update");
    if (!preference?.collectionEnabled) return false;

    const [account] = await tx
      .select({ id: socialAccounts.id })
      .from(socialAccounts)
      .where(
        and(
          eq(socialAccounts.id, socialAccountId),
          eq(socialAccounts.userId, userId),
          eq(socialAccounts.isActive, true),
          isNotNull(socialAccounts.accessToken),
          ne(socialAccounts.accessToken, ""),
        ),
      )
      .for("update");
    if (!account) return false;
    await action(tx);
    return true;
  });
}

async function writeAudit(
  userId: string,
  platform: string,
  accountHash: string,
  status: string,
  metricKeys: string[] = [],
): Promise<void> {
  try {
    await audit({
      category: "data",
      severity: status === "collected" ? "info" : "warning",
      action: "social_analytics_collection",
      userId,
      targetId: accountHash,
      targetType: "social_analytics_account_hash",
      details: { platform: canonicalAnalyticsPlatform(platform), status, metricKeys },
      success: status === "collected" || status === "collected_no_metrics",
    });
  } catch (error) {
    logger.warn(
      { err: error instanceof Error ? error.name : "NonError" },
      "Social analytics audit write failed",
    );
  }
}

async function enqueueAccount(
  account: {
    id: string;
    userId: string;
    platform: string;
    platformUserId: string | null;
  },
  accountHash: string,
): Promise<boolean> {
  const now = new Date();
  const job = await getSocialAnalyticsQueue().add(
    "collect-account",
    {
      userId: account.userId,
      socialAccountId: account.id,
      accountHash,
      platform: account.platform,
    } satisfies SocialAnalyticsJobData,
    {
      jobId: `social-${accountHash.slice(0, 40)}`,
    },
  );
  const stateUpdated = await withCollectionAuthorization(
    account.userId,
    account.id,
    (tx) =>
      updateSourceState({
        userId: account.userId,
        platform: canonicalAnalyticsPlatform(account.platform),
        accountHash,
        status: "queued",
        nextCollectionAt: new Date(now.getTime() + 10 * 60 * 1000),
        nextAllowedAt: null,
        lastFailureCode: null,
        policyVersion: ANALYTICS_POLICY_VERSION,
        updatedAt: now,
      }, tx),
  );
  if (!stateUpdated) {
    await job.remove().catch(() => undefined);
  }
  return stateUpdated;
}

export async function enqueueDueSocialAnalytics(
  now = new Date(),
): Promise<{ queued: number; deferred: number; expiredDeleted: number }> {
  const expired = await db
    .delete(socialAnalyticsSnapshots)
    .where(lte(socialAnalyticsSnapshots.expiresAt, now))
    .returning({ id: socialAnalyticsSnapshots.id });

  const accounts = await db
    .select({
      id: socialAccounts.id,
      userId: socialAccounts.userId,
      platform: socialAccounts.platform,
      platformUserId: socialAccounts.platformUserId,
      followerCount: socialAccounts.followerCount,
    })
    .from(socialAccounts)
    .innerJoin(
      socialAnalyticsPreferences,
      eq(socialAnalyticsPreferences.userId, socialAccounts.userId),
    )
    .where(
      and(
        eq(socialAccounts.isActive, true),
        isNotNull(socialAccounts.accessToken),
        ne(socialAccounts.accessToken, ""),
        eq(socialAnalyticsPreferences.collectionEnabled, true),
      ),
    )
    .limit(500);

  if (!accounts.length) {
    return { queued: 0, deferred: 0, expiredDeleted: expired.length };
  }

  const userIds = [...new Set(accounts.map((account) => account.userId))];
  const states = await db
    .select()
    .from(socialAnalyticsSources)
    .where(inArray(socialAnalyticsSources.userId, userIds));
  const statesByKey = new Map(
    states.map((state) => [
      sourceKey(state.userId, state.platform, state.accountHash),
      state,
    ]),
  );

  const due = accounts
    .map((account) => {
      const accountHash = hashAnalyticsAccount({
        userId: account.userId,
        platform: account.platform,
        socialAccountId: account.id,
        platformUserId: account.platformUserId,
      });
      const canonicalPlatform = canonicalAnalyticsPlatform(account.platform);
      const state = statesByKey.get(
        sourceKey(account.userId, canonicalPlatform, accountHash),
      );
      return { account, accountHash, state };
    })
    .filter(({ account, state }) => {
      if (!SUPPORTED_PLATFORM_KEYS.has(account.platform)) return false;
      if (state?.status === "authorization_required") return false;
      if (state?.status === "not_supported" || state?.status === "policy_blocked") {
        return false;
      }
      if (state?.nextAllowedAt && state.nextAllowedAt > now) return false;
      if (state?.nextCollectionAt && state.nextCollectionAt > now) return false;
      return true;
    })
    .sort((left, right) => {
      const leftDue = left.state?.nextCollectionAt?.getTime() ?? 0;
      const rightDue = right.state?.nextCollectionAt?.getTime() ?? 0;
      return leftDue - rightDue;
    })
    .slice(0, MAX_DISPATCH_ACCOUNTS);

  let queued = 0;
  let deferred = 0;
  for (const { account, accountHash } of due) {
    try {
      if (await enqueueAccount(account, accountHash)) queued += 1;
      else deferred += 1;
    } catch (error) {
      deferred += 1;
      logger.warn(
        { err: error instanceof Error ? error.name : "NonError" },
        "Could not enqueue one social analytics source",
      );
    }
  }
  return { queued, deferred, expiredDeleted: expired.length };
}

export async function enqueueUserSocialAnalytics(
  userId: string,
  now = new Date(),
): Promise<{ queued: number; deferred: number }> {
  const [preference] = await db
    .select({ collectionEnabled: socialAnalyticsPreferences.collectionEnabled })
    .from(socialAnalyticsPreferences)
    .where(eq(socialAnalyticsPreferences.userId, userId))
    .limit(1);
  if (!preference?.collectionEnabled) {
    return { queued: 0, deferred: 0 };
  }

  const accounts = await db
    .select({
      id: socialAccounts.id,
      userId: socialAccounts.userId,
      platform: socialAccounts.platform,
      platformUserId: socialAccounts.platformUserId,
      followerCount: socialAccounts.followerCount,
    })
    .from(socialAccounts)
    .where(
      and(
        eq(socialAccounts.userId, userId),
        eq(socialAccounts.isActive, true),
        isNotNull(socialAccounts.accessToken),
        ne(socialAccounts.accessToken, ""),
      ),
    );
  let queued = 0;
  let deferred = 0;
  for (const account of accounts) {
    if (!SUPPORTED_PLATFORM_KEYS.has(account.platform)) {
      deferred += 1;
      continue;
    }
    const accountHash = hashAnalyticsAccount({
      userId: account.userId,
      platform: account.platform,
      socialAccountId: account.id,
      platformUserId: account.platformUserId,
    });
    const [state] = await db
      .select({
        nextAllowedAt: socialAnalyticsSources.nextAllowedAt,
        status: socialAnalyticsSources.status,
      })
      .from(socialAnalyticsSources)
      .where(
        and(
          eq(socialAnalyticsSources.userId, userId),
          eq(
            socialAnalyticsSources.platform,
            canonicalAnalyticsPlatform(account.platform),
          ),
          eq(socialAnalyticsSources.accountHash, accountHash),
        ),
      )
      .limit(1);
    if (state?.nextAllowedAt && state.nextAllowedAt > now) {
      deferred += 1;
      continue;
    }
    if (state?.status === "not_supported" || state?.status === "policy_blocked") {
      deferred += 1;
      continue;
    }
    try {
      if (await enqueueAccount(account, accountHash)) queued += 1;
      else deferred += 1;
    } catch (error) {
      deferred += 1;
      logger.warn(
        { err: error instanceof Error ? error.name : "NonError" },
        "Could not enqueue a manual social analytics source",
      );
    }
  }
  return { queued, deferred };
}

export async function collectSocialAnalyticsAccount(
  job: SocialAnalyticsJobData,
  now = new Date(),
): Promise<SocialAnalyticsJobResult> {
  const [preference] = await db
    .select({ collectionEnabled: socialAnalyticsPreferences.collectionEnabled })
    .from(socialAnalyticsPreferences)
    .where(eq(socialAnalyticsPreferences.userId, job.userId))
    .limit(1);
  const [account] = await db
    .select({
      id: socialAccounts.id,
      userId: socialAccounts.userId,
      platform: socialAccounts.platform,
      platformUserId: socialAccounts.platformUserId,
      followerCount: socialAccounts.followerCount,
      isActive: socialAccounts.isActive,
    })
    .from(socialAccounts)
    .where(
      and(
        eq(socialAccounts.id, job.socialAccountId),
        eq(socialAccounts.userId, job.userId),
        eq(socialAccounts.isActive, true),
        isNotNull(socialAccounts.accessToken),
        ne(socialAccounts.accessToken, ""),
      ),
    )
    .limit(1);

  if (!preference?.collectionEnabled || !account?.isActive) {
    return { status: "consent_or_connection_inactive", platform: job.platform };
  }

  const accountHash = hashAnalyticsAccount({
    userId: account.userId,
    platform: account.platform,
    socialAccountId: account.id,
    platformUserId: account.platformUserId,
  });
  if (accountHash !== job.accountHash) {
    return { status: "stale_job", platform: canonicalAnalyticsPlatform(job.platform) };
  }

  const platform = canonicalAnalyticsPlatform(account.platform);
  const policy = evaluateAnalyticsSourcePolicy({
    kind: "official_api",
    registered: SUPPORTED_PLATFORM_KEYS.has(account.platform),
    collectionConsent: preference.collectionEnabled,
    userAuthorized: true,
    privateData: false,
  });
  if (!policy.allowed) {
    const persisted = await withCollectionAuthorization(
      job.userId,
      account.id,
      (tx) =>
        updateSourceState(
          {
            userId: job.userId,
            platform,
            accountHash,
            status: "policy_blocked",
            lastAttemptAt: now,
            lastFailureCode: policy.reason,
            nextCollectionAt: null,
            policyVersion: ANALYTICS_POLICY_VERSION,
            updatedAt: now,
          },
          tx,
        ),
    );
    if (!persisted) {
      return { status: "consent_or_connection_inactive", platform };
    }
    await writeAudit(job.userId, platform, accountHash, "policy_blocked");
    return { status: "policy_blocked", platform };
  }

  const [existingState] = await db
    .select()
    .from(socialAnalyticsSources)
    .where(
      and(
        eq(socialAnalyticsSources.userId, job.userId),
        eq(socialAnalyticsSources.platform, platform),
        eq(socialAnalyticsSources.accountHash, accountHash),
      ),
    )
    .limit(1);
  if (existingState?.nextAllowedAt && existingState.nextAllowedAt > now) {
    return { status: "rate_limited", platform };
  }

  if (platform === "linkedin") {
    const persisted = await withCollectionAuthorization(
      job.userId,
      account.id,
      (tx) =>
        updateSourceState(
          {
            userId: job.userId,
            platform,
            accountHash,
            status: "not_supported",
            lastAttemptAt: now,
            lastFailureCode: "public_aggregate_metrics_unavailable",
            nextCollectionAt: null,
            policyVersion: ANALYTICS_POLICY_VERSION,
            updatedAt: now,
          },
          tx,
        ),
    );
    if (!persisted) {
      return { status: "consent_or_connection_inactive", platform };
    }
    await writeAudit(job.userId, platform, accountHash, "not_supported");
    return { status: "not_supported", platform };
  }

  let result: Record<string, unknown> = {};
  try {
    const syncResults = await syncPlatformData(job.userId, account.platform, {
      persistProfile: false,
      socialAccountId: account.id,
      requestIntervalMs: SOCIAL_ANALYTICS_REQUEST_INTERVAL_MS,
      consentCheck: async () => {
        const [currentPreference] = await db
          .select({
            collectionEnabled:
              socialAnalyticsPreferences.collectionEnabled,
          })
          .from(socialAnalyticsPreferences)
          .where(eq(socialAnalyticsPreferences.userId, job.userId))
          .limit(1);
        return currentPreference?.collectionEnabled === true;
      },
    });
    result = (syncResults[account.platform] ?? {}) as Record<string, unknown>;
  } catch (error) {
    logger.warn(
      { err: error instanceof Error ? error.name : "NonError", platform },
      "Social analytics provider sync failed",
    );
    result = {};
  }

  const providerStatus =
    typeof result.providerStatus === "number" ? result.providerStatus : undefined;
  const retryAfterMs =
    typeof result.retryAfterMs === "number" ? result.retryAfterMs : undefined;
  const providerReadSucceeded = result.providerReadSucceeded === true;
  const metrics =
    result.awarenessMetrics && typeof result.awarenessMetrics === "object"
      ? normalizeAnalyticsMetrics(
          result.awarenessMetrics as Record<string, unknown>,
        )
      : {};
  const metricKeys = Object.keys(metrics);

  if (!providerReadSucceeded) {
    const failureCode = safeFailureCode(providerStatus);
    const failureCount = (existingState?.failureCount ?? 0) + 1;
    const delayMs = retryDelay(providerStatus, retryAfterMs, failureCount - 1);
    const nextAllowedAt =
      providerStatus === 429
        ? new Date(now.getTime() + delayMs)
        : providerStatus === 401 || providerStatus === 403
          ? null
          : undefined;
    const persisted = await withCollectionAuthorization(
      job.userId,
      account.id,
      (tx) =>
        updateSourceState(
          {
            userId: job.userId,
            platform,
            accountHash,
            status:
              providerStatus === 401 || providerStatus === 403
                ? "authorization_required"
                : providerStatus === 429
                  ? "rate_limited"
                  : "temporary_failure",
            lastAttemptAt: now,
            nextCollectionAt:
              providerStatus === 401 || providerStatus === 403
                ? null
                : new Date(now.getTime() + delayMs),
            nextAllowedAt,
            failureCount,
            lastFailureCode: failureCode,
            policyVersion: ANALYTICS_POLICY_VERSION,
            updatedAt: now,
          },
          tx,
        ),
    );
    if (!persisted) {
      return { status: "consent_or_connection_inactive", platform };
    }
    await writeAudit(job.userId, platform, accountHash, failureCode);
    return { status: failureCode, platform };
  }

  const audience = metricAudience(metrics, account.followerCount ?? 0);
  const scheduleInterval = collectionIntervalMs(audience);
  const nextCollectionAt = new Date(now.getTime() + scheduleInterval);
  const persisted = await withCollectionAuthorization(
    job.userId,
    account.id,
    async (tx) => {
      if (metricKeys.length > 0) {
        const bucket = bucketStart(now, scheduleInterval);
        const expiresAt = new Date(
          now.getTime() + SOCIAL_ANALYTICS_RETENTION_DAYS * 24 * 60 * 60 * 1000,
        );
        await tx
          .insert(socialAnalyticsSnapshots)
          .values({
            userId: job.userId,
            platform,
            accountHash,
            bucketStart: bucket,
            capturedAt: now,
            sourceType: "official_api",
            metrics,
            policyVersion: ANALYTICS_POLICY_VERSION,
            expiresAt,
          })
          .onConflictDoUpdate({
            target: [
              socialAnalyticsSnapshots.userId,
              socialAnalyticsSnapshots.platform,
              socialAnalyticsSnapshots.accountHash,
              socialAnalyticsSnapshots.bucketStart,
            ],
            set: {
              capturedAt: now,
              metrics,
              policyVersion: ANALYTICS_POLICY_VERSION,
              expiresAt,
            },
          });
      }

      await updateSourceState(
        {
          userId: job.userId,
          platform,
          accountHash,
          status: metricKeys.length ? "collected" : "collected_no_metrics",
          lastAttemptAt: now,
          lastSuccessAt: now,
          nextCollectionAt,
          nextAllowedAt: null,
          failureCount: 0,
          lastFailureCode: null,
          policyVersion: ANALYTICS_POLICY_VERSION,
          updatedAt: now,
        },
        tx,
      );
    },
  );
  if (!persisted) {
    return { status: "consent_or_connection_inactive", platform };
  }
  await writeAudit(
    job.userId,
    platform,
    accountHash,
    metricKeys.length ? "collected" : "collected_no_metrics",
    metricKeys,
  );
  return {
    status: metricKeys.length ? "collected" : "collected_no_metrics",
    platform,
    metricKeys,
  };
}

export async function setSocialAnalyticsConsent(
  userId: string,
  enabled: boolean,
): Promise<void> {
  const now = new Date();
  await db.transaction(async (tx: any) => {
    await tx
      .insert(socialAnalyticsPreferences)
      .values({ userId, collectionEnabled: enabled, updatedAt: now })
      .onConflictDoUpdate({
        target: socialAnalyticsPreferences.userId,
        set: { collectionEnabled: enabled, updatedAt: now },
      });
    if (!enabled) {
      await tx
        .delete(socialAnalyticsSnapshots)
        .where(eq(socialAnalyticsSnapshots.userId, userId));
      await tx
        .delete(socialAnalyticsSources)
        .where(eq(socialAnalyticsSources.userId, userId));
    }
  });
  try {
    await audit({
      category: "user",
      severity: "info",
      action: "social_analytics_collection_consent_changed",
      userId,
      targetType: "social_analytics_preferences",
      details: { enabled },
      success: true,
    });
  } catch (error) {
    logger.warn(
      { err: error instanceof Error ? error.name : "NonError" },
      "Social analytics consent audit write failed",
    );
  }
}

export async function getSocialAnalyticsAgentStatus(userId: string) {
  const [preference] = await db
    .select({
      collectionEnabled: socialAnalyticsPreferences.collectionEnabled,
    })
    .from(socialAnalyticsPreferences)
    .where(eq(socialAnalyticsPreferences.userId, userId))
    .limit(1);
  const accounts = await db
    .select({
      id: socialAccounts.id,
      platform: socialAccounts.platform,
      platformUserId: socialAccounts.platformUserId,
    })
    .from(socialAccounts)
    .where(
      and(eq(socialAccounts.userId, userId), eq(socialAccounts.isActive, true)),
    );
  const states = await db
    .select()
    .from(socialAnalyticsSources)
    .where(eq(socialAnalyticsSources.userId, userId));
  const snapshots = await db
    .select({
      platform: socialAnalyticsSnapshots.platform,
      accountHash: socialAnalyticsSnapshots.accountHash,
      capturedAt: socialAnalyticsSnapshots.capturedAt,
      metrics: socialAnalyticsSnapshots.metrics,
    })
    .from(socialAnalyticsSnapshots)
    .where(eq(socialAnalyticsSnapshots.userId, userId))
    .orderBy(desc(socialAnalyticsSnapshots.capturedAt))
    .limit(200);
  const statesByKey = new Map(
    states.map((state) => [
      sourceKey(state.userId, state.platform, state.accountHash),
      state,
    ]),
  );
  const snapshotsByKey = new Map<
    string,
    Array<{ capturedAt: Date; metrics: Record<string, number> }>
  >();
  for (const snapshot of snapshots) {
    const key = `${canonicalAnalyticsPlatform(snapshot.platform)}\0${snapshot.accountHash}`;
    const rows = snapshotsByKey.get(key) ?? [];
    if (rows.length < 2) {
      rows.push({
        capturedAt: snapshot.capturedAt,
        metrics: snapshot.metrics,
      });
      snapshotsByKey.set(key, rows);
    }
  }

  const platformTotals = new Map<string, number>();
  for (const account of accounts) {
    const platform = canonicalAnalyticsPlatform(account.platform);
    platformTotals.set(platform, (platformTotals.get(platform) ?? 0) + 1);
  }
  const platformCounts = new Map<string, number>();
  const sources = accounts.map((account) => {
    const platform = canonicalAnalyticsPlatform(account.platform);
    const platformIndex = platformCounts.get(platform) ?? 0;
    platformCounts.set(platform, platformIndex + 1);
    const accountHash = hashAnalyticsAccount({
      userId,
      platform: account.platform,
      socialAccountId: account.id,
      platformUserId: account.platformUserId,
    });
    const state = statesByKey.get(sourceKey(userId, platform, accountHash));
    const history =
      snapshotsByKey.get(`${platform}\0${accountHash}`) ?? [];
    const latest = history[0];
    const derived = latest
      ? deriveSnapshotAnalytics(latest, history[1])
      : { audienceGrowthPercent: null, postsPerWeek: null };
    return {
      label: (platformTotals.get(platform) ?? 0) > 1
        ? `${platform} ${platformIndex + 1}`
        : platform,
      platform,
      status:
        state?.status ??
        (platform === "linkedin" ? "not_supported" : "pending"),
      lastAttemptAt: state?.lastAttemptAt ?? null,
      lastSuccessAt: state?.lastSuccessAt ?? null,
      nextCollectionAt: state?.nextCollectionAt ?? null,
      nextAllowedAt: state?.nextAllowedAt ?? null,
      lastFailureCode:
        state?.lastFailureCode ??
        (platform === "linkedin"
          ? "public_aggregate_metrics_unavailable"
          : null),
      metrics: latest?.metrics ?? {},
      audienceGrowthPercent: derived.audienceGrowthPercent,
      postsPerWeek: derived.postsPerWeek,
    };
  });

  return {
    collectionEnabled: preference?.collectionEnabled ?? false,
    retentionDays: SOCIAL_ANALYTICS_RETENTION_DAYS,
    sources,
    additionalSources: {
      rss: "disabled_no_source_policy",
      webMetadata: "disabled_no_source_policy",
    },
  };
}
