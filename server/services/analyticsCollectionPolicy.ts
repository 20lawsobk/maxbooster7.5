export type AnalyticsSourceKind =
  | "official_api"
  | "rss_feed"
  | "web_metadata";

export interface AnalyticsSourcePolicyInput {
  kind: AnalyticsSourceKind;
  registered: boolean;
  collectionConsent: boolean;
  userAuthorized?: boolean;
  requiresLogin?: boolean;
  publicData?: boolean;
  robotsAllowed?: boolean;
  termsAllowed?: boolean;
  privateData?: boolean;
  rateLimited?: boolean;
}

export type AnalyticsPolicyDecision =
  | { allowed: true }
  | {
      allowed: false;
      disposition: "deny" | "defer";
      reason:
        | "source_not_registered"
        | "collection_not_consented"
        | "api_access_not_authorized"
        | "login_required"
        | "data_not_public"
        | "robots_denied_or_unknown"
        | "terms_denied_or_unknown"
        | "private_data"
        | "rate_limited";
    };

export const ANALYTICS_POLICY_VERSION = 1;

export function evaluateAnalyticsSourcePolicy(
  source: AnalyticsSourcePolicyInput,
): AnalyticsPolicyDecision {
  if (!source.registered) {
    return { allowed: false, disposition: "deny", reason: "source_not_registered" };
  }
  if (!source.collectionConsent) {
    return { allowed: false, disposition: "deny", reason: "collection_not_consented" };
  }
  if (source.privateData) {
    return { allowed: false, disposition: "deny", reason: "private_data" };
  }
  if (source.rateLimited) {
    return { allowed: false, disposition: "defer", reason: "rate_limited" };
  }

  if (source.kind === "official_api") {
    return source.userAuthorized
      ? { allowed: true }
      : {
          allowed: false,
          disposition: "deny",
          reason: "api_access_not_authorized",
        };
  }

  if (source.requiresLogin !== false) {
    return { allowed: false, disposition: "deny", reason: "login_required" };
  }
  if (source.publicData !== true) {
    return { allowed: false, disposition: "deny", reason: "data_not_public" };
  }
  if (source.robotsAllowed !== true) {
    return {
      allowed: false,
      disposition: "deny",
      reason: "robots_denied_or_unknown",
    };
  }
  if (source.termsAllowed !== true) {
    return {
      allowed: false,
      disposition: "deny",
      reason: "terms_denied_or_unknown",
    };
  }
  return { allowed: true };
}

export const ANALYTICS_METRIC_KEYS = [
  "followers",
  "following",
  "subscribers",
  "posts",
  "views",
  "videos",
  "likes",
  "comments",
  "shares",
  "reviews",
] as const;

export type AnalyticsMetricKey = (typeof ANALYTICS_METRIC_KEYS)[number];

export function normalizeAnalyticsMetrics(
  input: Record<string, unknown>,
): Partial<Record<AnalyticsMetricKey, number>> {
  const normalized: Partial<Record<AnalyticsMetricKey, number>> = {};
  for (const key of ANALYTICS_METRIC_KEYS) {
    const value = input[key];
    if (
      typeof value === "number" &&
      Number.isFinite(value) &&
      value >= 0 &&
      value <= 1_000_000_000_000_000_000
    ) {
      normalized[key] = value;
    }
  }
  return normalized;
}

export function collectionIntervalMs(audienceSize: number): number {
  if (audienceSize >= 1_000_000) return 12 * 60 * 60 * 1000;
  if (audienceSize >= 10_000) return 24 * 60 * 60 * 1000;
  return 48 * 60 * 60 * 1000;
}

export function deriveSnapshotAnalytics(
  current: { capturedAt: Date; metrics: Record<string, number> },
  previous?: { capturedAt: Date; metrics: Record<string, number> },
): { audienceGrowthPercent: number | null; postsPerWeek: number | null } {
  if (!previous) {
    return { audienceGrowthPercent: null, postsPerWeek: null };
  }
  const elapsedMs = current.capturedAt.getTime() - previous.capturedAt.getTime();
  if (elapsedMs <= 0) {
    return { audienceGrowthPercent: null, postsPerWeek: null };
  }

  const currentAudience =
    current.metrics.followers ?? current.metrics.subscribers;
  const previousAudience =
    previous.metrics.followers ?? previous.metrics.subscribers;
  const audienceGrowthPercent =
    currentAudience !== undefined &&
    previousAudience !== undefined &&
    previousAudience > 0
      ? ((currentAudience - previousAudience) / previousAudience) * 100
      : null;

  const currentPosts = current.metrics.posts;
  const previousPosts = previous.metrics.posts;
  const postsPerWeek =
    currentPosts !== undefined && previousPosts !== undefined
      ? ((currentPosts - previousPosts) * 7 * 24 * 60 * 60 * 1000) / elapsedMs
      : null;

  return {
    audienceGrowthPercent:
      audienceGrowthPercent !== null && Number.isFinite(audienceGrowthPercent)
        ? audienceGrowthPercent
        : null,
    postsPerWeek:
      postsPerWeek !== null && Number.isFinite(postsPerWeek) && postsPerWeek >= 0
        ? postsPerWeek
        : null,
  };
}
