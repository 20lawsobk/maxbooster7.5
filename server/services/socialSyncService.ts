// @ts-nocheck
import { db } from "../db";
import { socialAccounts, posts } from "@shared/schema";
import { eq, and, isNotNull, desc, inArray } from "drizzle-orm";
import { logger } from "../logger";

// ── Timeout-guarded fetch: adds a 15s default signal so no outbound HTTP call
// can hold the event loop indefinitely.  Per-call signal overrides this default.
const timedFetch = (
  url: string | URL | Request,
  init: RequestInit = {},
): Promise<Response> =>
  fetch(url, { signal: AbortSignal.timeout(15_000), ...init });

let metricFetchQueue: Promise<void> = Promise.resolve();
let nextMetricFetchAt = 0;

async function waitForMetricFetchSlot(intervalMs: number): Promise<void> {
  let release!: () => void;
  const previous = metricFetchQueue;
  metricFetchQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    const waitMs = Math.max(0, nextMetricFetchAt - Date.now());
    if (waitMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
    }
    nextMetricFetchAt = Date.now() + intervalMs;
  } finally {
    release();
  }
}

function officialMetricsHostAllowed(platform: string, rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const hosts: Record<string, string[]> = {
    facebook: ["graph.facebook.com"],
    instagram: ["graph.facebook.com"],
    twitter: ["api.twitter.com", "api.x.com"],
    x: ["api.twitter.com", "api.x.com"],
    youtube: ["www.googleapis.com"],
    tiktok: ["open.tiktokapis.com"],
    threads: ["graph.threads.net"],
    googlebusiness: [
      "mybusinessaccountmanagement.googleapis.com",
      "mybusiness.googleapis.com",
    ],
    google_business: [
      "mybusinessaccountmanagement.googleapis.com",
      "mybusiness.googleapis.com",
    ],
  };
  return (
    parsed.protocol === "https:" &&
    parsed.port === "" &&
    !parsed.username &&
    !parsed.password &&
    !parsed.hash &&
    hosts[platform]?.includes(parsed.hostname) === true
  );
}

function parseRetryAfter(response: Response): number | undefined {
  const value = response.headers.get("retry-after");
  if (!value) return undefined;
  const maxDelayMs = 365 * 24 * 60 * 60 * 1000;
  if (/^\d+$/.test(value.trim())) {
    const seconds = Number(value.trim());
    return Number.isFinite(seconds)
      ? Math.min(seconds * 1000, maxDelayMs)
      : undefined;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? Math.min(Math.max(0, timestamp - Date.now()), maxDelayMs)
    : undefined;
}

// ─── Token refresh helpers ────────────────────────────────────────────────────

import { decryptSocialCredential, encryptSocialCredential } from "./socialCredentialCodec.js";

interface TokenRefreshResult {
  accessToken: string;
  expiresAt: Date | null;
  refreshToken?: string;
}

async function refreshOAuth2Token(
  tokenUrl: string,
  clientId: string,
  clientSecret: string,
  refreshToken: string,
  extraParams: Record<string, string> = {},
): Promise<TokenRefreshResult | null> {
  try {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
      ...extraParams,
    });
    const res = await timedFetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const data = await res.json();
    if (!data?.access_token) {
      logger.warn("[TokenRefresh] Provider did not return a refreshed token");
      return null;
    }
    const expiresAt = data?.expires_in
      ? new Date(Date.now() + data?.expires_in * 1000)
      : null;
    return {
      accessToken: data.access_token,
      expiresAt,
      refreshToken: data.refresh_token || refreshToken,
    };
  } catch (err) {
    logger.warn(
      { errorType: err instanceof Error ? err.name : "unknown" },
      "[TokenRefresh] OAuth refresh request failed",
    );
    return null;
  }
}

/**
 * Returns a valid access token for the given social account connection,
 * refreshing it first if expired. Updates the DB when a new token is issued.
 */
