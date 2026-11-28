import { syncPlatformData } from "./socialSyncService.js";
import { maxCoreControlTransport } from "./maxcoreControlTransport.js";

const CONNECTED_PLATFORMS = [
  "facebook",
  "instagram",
  "twitter",
  "youtube",
  "tiktok",
  "linkedin",
  "threads",
  "googlebusiness",
] as const;

const MENTION_PLATFORMS = [
  "facebook",
  "instagram",
  "twitter",
  "youtube",
  "tiktok",
  "linkedin",
  "threads",
  "google_business",
] as const;

const PLATFORM_IDS: Record<(typeof CONNECTED_PLATFORMS)[number], string> = {
  facebook: "facebook",
  instagram: "instagram",
  twitter: "x",
  youtube: "youtube",
  tiktok: "tiktok",
  linkedin: "linkedin",
  threads: "threads",
  googlebusiness: "google_business",
};

const ALLOWED_METRICS = new Set([
  "followers",
  "subscribers",
  "following",
  "posts",
  "videos",
  "views",
  "likes",
  "reviews",
  "engagement_rate",
]);

type SocialMetricRecord = {
  platform: string;
  metrics: Record<string, number>;
};

type SocialMentionRecord = {
  platform: string;
  visibility: "public";
  text: string;
  citation: string;
  observed_at: number;
  engagement: Record<string, number>;
};

type ConnectedSocialPayload = {
  schema: 1;
  captured_at: number;
  expires_at: number;
  metrics: SocialMetricRecord[];
  mentions: SocialMentionRecord[];
};

type SourceStatus = {
  platform: string;
  status:
    | "synced"
    | "no_metrics"
    | "not_connected"
    | "not_publicly_available"
    | "failed";
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function canonicalPlatform(platform: string): string {
  return PLATFORM_IDS[platform as keyof typeof PLATFORM_IDS] ?? platform;
}

function cleanMetrics(value: unknown): Record<string, number> {
  if (!isRecord(value)) return {};
  const metrics: Record<string, number> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (
      ALLOWED_METRICS.has(name) &&
      typeof raw === "number" &&
      Number.isFinite(raw) &&
      raw >= 0 &&
      (name !== "engagement_rate" || raw <= 100)
    ) {
      metrics[name] = raw;
    }
  }
  return metrics;
}

function isAllowedMentionUrl(platform: string, rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== "string") return false;
  try {
    const url = new URL(rawUrl);
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const allowedDomains: Record<string, string[]> = {
      facebook: ["facebook.com", "fb.com"],
      instagram: ["instagram.com"],
      x: ["x.com", "twitter.com"],
    };
    const domains = allowedDomains[platform];
    return Boolean(
      domains &&
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      !url.hash &&
      domains.some((domain) => host === domain || host.endsWith(`.${domain}`))
    );
  } catch {
    return false;
  }
}

export function buildConnectedSocialPayload(
  syncResults: Array<{ platform: string; result: unknown }>,
  mentionResult: {
    mentions?: unknown;
    sources?: Array<{ platform: string; status: string; count: number }>;
  },
  nowMs = Date.now(),
): {
  payload: ConnectedSocialPayload;
  metricsStatus: SourceStatus[];
  mentionsStatus: Array<{ platform: string; status: string; count: number }>;
  excludedMentionsUnverified: number;
} {
  const capturedAt = nowMs / 1000;
  const metrics: SocialMetricRecord[] = [];
  const metricsStatus: SourceStatus[] = [];
  for (const { platform, result } of syncResults) {
    const canonical = canonicalPlatform(platform);
    const resultError =
      isRecord(result) && typeof result.error === "string"
        ? result.error
        : null;
    if (!isRecord(result) || resultError) {
      metricsStatus.push({
        platform: canonical,
        status:
          resultError?.toLowerCase().includes("not connected")
            ? "not_connected"
            : resultError?.toLowerCase().includes("public aggregate metrics")
              ? "not_publicly_available"
              : "failed",
      });
      continue;
    }
    if (result.providerReadSucceeded !== true) {
      metricsStatus.push({ platform: canonical, status: "failed" });
      continue;
    }
    const clean = cleanMetrics(result.awarenessMetrics);
    metricsStatus.push({
      platform: canonical,
      status: Object.keys(clean).length ? "synced" : "no_metrics",
    });
    if (Object.keys(clean).length) {
      metrics.push({ platform: canonical, metrics: clean });
    }
  }

  const mentions = Array.isArray(mentionResult.mentions)
    ? mentionResult.mentions.slice(0, 100)
    : [];
  const mentionRows: SocialMentionRecord[] = [];
  let excludedMentionsUnverified = 0;
  for (const raw of mentions) {
    if (!isRecord(raw) || typeof raw.platform !== "string") continue;
    const platform = canonicalPlatform(raw.platform);
    if (!["facebook", "instagram", "x"].includes(platform)) continue;
    if (raw.publicVisibility !== true) {
      excludedMentionsUnverified += 1;
      continue;
    }
    if (!isAllowedMentionUrl(platform, raw.url)) continue;
    const timestamp =
      raw.timestamp instanceof Date
        ? raw.timestamp.getTime() / 1000
        : typeof raw.timestamp === "string" || typeof raw.timestamp === "number"
          ? new Date(raw.timestamp).getTime() / 1000
          : NaN;
    if (!Number.isFinite(timestamp) || timestamp < capturedAt - 7 * 24 * 60 * 60 || timestamp > capturedAt + 5) {
      continue;
    }
    const engagement: Record<string, number> = {};
    if (isRecord(raw.engagement)) {
      for (const name of ["likes", "comments", "shares"]) {
        const value = raw.engagement[name];
        if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
          engagement[name] = value;
        }
      }
    }
    const text = typeof raw.content === "string" ? raw.content.trim().slice(0, 600) : "";
    if (!text) continue;
    mentionRows.push({
      platform,
      visibility: "public",
      text,
      citation: raw.url,
      observed_at: timestamp,
      engagement,
    });
  }

  return {
    payload: {
      schema: 1,
      captured_at: capturedAt,
      expires_at: capturedAt + 3600,
      metrics,
      mentions: mentionRows,
    },
    metricsStatus,
    excludedMentionsUnverified,
    mentionsStatus: (mentionResult.sources ?? []).map((source) => ({
      platform: canonicalPlatform(source.platform),
      status: source.status,
      count: source.count,
    })),
  };
}