async function getValidAccessToken(connection: {
  id: string;
  userId: string;
  platform: string;
  accessToken: string | null;
  refreshToken: string | null;
  tokenExpiresAt: Date | null;
}): Promise<string | null> {
  connection = { ...connection,
    accessToken: decryptSocialCredential(connection.accessToken, `${connection.userId}:${connection.platform}:access`),
    refreshToken: decryptSocialCredential(connection.refreshToken, `${connection.userId}:${connection.platform}:refresh`),
  };
  const token = connection?.accessToken;
  if (!token) return null;

  // If no expiry stored, assume the token is still valid
  const expiry = connection?.tokenExpiresAt
    ? new Date(connection?.tokenExpiresAt).getTime()
    : null;
  const isExpired = expiry !== null && expiry < Date.now() + 60_000; // refresh 60s before expiry

  if (!isExpired) return token;

  const p = connection.platform;
  // Facebook, Instagram, and Threads refresh using the existing access token
  // (fb_exchange_token / th_refresh_token) and do not issue a separate refresh_token.
  const refreshesWithAccessToken =
    p === "facebook" || p === "instagram" || p === "threads";

  if (!connection?.refreshToken && !refreshesWithAccessToken) {
    logger.warn(
      `[TokenRefresh] ${connection?.platform}: token expired but no refresh_token stored`,
    );
    return token; // return the expired token; the API call will fail and we'll log it
  }

  logger.info(
    `[TokenRefresh] ${connection.platform}: access token expired — refreshing`,
  );

  let refreshed: TokenRefreshResult | null = null;

  if (p === "youtube") {
    refreshed = await refreshOAuth2Token(
      "https://oauth2.googleapis.com/token",
      process.env.YOUTUBE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || "",
      process.env.YOUTUBE_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET || "",
      connection.refreshToken!,
    );
  } else if (p === "googlebusiness") {
    refreshed = await refreshOAuth2Token(
      "https://oauth2.googleapis.com/token",
      process.env.GOOGLE_BUSINESS_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || "",
      process.env.GOOGLE_BUSINESS_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET || "",
      connection.refreshToken!,
    );
  } else if (p === "twitter") {
    const clientId =
      process.env.TWITTER_CLIENT_ID || process.env.TWITTER_API_KEY || "";
    const clientSecret =
      process.env.TWITTER_CLIENT_SECRET || process.env.TWITTER_API_SECRET || "";
    // Twitter OAuth2 uses Basic auth for refresh
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString(
      "base64",
    );
    try {
      const res = await timedFetch("https://api.x.com/2/oauth2/token", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${basicAuth}`,
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: connection.refreshToken!,
          client_id: clientId,
        }).toString(),
      });
      const data = await res.json();
      if (data.access_token) {
        refreshed = {
          accessToken: data.access_token,
          expiresAt: data.expires_in
            ? new Date(Date.now() + data.expires_in * 1000)
            : null,
          refreshToken: data.refresh_token || connection.refreshToken!,
        };
      } else {
        logger.warn("[TokenRefresh] X provider did not return a refreshed token");
      }
    } catch (err) {
      logger.warn(
        { errorType: err instanceof Error ? err.name : "unknown" },
        "[TokenRefresh] X refresh failed",
      );
    }
  } else if (p === "tiktok" || p === "tiktok_sandbox") {
    const isSandbox = process.env.TIKTOK_ENV === "sandbox" || p === "tiktok_sandbox";
    const clientKey = isSandbox
      ? process.env.TIKTOK_SANDBOX_CLIENT_KEY || process.env.TIKTOK_CLIENT_KEY || ""
      : process.env.TIKTOK_PROD_CLIENT_KEY || process.env.TIKTOK_CLIENT_KEY || "";
    const clientSecret = isSandbox
      ? process.env.TIKTOK_SANDBOX_CLIENT_SECRET || process.env.TIKTOK_CLIENT_SECRET || ""
      : process.env.TIKTOK_PROD_CLIENT_SECRET || process.env.TIKTOK_CLIENT_SECRET || "";
    try {
      // TikTok requires `client_key` (not `client_id`) on /v2/oauth/token/.
      const res = await timedFetch("https://open.tiktokapis.com/v2/oauth/token/", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Cache-Control": "no-cache",
        },
        body: new URLSearchParams({
          client_key: clientKey,
          client_secret: clientSecret,
          grant_type: "refresh_token",
          refresh_token: connection.refreshToken!,
        }).toString(),
      });
      const data = await res.json();
      if (data?.access_token) {
        refreshed = {
          accessToken: data.access_token,
          expiresAt: data.expires_in
            ? new Date(Date.now() + data.expires_in * 1000)
            : null,
          refreshToken: data.refresh_token || connection.refreshToken!,
        };
      } else {
        logger.warn("[TokenRefresh] TikTok provider did not return a refreshed token");
      }
    } catch (err) {
      logger.warn(
        { errorType: err instanceof Error ? err.name : "unknown" },
        "[TokenRefresh] TikTok refresh failed",
      );
    }
  } else if (p === "linkedin") {
    refreshed = await refreshOAuth2Token(
      "https://www.linkedin.com/oauth/v2/accessToken",
      process.env.LINKEDIN_CLIENT_ID || "",
      process.env.LINKEDIN_CLIENT_SECRET || "",
      connection.refreshToken!,
    );
  } else if (p === "threads") {
    // Threads refreshes long-lived tokens using the existing access token.
    try {
      const res = await timedFetch(
        `https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=${encodeURIComponent(token)}`,
      );
      const data = await res.json();
      if (data.access_token) {
        refreshed = {
          accessToken: data.access_token,
          expiresAt: data.expires_in
            ? new Date(Date.now() + data.expires_in * 1000)
            : null,
        };
      } else {
        logger.warn("[TokenRefresh] Threads provider did not return a refreshed token");
      }
    } catch (err) {
      logger.warn(
        { errorType: err instanceof Error ? err.name : "unknown" },
        "[TokenRefresh] Threads refresh failed",
      );
    }
  } else if (p === "facebook" || p === "instagram") {
    // Facebook long-lived token exchange
    try {
      const appId =
        process.env.FACEBOOK_APP_ID || process.env.INSTAGRAM_APP_ID || "";
      const appSecret =
        process.env.FACEBOOK_APP_SECRET ||
        process.env.INSTAGRAM_APP_SECRET ||
        "";
      const res = await timedFetch(
        `https://graph.facebook.com/oauth/access_token?grant_type=fb_exchange_token&client_id=${appId}&client_secret=${appSecret}&fb_exchange_token=${token}`,
      );
      const data = await res.json();
      if (data.access_token) {
        refreshed = {
          accessToken: data.access_token,
          expiresAt: data.expires_in
            ? new Date(Date.now() + data.expires_in * 1000)
            : null,
        };
      } else {
        logger.warn("[TokenRefresh] Meta provider did not return a refreshed token");
      }
    } catch (err) {
      logger.warn(
        { errorType: err instanceof Error ? err.name : "unknown" },
        "[TokenRefresh] Meta refresh failed",
      );
    }
  }

  if (!refreshed) {
    // Refresh failed — mark the connection as needing reconnection so the UI can prompt the user
    try {
      const currentMeta =
        ((
          await db
            .select({ metadata: socialAccounts.metadata })
            .from(socialAccounts)
            .where(eq(socialAccounts.id, connection.id))
            .limit(1)
        )[0].metadata as Record<string, any>) || {};
      await db
        .update(socialAccounts)
        .set({
          metadata: {
            ...currentMeta,
            needsReconnect: true,
            tokenRefreshFailedAt: new Date().toISOString(),
          },
        })
        .where(eq(socialAccounts.id, connection.id));
    } catch (metaErr) {
      logger.debug(
        {
          errorType: metaErr instanceof Error ? metaErr.name : "unknown",
        },
        "[TokenRefresh] Could not persist reconnect status",
      );
    }
    return token; // fall back to expired token (API call will fail and log the error)
  }

  // Persist the new token and clear any needsReconnect flag
  await db
    .update(socialAccounts)
    .set({
      accessToken: encryptSocialCredential(refreshed.accessToken, `${connection.userId}:${connection.platform}:access`),
      tokenExpiresAt: refreshed.expiresAt,
      ...(refreshed.refreshToken
        ? { refreshToken: encryptSocialCredential(refreshed.refreshToken, `${connection.userId}:${connection.platform}:refresh`) }
        : {}),
    })
    .where(eq(socialAccounts.id, connection.id));

  logger.info(
    `[TokenRefresh] ${p}: token refreshed successfully, expires ${refreshed.expiresAt?.toISOString() ?? "unknown"}`,
  );
  return refreshed.accessToken;
}

interface SyncResult {
  username: string;
  followerCount: number;
  engagementRate: number;
  profileUrl: string;
  platformUserId: string;
  metadata: Record<string, any>;
  providerReadSucceeded: boolean;
  awarenessMetrics: Record<string, number>;
}

interface AwarenessMetricSyncResult {
  providerReadSucceeded: boolean;
  awarenessMetrics: Record<string, number>;
  providerStatus?: number;
  retryAfterMs?: number;
}

/**
 * Compute engagement rate from the last 30 published posts for a platform.
 * engagementRate = avg((likes + comments + shares) / followers) * 100
 */
async function calcEngagementRate(
  userId: string,
  platform: string,
  followers: number,
): Promise<number> {
  if (followers === 0) return 0;
  try {
    // First try posts with publishedAt set (actually published)
    let recentPosts = await db
      .select()
      .from(posts)
      .where(
        and(
          eq(posts.userId, userId),
          eq(posts.platform, platform),
          isNotNull(posts.publishedAt),
        ),
      )
      .orderBy(desc(posts.createdAt))
      .limit(30);

    // Fallback: also include posts with status='published' or 'completed'
    if (!recentPosts?.length) {
      recentPosts = await db
        .select()
        .from(posts)
        .where(
          and(
            eq(posts.userId, userId),
            eq(posts.platform, platform),
            inArray(posts.status, ["published", "completed"]),
          ),
        )
        .orderBy(desc(posts.createdAt))
        .limit(30);
    }

    if (!recentPosts?.length) return 0;

    let totalInteractions = 0;
    let counted = 0;
    for (const post of recentPosts) {
      const eng = post?.engagement as Record<string, unknown>;
      if (!eng) continue;
      const interactions =
        (eng?.likes || 0) + (eng?.comments || 0) + (eng?.shares || 0);
      totalInteractions += interactions;
      counted++;
    }
    if (counted === 0) return 0;
    const avgInteractions = totalInteractions / (counted || 1);
    return Math.min(
      Math.round((avgInteractions / followers) * 10000) / 100,
      100,
    );
  } catch {
    return 0;
  }
}