async function runPlatformSyncs(
  userId: string,
  sync: typeof syncPlatformData,
): Promise<Array<{ platform: string; result: unknown }>> {
  const results: Array<{ platform: string; result: unknown }> = [];
  for (let index = 0; index < CONNECTED_PLATFORMS.length; index += 3) {
    const batch = CONNECTED_PLATFORMS.slice(index, index + 3);
    const batchResults = await Promise.all(
      batch.map(async (platform) => {
        try {
          const result = await sync(userId, platform, { persistProfile: false });
          return { platform, result: result[platform] };
        } catch {
          return { platform, result: { error: "sync failed" } };
        }
      }),
    );
    results.push(...batchResults);
  }
  return results;
}

export async function refreshConnectedSocialAwareness(
  userId: string,
  dependencies: {
    sync?: typeof syncPlatformData;
    getPublicMentions?: (userId: string) => Promise<{
      mentions?: unknown;
      sources?: Array<{ platform: string; status: string; count: number }>;
    }>;
    write?: typeof maxCoreControlTransport.request;
    nowMs?: number;
  } = {},
) {
  if (!userId) throw new Error("Authenticated admin user is required");
  const sync = dependencies.sync ?? syncPlatformData;
  const syncResults = await runPlatformSyncs(userId, sync);
  let mentionResult: {
    mentions: unknown;
    sources: Array<{ platform: string; status: string; count: number }>;
  } = {
    mentions: [],
    sources: MENTION_PLATFORMS.map((platform) => ({
      platform,
      status: ["facebook", "instagram", "twitter"].includes(platform)
        ? "visibility_unverified"
        : "unsupported",
      count: 0,
    })),
  };
  if (dependencies.getPublicMentions) {
    try {
      const publicResult = await dependencies.getPublicMentions(userId);
      mentionResult = {
        mentions: publicResult.mentions ?? [],
        sources: publicResult.sources ?? [],
      };
    } catch {
      mentionResult = {
        mentions: [],
        sources: MENTION_PLATFORMS.map((platform) => ({
          platform,
          status: ["facebook", "instagram", "twitter"].includes(platform)
            ? "failed"
            : "unsupported",
          count: 0,
        })),
      };
    }
  }
  const built = buildConnectedSocialPayload(
    syncResults,
    mentionResult,
    dependencies.nowMs,
  );
  const write =
    dependencies.write ?? maxCoreControlTransport.request.bind(maxCoreControlTransport);
  const receipt = await write("/api/awareness/unified/admin/connected-social", {
    method: "POST",
    authScope: "admin",
    timeoutMs: 10_000,
    body: built.payload,
  });
  return {
    success: true,
    metricsStatus: built.metricsStatus,
    mentionsStatus: built.mentionsStatus,
    ingested: {
      metricPlatforms: built.payload.metrics.length,
      mentions: built.payload.mentions.length,
      excludedMentionsUnverified: built.excludedMentionsUnverified,
      visibilityPolicy: "explicit-public-confirmation-required",
      expiresAt: built.payload.expires_at,
    },
    maxCore: receipt,
  };
}