export async function syncPlatformData(
  userId: string,
  platform: string,
  options: {
    persistProfile?: boolean;
    socialAccountId?: string;
    requestIntervalMs?: number;
    consentCheck?: () => Promise<boolean>;
  } = {},
): Promise<Record<string, SyncResult | AwarenessMetricSyncResult | { error: string }>> {
  const persistProfile = options.persistProfile !== false;
  const normalizedInput = String(platform || "").trim().toLowerCase();
  const canonicalPlatform =
    normalizedInput === "x"
      ? "twitter"
      : normalizedInput === "google_business" || normalizedInput === "google-business"
        ? "googlebusiness"
        : normalizedInput;
  const platformsToSync =
    canonicalPlatform === "meta" ? ["facebook", "instagram"] : [canonicalPlatform];
  const results: Record<string, SyncResult | AwarenessMetricSyncResult | { error: string }> = {};

  for (const p of platformsToSync) {
    if (p === "linkedin" && !persistProfile) {
      results[p] = { error: "Public aggregate metrics are unavailable from this connector" };
      continue;
    }
    const accountSelection = persistProfile
      ? db.select()
      : db.select({
          id: socialAccounts.id,
          userId: socialAccounts.userId,
          platform: socialAccounts.platform,
          accessToken: socialAccounts.accessToken,
          refreshToken: socialAccounts.refreshToken,
          tokenExpiresAt: socialAccounts.tokenExpiresAt,
          platformUserId: socialAccounts.platformUserId,
        });
    const [connection] = await accountSelection
      .from(socialAccounts)
      .where(
        and(
          eq(socialAccounts.userId, userId),
          eq(socialAccounts.platform, p),
          eq(socialAccounts.isActive, true),
          ...(options.socialAccountId
            ? [eq(socialAccounts.id, options.socialAccountId)]
            : []),
        ),
      )
      .limit(1);

    if (!connection || !connection?.accessToken) {
      results[p] = { error: "Not connected or no access token" };
      continue;
    }

    // Get a valid (refreshed if needed) access token before making any API calls
    const accessToken = await getValidAccessToken(connection);
    if (!accessToken) {
      results[p] = { error: "Could not obtain valid access token" };
      continue;
    }

    let syncedFollowerCount = connection?.followerCount || 0;
    let syncedProfileUrl = connection?.profileUrl || "";
    let syncedPlatformUserId = connection?.platformUserId || "";
    let syncedMetadata: Record<string, any> =
      (connection?.metadata as Record<string, any>) || {};
    let syncedUsername = connection?.username || "";
    let providerReadSucceeded = false;
    let providerStatus: number | undefined;
    let retryAfterMs: number | undefined;
    let stopProviderRequests = false;
    const awarenessMetrics: Record<string, number> = {};
    const providerFetch = async (
      url: string | URL | Request,
      init: RequestInit = {},
    ): Promise<Response> => {
      const urlString =
        typeof url === "string" || url instanceof URL ? String(url) : url.url;
      if (!persistProfile) {
        if (stopProviderRequests) {
          throw new Error("social_metrics_provider_request_stopped");
        }
        if (options.consentCheck && !(await options.consentCheck())) {
          stopProviderRequests = true;
          throw new Error("social_metrics_collection_consent_revoked");
        }
        if (!officialMetricsHostAllowed(p, urlString)) {
          throw new Error("social_metrics_provider_host_not_allowed");
        }
        if (options.requestIntervalMs && options.requestIntervalMs > 0) {
          await waitForMetricFetchSlot(options.requestIntervalMs);
        }
      }
      const response = await timedFetch(url, {
        ...init,
        ...(!persistProfile ? { redirect: "error" as RequestRedirect } : {}),
      });
      if (!persistProfile && response.status >= 400) {
        providerStatus = response.status;
        if (response.status === 429) {
          retryAfterMs = parseRetryAfter(response);
        }
        if (
          [401, 403, 429].includes(response.status) ||
          response.status >= 500
        ) {
          stopProviderRequests = true;
        }
      }
      return response;
    };

    try {
      if (p === "facebook") {
        if (persistProfile) {
          const userRes = await timedFetch(
            "https://graph.facebook.com/me?fields=id,name,picture",
            { headers: { Authorization: `Bearer ${accessToken}` } },
          );
          const userData = await userRes?.json();
          if (userData?.error) {
            logger.warn("[SocialSync] Facebook profile read failed");
          }
          providerReadSucceeded = userRes.ok && !!userData?.id && !userData?.error;
          syncedUsername = userData?.name || syncedUsername;
          syncedPlatformUserId = userData?.id || syncedPlatformUserId;
          if (userData?.id) syncedProfileUrl = `https://www.facebook.com/${userData.id}`;
          syncedMetadata = {
            ...syncedMetadata,
            picture: userData.picture?.data?.url,
          };
        }

        // Step 2: fetch managed pages and sum their fan/follower counts
        const pagesRes = await providerFetch(
          `https://graph.facebook.com/me/accounts?fields=${persistProfile ? "id,name,fan_count,followers_count" : "fan_count,followers_count&limit=100"}`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );
        const pagesData = await pagesRes?.json();
        if (pagesRes.ok && !pagesData?.error && Array.isArray(pagesData?.data) && pagesData.data.length > 0) {
          const followerCounts = pagesData.data
            .map((page: Record<string, unknown>) =>
              Number(page?.followers_count ?? page?.fan_count),
            )
            .filter((count: number) => Number.isFinite(count) && count >= 0);
          // Sum all managed page followers
          if (
            followerCounts.length > 0 &&
            (persistProfile || !pagesData?.paging?.next)
          ) {
            const totalPageFollowers = followerCounts.reduce(
              (sum: number, count: number) => sum + count,
              0,
            );
            syncedFollowerCount = totalPageFollowers;
            awarenessMetrics.followers = totalPageFollowers;
            providerReadSucceeded = true;
          }
          if (persistProfile && pagesData.data[0]?.id) {
            const primaryPage = pagesData.data[0];
            syncedProfileUrl = `https://www.facebook.com/${primaryPage.id}`;
            syncedMetadata = {
              ...syncedMetadata,
              pages: pagesData.data.map((pg: Record<string, unknown>) => ({
                id: pg.id,
                name: pg.name,
                followers: pg.followers_count || pg?.fan_count || 0,
              })),
            };
          }
        }
      } else if (p === "instagram") {
        // Fetch Instagram Business account via the Facebook Graph API
        const pagesRes = await providerFetch(
          `https://graph.facebook.com/me/accounts?fields=id,access_token${persistProfile ? ",name" : ""}${persistProfile ? "" : "&limit=3"}`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );
        const pagesData = await pagesRes?.json();

        if (
          pagesRes.ok &&
          Array.isArray(pagesData?.data) &&
          pagesData.data.length > 0 &&
          (persistProfile || !pagesData?.paging?.next)
        ) {
          let bestIgAccount: Record<string, unknown> | null = null;
          let bestFollowers = 0;

          // Check all pages for linked Instagram Business accounts
          for (const page of (pagesData?.data ?? []).slice(0, persistProfile ? 100 : 3)) {
            const pageToken = page?.access_token;
            if (typeof page?.id !== "string" || !pageToken) continue;
            const igAccountRes = await providerFetch(
              `https://graph.facebook.com/${encodeURIComponent(page.id)}?fields=instagram_business_account`,
              { headers: { Authorization: `Bearer ${pageToken}` } },
            );
            const igAccountData = await igAccountRes?.json();
            if (!igAccountRes.ok || !igAccountData?.instagram_business_account) continue;

            const igId = igAccountData?.instagram_business_account.id;
            if (typeof igId !== "string" || !igId) continue;
            const igUserRes = await providerFetch(
              `https://graph.facebook.com/${encodeURIComponent(igId)}?fields=${persistProfile ? "username,followers_count,media_count,profile_picture_url" : "followers_count,media_count"}`,
              { headers: { Authorization: `Bearer ${pageToken}` } },
            );
            const igUserData = await igUserRes?.json();
            if (
              !igUserRes.ok ||
              typeof igUserData?.followers_count !== "number" ||
              (persistProfile && !igUserData?.username)
            ) continue;
            const followers = igUserData?.followers_count || 0;

            if (followers >= bestFollowers) {
              bestFollowers = followers;
              bestIgAccount = {
                ...(persistProfile ? { id: igId } : {}),
                ...(persistProfile ? { username: igUserData.username } : {}),
                followers_count: followers,
                media_count: igUserData.media_count || 0,
                ...(persistProfile
                  ? { profile_picture_url: igUserData.profile_picture_url }
                  : {}),
              };
            }
          }

          if (bestIgAccount && (persistProfile || !pagesData?.paging?.next)) {
            providerReadSucceeded = true;
            if (persistProfile) syncedUsername = bestIgAccount?.username || syncedUsername;
            syncedFollowerCount = bestIgAccount?.followers_count;
            awarenessMetrics.followers = Number(bestIgAccount.followers_count) || 0;
            awarenessMetrics.posts = Number(bestIgAccount.media_count) || 0;
            if (persistProfile) {
              syncedPlatformUserId = bestIgAccount?.id;
              syncedProfileUrl = `https://www.instagram.com/${bestIgAccount.username}`;
              syncedMetadata = {
                ...syncedMetadata,
                mediaCount: bestIgAccount.media_count,
                profilePictureUrl: bestIgAccount.profile_picture_url,
              };
            }
          }
        } else {
          logger.warn(`[SocialSync] Instagram: no linked Facebook pages found`);
        }
      } else if (p === "twitter" || p === "x") {
        const userRes = await providerFetch(
          `https://api.x.com/2/users/me?user.fields=${persistProfile ? "public_metrics,profile_image_url,description" : "public_metrics"}`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );
        const userData = await userRes?.json();
        if (userRes.ok && userData?.data?.public_metrics) {
          providerReadSucceeded = true;
          if (persistProfile) syncedUsername = userData?.data.username || syncedUsername;
          syncedFollowerCount =
            userData?.data.public_metrics?.followers_count || 0;
          awarenessMetrics.followers = Number(userData?.data.public_metrics?.followers_count) || 0;
          awarenessMetrics.following = Number(userData?.data.public_metrics?.following_count) || 0;
          awarenessMetrics.posts = Number(userData?.data.public_metrics?.tweet_count) || 0;
          if (persistProfile) {
            syncedPlatformUserId = userData?.data.id || syncedPlatformUserId;
            syncedProfileUrl = `https://x.com/${userData.data.username}`;
            syncedMetadata = {
              ...syncedMetadata,
              followingCount: userData.data.public_metrics?.following_count || 0,
              tweetCount: userData.data.public_metrics?.tweet_count || 0,
              listedCount: userData.data.public_metrics?.listed_count || 0,
              profileImageUrl: userData.data.profile_image_url,
            };
          }
        } else {
          const isAuthError =
            userData?.status === 401 || userData?.title === "Unauthorized";
          logger.warn("[SocialSync] Twitter metrics read failed");
          if (isAuthError)
            syncedMetadata = {
              ...syncedMetadata,
              needsReconnect: true,
              tokenRefreshFailedAt: new Date().toISOString(),
            };
        }
      } else if (p === "youtube") {
        const userRes = await providerFetch(
          `https://www.googleapis.com/youtube/v3/channels?part=${persistProfile ? "snippet,statistics" : "statistics"}&mine=true`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );
        const userData = await userRes?.json();
        const channel = userData?.items?.[0];
        if (userRes.ok && channel?.statistics) {
          providerReadSucceeded = true;
          if (persistProfile) syncedUsername = channel?.snippet?.title || syncedUsername;
          syncedFollowerCount = parseInt(
            channel?.statistics?.subscriberCount || "0",
            10,
          );
          awarenessMetrics.subscribers = Number(syncedFollowerCount) || 0;
          awarenessMetrics.views = parseInt(channel?.statistics?.viewCount || "0", 10) || 0;
          awarenessMetrics.videos = parseInt(channel?.statistics?.videoCount || "0", 10) || 0;
          if (persistProfile) {
            syncedPlatformUserId = channel?.id || syncedPlatformUserId;
            syncedProfileUrl = `https://www.youtube.com/channel/${channel.id}`;
            syncedMetadata = {
              ...syncedMetadata,
              viewCount: parseInt(channel?.statistics?.viewCount || "0", 10),
              videoCount: parseInt(channel?.statistics?.videoCount || "0", 10),
              customUrl: channel.snippet?.customUrl,
              thumbnailUrl: channel.snippet?.thumbnails?.default?.url,
            };
          }
        } else {
          logger.warn("[SocialSync] YouTube metrics read failed");
        }
      } else if (p === "tiktok" || p === "tiktok_sandbox") {
        let userRes = await providerFetch(
          `https://open.tiktokapis.com/v2/user/info/?fields=${persistProfile ? "open_id,union_id,avatar_url,display_name,follower_count,following_count,likes_count,video_count" : "follower_count,following_count,likes_count,video_count"}`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );
        let userData = await userRes?.json();
        let tiktokData = userData?.data?.user;
        // If user.info.stats scope wasn't granted, fall back to user.info.basic
        // fields during profile sync so display_name and open_id still sync.
        if (persistProfile && (!userRes.ok || !tiktokData) && userData?.error?.code === "scope_not_authorized") {
          userRes = await providerFetch(
            "https://open.tiktokapis.com/v2/user/info/?fields=open_id,union_id,avatar_url,display_name",
            { headers: { Authorization: `Bearer ${accessToken}` } },
          );
          userData = await userRes?.json();
          tiktokData = userData?.data?.user;
        }
        if (userRes.ok && tiktokData && (persistProfile || typeof tiktokData?.follower_count === "number")) {
          providerReadSucceeded = true;
          if (persistProfile) syncedUsername = tiktokData?.display_name || syncedUsername;
          if (typeof tiktokData?.follower_count === "number") {
            syncedFollowerCount = tiktokData.follower_count;
            awarenessMetrics.followers = Number(tiktokData.follower_count) || 0;
          }
          if (typeof tiktokData?.following_count === "number") {
            awarenessMetrics.following = Number(tiktokData.following_count) || 0;
          }
          if (typeof tiktokData?.likes_count === "number") {
            awarenessMetrics.likes = Number(tiktokData.likes_count) || 0;
          }
          if (typeof tiktokData?.video_count === "number") {
            awarenessMetrics.videos = Number(tiktokData.video_count) || 0;
          }
          if (persistProfile) {
            syncedPlatformUserId = tiktokData?.open_id || syncedPlatformUserId;
            syncedMetadata = {
              ...syncedMetadata,
              avatarUrl: tiktokData?.avatar_url || syncedMetadata.avatarUrl || "",
              ...(typeof tiktokData?.following_count === "number" ? { followingCount: tiktokData.following_count } : {}),
              ...(typeof tiktokData?.likes_count === "number" ? { likesCount: tiktokData.likes_count } : {}),
              ...(typeof tiktokData?.video_count === "number" ? { videoCount: tiktokData.video_count } : {}),
            };
          }
        } else {
          const errCode = userData?.error?.code;
          logger.warn("[SocialSync] TikTok metrics read failed");
          if (
            errCode === "access_token_invalid" ||
            errCode === "token_expired"
          ) {
            syncedMetadata = {
              ...syncedMetadata,
              needsReconnect: true,
              tokenRefreshFailedAt: new Date().toISOString(),
            };
          }
        }
      } else if (p === "linkedin") {
        let liErr = false;
        if (persistProfile) {
          const profileRes = await timedFetch(
            "https://api.linkedin.com/v2/userinfo",
            {
              headers: { Authorization: `Bearer ${accessToken}` },
            },
          );
          const profileData = await profileRes?.json();
          liErr = !!profileData?.error || profileData?.status === 401;
          if (!profileRes.ok || liErr) {
            logger.warn("[SocialSync] LinkedIn profile read failed");
            const isDisabled =
              profileData?.code === "DISABLED_APPLICATION" ||
              profileData?.serviceErrorCode === 65606;
            if (profileData?.status === 401 || isDisabled) {
              syncedMetadata = {
                ...syncedMetadata,
                needsReconnect: true,
                tokenRefreshFailedAt: new Date().toISOString(),
              };
            }
          } else {
            providerReadSucceeded = true;
            syncedUsername = profileData?.name || syncedUsername;
            syncedPlatformUserId = profileData?.sub || syncedPlatformUserId;
            syncedProfileUrl =
              profileData?.profile ||
              `https://www.linkedin.com/in/${syncedPlatformUserId}`;
            syncedMetadata = {
              ...syncedMetadata,
              email: profileData.email,
              picture: profileData.picture,
            };
          }
        }

        // Try to get connection count via OAuth 2.0 — LinkedIn exposes this through
        // multiple endpoints depending on which scopes were granted at connect-time.
        // Skip if the app itself returned an error (disabled, 401, etc.)
        if (!liErr) {
          try {
            // Attempt 1: r_network scope → connections list (count in paging?._total)
            const connectionsRes = await timedFetch(
              "https://api.linkedin.com/v2/connections?q=viewer&start=0&count=0",
              {
                headers: {
                  Authorization: `Bearer ${accessToken}`,
                  "LinkedIn-Version": "202304",
                },
              },
            );
            const connectionsData = await connectionsRes?.json();
            const connCount =
              connectionsData?.paging?._total ?? connectionsData?.paging?.total;
            if (typeof connCount === "number" && Number.isFinite(connCount) && connCount >= 0) {
              providerReadSucceeded = true;
              syncedFollowerCount = connCount;
              awarenessMetrics.network_connections = connCount;
              logger.info("[SocialSync] LinkedIn aggregate count synchronized");
            } else if (syncedPlatformUserId) {
              // Attempt 2: networkSizes endpoint (company-follower count, requires r_organization_social)
              const personUrn = encodeURIComponent(
                `urn:li:person:${syncedPlatformUserId}`,
              );
              const networkRes = await timedFetch(
                `https://api.linkedin.com/v2/networkSizes/${personUrn}?edgeType=CompanyFollowedByMember`,
                { headers: { Authorization: `Bearer ${accessToken}` } },
              );
              const networkData = await networkRes?.json();
              if (networkRes.ok && typeof networkData?.firstDegreeSize === "number" &&
                  Number.isFinite(networkData.firstDegreeSize) && networkData.firstDegreeSize >= 0) {
                providerReadSucceeded = true;
                syncedFollowerCount = networkData?.firstDegreeSize;
                awarenessMetrics.network_connections = networkData.firstDegreeSize;
                logger.info("[SocialSync] LinkedIn aggregate count synchronized");
              } else {
                // LinkedIn OAuth 2.0 does not expose connection/follower counts without
                // r_network or r_organization_social scope — 0 is correct until re-auth with those scopes.
                logger.debug("[SocialSync] LinkedIn aggregate count unavailable");
              }
            }
          } catch (linkedInErr) {
            logger.debug(
              {
                errorType: linkedInErr instanceof Error ? linkedInErr.name : "unknown",
              },
              "[SocialSync] LinkedIn aggregate read failed",
            );
          }
        }
      } else if (p === "threads") {
        let userRes = await providerFetch(
          `https://graph.threads.net/me?fields=${persistProfile ? "id,username,threads_profile_picture_url,followers_count" : "followers_count"}`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );
        let userData = await userRes?.json();
        // If followers_count is rejected (e.g. without threads_manage_insights),
        // retry with basic profile fields when persisting profile info.
        if (persistProfile && (!userRes.ok || !userData?.id)) {
          userRes = await providerFetch(
            "https://graph.threads.net/me?fields=id,username,threads_profile_picture_url",
            { headers: { Authorization: `Bearer ${accessToken}` } },
          );
          userData = await userRes?.json();
        }
        if (userRes.ok && (persistProfile ? userData?.id : typeof userData?.followers_count === "number")) {
          providerReadSucceeded = true;
          if (typeof userData?.followers_count === "number") {
            syncedFollowerCount = userData.followers_count;
            awarenessMetrics.followers = userData.followers_count;
          }
          if (persistProfile) {
            syncedUsername = userData?.username || syncedUsername;
            syncedPlatformUserId = userData?.id || syncedPlatformUserId;
            if (userData?.username) {
              syncedProfileUrl = `https://www.threads.net/@${userData.username}`;
            }
            syncedMetadata = {
              ...syncedMetadata,
              profilePictureUrl: userData.threads_profile_picture_url || syncedMetadata.profilePictureUrl,
            };
          }
        } else {
          logger.warn("[SocialSync] Threads metrics read failed");
          const threadsErrCode = userData?.error?.code;
          if (
            threadsErrCode === 190 ||
            userData?.error?.type === "OAuthException"
          ) {
            syncedMetadata = {
              ...syncedMetadata,
              needsReconnect: true,
              tokenRefreshFailedAt: new Date().toISOString(),
            };
          }
        }
      } else if (p === "google" || p === "googlebusiness" || p === "google_business") {
        if (persistProfile) {
          const userRes = await timedFetch(
            "https://www.googleapis.com/oauth2/v2/userinfo",
            { headers: { Authorization: `Bearer ${accessToken}` } },
          );
          const userData = await userRes?.json();
          syncedUsername = userData?.name || syncedUsername;
          syncedPlatformUserId = userData?.id || syncedPlatformUserId;
          syncedProfileUrl = userData?.link || "https://www.google.com";
          syncedMetadata = {
            ...syncedMetadata,
            email: userData.email,
            picture: userData.picture,
          };
        }

        // Try to get Business Profile review/follower count
        try {
          const accountsRes = await providerFetch(
            "https://mybusinessaccountmanagement.googleapis.com/v1/accounts",
            { headers: { Authorization: `Bearer ${accessToken}` } },
          );
          const accountsData = await accountsRes?.json();
          const account = accountsData?.accounts?.[0];
          if (
            accountsRes.ok &&
            account &&
            typeof account.name === "string" &&
            /^accounts\/[A-Za-z0-9_-]+$/.test(account.name)
          ) {
            const locRes = await providerFetch(
              `https://mybusiness.googleapis.com/v4/${account.name.split("/").map(encodeURIComponent).join("/")}/locations`,
              { headers: { Authorization: `Bearer ${accessToken}` } },
            );
            const locData = await locRes?.json();
            const location = locData?.locations?.[0];
            if (locRes.ok && location) {
              const reviewCount = Number(location?.metadata?.totalReviewCount);
                if (Number.isFinite(reviewCount) && reviewCount >= 0) {
                  syncedFollowerCount = reviewCount;
                  awarenessMetrics.reviews = reviewCount;
                  providerReadSucceeded = true;
                  if (persistProfile) {
                    syncedMetadata = {
                      ...syncedMetadata,
                      locationName: location.locationName,
                      reviewCount,
                    };
                  }
                }
            }
          }
        } catch (gbErr) {
          logger.debug("[SocialSync] Google Business metrics read failed");
        }
      }
    } catch (apiErr) {
      logger.warn(
        { platform: p, errorType: apiErr instanceof Error ? apiErr.name : "unknown" },
        "[SocialSync] Platform API read failed",
      );
    }

    if (persistProfile) {
      const engagementRate = await calcEngagementRate(
        userId,
        p,
        syncedFollowerCount,
      );
      await db
        .update(socialAccounts)
        .set({
          username: syncedUsername,
          followerCount: syncedFollowerCount,
          profileUrl: syncedProfileUrl,
          platformUserId: syncedPlatformUserId,
          metadata: {
            ...syncedMetadata,
            lastSyncedAt: new Date().toISOString(),
            engagementRate,
          },
        })
        .where(eq(socialAccounts.id, connection?.id));

      results[p] = {
        username: syncedUsername,
        followerCount: syncedFollowerCount,
        engagementRate,
        profileUrl: syncedProfileUrl,
        platformUserId: syncedPlatformUserId,
        metadata: syncedMetadata,
        providerReadSucceeded,
        awarenessMetrics,
      };
      logger.info(`[SocialSync] ${p}: provider metric refresh completed`);
    } else {
      results[p] = {
        providerReadSucceeded,
        awarenessMetrics,
        ...(providerStatus !== undefined ? { providerStatus } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
  }

  return results;
}
