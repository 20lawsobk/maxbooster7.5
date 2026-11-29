// @ts-nocheck
import { publicPaymentPreferences } from "../lib/paymentPreferencePrivacy.js";
import { Router, Request, Response, NextFunction } from "express";
import fs from "fs";
import { db, pool } from "../db.js";
import { users, projects, releases, analytics, orders, posts, artistProfiles, systemSettings, platformRoyaltyRates, taxTreatyRates, labelSettings } from "../../shared/schema.js";
import { eq, desc, like, or, sql, count, and, gte, lte } from "drizzle-orm";
import { logger } from "../logger.js";
import { Sentry } from "../instrument.js";
import { killSwitch } from "../safety/killSwitch.js";
import * as os from "os";
import rateLimit from "express-rate-limit";
import { chainErrorAutoFixer } from "../services/chainErrorAutoFixer.js";
import { platformAutoFixer } from "../services/platformAutoFixer.js";
import { permanentFixRegistry } from "../services/permanentFixRegistry.js";
import { env } from "../config/env.js";
import { getStripeSecretKey } from "../lib/stripeClient.js";
import { require2FA } from "../middleware/auth.js";
import { refreshConnectedSocialAwareness } from "../services/connectedSocialAwareness.js";
import { systemIntelligence } from "../services/systemIntelligence.js";
import { moderate } from "../services/moderationDecisionService.js";
import { issueAdminApiToken, revokeAdminApiToken } from "../services/adminApiTokenService.js";
import { isAdminOnlyMode } from "../services/governancePolicyService.js";
import {
  createHostCpuUsageSampler,
  getDiskUsagePercent,
  getHttpResponseMetrics,
} from "../services/adminHealthTelemetry.js";

const adminRouter = Router();

// Administrative email is a high-impact action; cap it independently of system throughput.
const adminEmailLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 60,
  keyGenerator: (req) =>
    `admin-email:${(req.user as Record<string, unknown>)?.id ?? "anon"}`,
  message: { error: "Too many email requests, please try again later" },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => !(req.user as Record<string, unknown>)?.id,
});

const sampleHostCpuUsage = createHostCpuUsageSampler();

function getRealCpuUsage(): number | null {
  return sampleHostCpuUsage(os?.cpus() ?? []);
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.isAuthenticated()) {
    return res.status(401).json({ error: "Authentication required" });
  }
  if (!req.user || req.user.role !== "admin") {
    return res.status(403).json({ error: "Admin access required" });
  }
  next();
}

adminRouter?.use(requireAdmin);
adminRouter?.use(require2FA);

adminRouter.post("/tokens", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    return res.status(201).json(await issueAdminApiToken(req.user.id, req.ip || "unknown"));
  } catch (error) {
    logger.warn({ err: error }, "Admin API credential issuance failed");
    return res.status(500).json({ error: "Unable to issue API credential" });
  }
});
adminRouter.post("/tokens/revoke", async (req, res) => {
  if (typeof req.body?.tokenId !== "string" || req.body.tokenId.length > 100 || !req.body.tokenId.trim()) {
    return res.status(400).json({ error: "A credential ID is required" });
  }
  try {
    return res.json(await revokeAdminApiToken(req.user.id, req.body.tokenId, req.ip || "unknown"));
  } catch (error) {
    logger.warn({ err: error }, "Admin API credential revocation failed");
    return res.status(400).json({ error: "Unable to revoke credential for current user" });
  }
});

adminRouter.post("/maxcore/awareness/connected-social/refresh", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    return res.json(await refreshConnectedSocialAwareness(req.user.id));
  } catch (error) {
    logger.warn(
      { errorType: error instanceof Error ? error.name : "unknown" },
      "Connected social awareness refresh failed",
    );
    return res.status(503).json({
      success: false,
      error: "Connected social awareness refresh failed",
    });
  }
});

adminRouter?.get("/dashboard", (req, res) => {
  const { password, twoFactorSecret, passwordResetToken, emailVerificationToken, ...safeUser } =
    req.user as Record<string, unknown>;
  res.json({ message: "Welcome to the admin dashboard!", user: { ...safeUser, preferences: publicPaymentPreferences(safeUser.preferences) } });
});

adminRouter?.get("/users", async (req, res) => {
  try {
    const { page = "1", limit = "20", search = "", status, plan } = req.query;
    const pageNum = Math.max(1, parseInt(page as string) || 1);
    const limitNum = Math.min(
      Math.max(1, parseInt(limit as string) || 20),
      200,
    );
    const offset = (pageNum - 1) * limitNum;
    // Cap search string — even admin-authed endpoints should not feed
    // an unbounded pattern into a LIKE scan across 90M user rows.
    const safeSearch = typeof search === "string" ? search?.slice(0, 200) : "";

    const conditions = [];
    if (safeSearch) {
      conditions?.push(
        or(
          like(users.email, `%${safeSearch}%`),
          like(users.username, `%${safeSearch}%`),
          like(users.firstName, `%${safeSearch}%`),
          like(users.lastName, `%${safeSearch}%`),
        ),
      );
    }
    if (status && status !== "all") {
      conditions?.push(eq(users.subscriptionStatus, status as string));
    }
    if (plan && plan !== "all") {
      conditions?.push(eq(users.subscriptionTier, plan as string));
    }

    const whereClause = conditions?.length > 0 ? and(...conditions) : undefined;

    const [usersList, totalResult] = await Promise.all([
      db
        .select({
          id: users.id,
          email: users.email,
          username: users.username,
          firstName: users.firstName,
          lastName: users.lastName,
          role: users.role,
          subscriptionTier: users.subscriptionTier,
          subscriptionStatus: users.subscriptionStatus,
          createdAt: users.createdAt,
        })
        .from(users)
        .where(whereClause)
        .orderBy(desc(users.createdAt))
        .limit(limitNum)
        .offset(offset),
      db.select({ count: count() }).from(users).where(whereClause),
    ]);

    const total = totalResult[0]?.count || 0;

    res.json({
      users: usersList,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (error) {
    logger.warn({ err: error }, "Error fetching users:");
    res.status(500).json({ error: "Failed to fetch users" });
  }
});

adminRouter?.get("/users/export", async (req, res) => {
  try {
    const pageSize = Math.min(parseInt(req.query.limit as string) || 100, 500);
    const offset = Math.min(
      Math.max(parseInt(req.query.offset as string) || 0, 0),
      100_000,
    );

    const [exportedUsers, totalResult] = await Promise.all([
      db
        .select({
          id: users.id,
          email: users.email,
          username: users.username,
          firstName: users.firstName,
          lastName: users.lastName,
          role: users.role,
          subscriptionTier: users.subscriptionTier,
          subscriptionStatus: users.subscriptionStatus,
          createdAt: users.createdAt,
        })
        .from(users)
        .orderBy(desc(users.createdAt))
        .limit(pageSize)
        .offset(offset),
      db.select({ count: count() }).from(users),
    ]);

    const total = Number(totalResult[0]?.count ?? 0);

    res.json({
      users: exportedUsers,
      exportedAt: new Date().toISOString(),
      pagination: {
        total,
        limit: pageSize,
        offset,
        hasMore: offset + pageSize < total,
      },
    });
  } catch (error) {
    logger.warn({ err: error }, "Error exporting users:");
    res.status(500).json({ error: "Failed to export users" });
  }
});

adminRouter?.get("/users/:userId", async (req, res) => {
  try {
    const { userId } = req.params as Record<string, string>;
    const user = await db
      .select({
        id: users.id,
        email: users.email,
        username: users.username,
        firstName: users.firstName,
        lastName: users.lastName,
        role: users.role,
        subscriptionTier: users.subscriptionTier,
        subscriptionStatus: users.subscriptionStatus,
        createdAt: users.createdAt,
        stripeCustomerId: users.stripeCustomerId,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!user?.length) {
      return res.status(404).json({ error: "User not found" });
    }

    res.json(user[0]);
  } catch (error) {
    logger.warn({ err: error }, "Error fetching user:");
    res.status(500).json({ error: "Failed to fetch user" });
  }
});

adminRouter?.put("/users/:userId", async (req, res) => {
  try {
    const { userId } = req.params as Record<string, string>;
    const { role, subscriptionTier, subscriptionStatus } = req.body;

    const allowedRoles = ["user", "admin"];
    const allowedTiers = ["free", "monthly", "yearly", "lifetime", null];
    const allowedStatuses = [
      "active",
      "inactive",
      "cancelled",
      "past_due",
      "suspended",
      "banned",
      null,
    ];

    if (role && !allowedRoles?.includes(role)) {
      return res
        .status(400)
        .json({ error: `Invalid role. Allowed: ${allowedRoles?.join(", ")}` });
    }
    if (subscriptionTier && !allowedTiers?.includes(subscriptionTier)) {
      return res.status(400).json({ error: `Invalid subscription tier` });
    }
    if (subscriptionStatus && !allowedStatuses?.includes(subscriptionStatus)) {
      return res.status(400).json({ error: `Invalid subscription status` });
    }

    const updateData: Record<string, any> = {};
    if (role !== undefined) updateData.role = role;
    if (subscriptionTier !== undefined)
      updateData.subscriptionTier = subscriptionTier;
    if (subscriptionStatus !== undefined)
      updateData.subscriptionStatus = subscriptionStatus;

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ error: "No valid fields to update" });
    }

    const [updatedUser] = await db
      .update(users)
      .set(updateData)
      .where(eq(users.id, userId))
      .returning({ id: users.id });
    if (!updatedUser) {
      return res.status(404).json({ error: "User not found" });
    }

    logger.info(updateData, `Admin ${req.user?.email} updated user ${userId}:`);

    res.json({ success: true, message: "User updated" });

    // SECURITY: Revoke all active sessions when role or subscription status changes.
    // This forces re-login so the new role/status takes effect immediately across all pods.
    if (
      updateData?.role !== undefined ||
      updateData?.subscriptionStatus !== undefined
    ) {
      setImmediate(async () => {
        try {
          const { revokeUserSessions } = await import(
            "../middleware/sessionConfig.js"
          );
          await revokeUserSessions(String(userId));
        } catch (revokeErr: unknown) {
          logger.warn(
            { err: revokeErr },
            `[Security] Session revocation failed after admin update of user ${userId}`,
          );
        }
      });
    }
  } catch (error) {
    logger.warn({ err: error }, "Error updating user:");
    res.status(500).json({ error: "Failed to update user" });
  }
});

adminRouter?.post("/users/:userId/suspend", async (req, res) => {
  try {
    const { userId } = req.params as Record<string, string>;
    const { reason } = req.body;

    if (userId === req.user?.id) {
      return res.status(400).json({ error: "Cannot suspend your own account" });
    }

    const [suspendedUser] = await db
      .update(users)
      .set({
        subscriptionStatus: "suspended",
      })
      .where(eq(users.id, userId))
      .returning({ id: users.id });
    if (!suspendedUser) {
      return res.status(404).json({ error: "User not found" });
    }

    logger.info(
      `Admin ${req.user?.email} suspended user ${userId}. Reason: ${reason || "Not specified"}`,
    );

    res.json({ success: true, message: "User suspended" });

    // SECURITY: Revoke all active sessions immediately after suspension.
    setImmediate(async () => {
      try {
        const { revokeUserSessions } = await import(
          "../middleware/sessionConfig.js"
        );
        await revokeUserSessions(String(userId));
      } catch (revokeErr: unknown) {
        logger.warn(
          { err: revokeErr },
          `[Security] Session revocation failed after admin suspension of user ${userId}`,
        );
      }
    });
  } catch (error) {
    logger.warn({ err: error }, "Error suspending user:");
    res.status(500).json({ error: "Failed to suspend user" });
  }
});

adminRouter?.post("/users/:userId/reactivate", async (req, res) => {
  try {
    const { userId } = req.params as Record<string, string>;

    const [reactivatedUser] = await db
      .update(users)
      .set({
        subscriptionStatus: "active",
      })
      .where(eq(users.id, userId))
      .returning({ id: users.id });
    if (!reactivatedUser) {
      return res.status(404).json({ error: "User not found" });
    }

    logger.info(`Admin ${req.user?.email} reactivated user ${userId}`);

    res.json({ success: true, message: "User reactivated" });
  } catch (error) {
    logger.warn({ err: error }, "Error reactivating user:");
    res.status(500).json({ error: "Failed to reactivate user" });
  }
});

adminRouter?.delete("/users/:userId", async (req, res) => {
  try {
    const { userId } = req.params as Record<string, string>;

    if (userId === req.user?.id) {
      return res.status(400).json({ error: "Cannot delete your own account" });
    }

    const [deletedUser] = await db
      .delete(users)
      .where(eq(users.id, userId))
      .returning({ id: users.id });
    if (!deletedUser) {
      return res.status(404).json({ error: "User not found" });
    }
    logger.info(`Admin ${req.user?.email} permanently deleted user ${userId}`);
    res.json({ success: true, message: "User deleted" });
  } catch (error) {
    logger.warn({ err: error }, "Error deleting user:");
    res.status(500).json({ error: "Failed to delete user" });
  }
});

adminRouter?.post("/subscriptions/lifetime", async (req, res) => {
  try {
    const { userId } = req.body;
    if (!userId) {
      return res.status(400).json({ error: "userId is required" });
    }

    await db
      .update(users)
      .set({
        subscriptionTier: "lifetime",
        subscriptionStatus: "active",
      })
      .where(eq(users.id, userId));

    logger.info(
      `Admin ${req.user?.email} granted lifetime subscription to user ${userId}`,
    );

    res.json({ message: "Lifetime subscription granted." });
  } catch (error) {
    logger.warn({ err: error }, "Error granting lifetime subscription:");
    res.status(500).json({ error: "Failed to grant lifetime subscription" });
  }
});

adminRouter?.get("/system-health", async (_req, res) => {
  try {
    const memUsage = process.memoryUsage();
    const uptime = process.uptime();

    let dbStatus = "connected";
    let dbLatency: number | null = null;
    try {
      const dbStart = Date.now();
      await db.select({ count: count() }).from(users).limit(1);
      dbLatency = Date.now() - dbStart;
    } catch {
      dbStatus = "disconnected";
    }

    const pingApi = async (
      url: string,
      timeoutMs = 5000,
    ): Promise<{
      status: "response_received" | "unreachable";
      latency: number | null;
      httpStatus: number | null;
    }> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const start = Date.now();
        const response = await fetch(url, {
          method: "HEAD",
          signal: controller.signal,
        });
        return {
          status: "response_received",
          latency: Date.now() - start,
          httpStatus: response.status,
        };
      } catch {
        return { status: "unreachable", latency: null, httpStatus: null };
      } finally {
        clearTimeout(timer);
      }
    };

    const apiChecks = await Promise.allSettled([
      getStripeSecretKey()
        ? pingApi("https://api.stripe.com/v1")
        : Promise.resolve({
            status: "not_configured" as const,
            latency: null,
            httpStatus: null,
          }),
      // Configuration alone is not evidence of authenticated provider health.
      Promise.resolve({
        status: "not_probed" as const,
        latency: null,
        httpStatus: null,
      }),
      process.env.SPOTIFY_CLIENT_ID
        ? pingApi("https://api.spotify.com/v1")
        : Promise.resolve({
            status: "not_configured" as const,
            latency: null,
            httpStatus: null,
          }),
      pingApi("https://api.music.apple.com"),
      process.env.YOUTUBE_CLIENT_ID
        ? pingApi("https://www.googleapis.com/youtube/v3")
        : Promise.resolve({
            status: "not_configured" as const,
            latency: null,
            httpStatus: null,
          }),
      process.env.TWITTER_API_KEY
        ? pingApi("https://api.twitter.com/2")
        : Promise.resolve({
            status: "not_configured" as const,
            latency: null,
            httpStatus: null,
          }),
      process.env.INSTAGRAM_APP_ID
        ? pingApi("https://graph.instagram.com")
        : Promise.resolve({
            status: "not_configured" as const,
            latency: null,
            httpStatus: null,
          }),
      process.env.TIKTOK_CLIENT_KEY
        ? pingApi("https://open.tiktokapis.com")
        : Promise.resolve({
            status: "not_configured" as const,
            latency: null,
            httpStatus: null,
          }),
    ]);

    const getResult = (
      r: PromiseSettledResult<{
        status: string;
        latency: number | null;
        httpStatus: number | null;
      }>,
    ) =>
      r?.status === "fulfilled"
        ? r?.value
        : { status: "unreachable" as const, latency: null, httpStatus: null };

    const externalApis = {
      stripe: getResult(apiChecks[0]),
      toolost: getResult(apiChecks[1]),
      spotify: getResult(apiChecks[2]),
      apple_music: getResult(apiChecks[3]),
      youtube: getResult(apiChecks[4]),
      twitter: getResult(apiChecks[5]),
      instagram: getResult(apiChecks[6]),
      tiktok: getResult(apiChecks[7]),
    };

    const killSwitchState = killSwitch?.getState();
    const cpuUsage = getRealCpuUsage();

    res.json({
      server: {
        uptime: Math.floor(uptime),
        uptimeFormatted: formatUptime(uptime),
        memory: {
          heapUsed: Math.round(memUsage?.heapUsed / 1024 / 1024),
          heapTotal: Math.round(memUsage?.heapTotal / 1024 / 1024),
          rss: Math.round(memUsage?.rss / 1024 / 1024),
          percentUsed: Math.round(
            (memUsage?.heapUsed / memUsage?.heapTotal) * 100,
          ),
        },
        cpu: cpuUsage,
        disk: (() => {
          try {
            const stat = fs.statfsSync?.("/");
            return getDiskUsagePercent(stat);
          } catch {
            return null;
          }
        })(),
      },
      database: {
        status: dbStatus,
        latency: dbLatency,
        connectionPool: {
          active: (pool as unknown as Record<string, unknown>).totalCount ?? null,
          idle: (pool as unknown as Record<string, unknown>).idleCount ?? null,
          waiting: (pool as unknown as Record<string, unknown>).waitingCount ?? null,
          max:
            ((pool as unknown as Record<string, unknown>).options as any)?.max ??
            (pool as unknown as Record<string, unknown>).maxSize ??
            null,
        },
      },
      externalApis,
      killSwitch: {
        globalKilled: killSwitchState.globalKilled,
        systemStates: Object.fromEntries(killSwitchState?.systemStates),
        lastAction:
          killSwitchState?.lastKillTime || killSwitchState?.lastResumeTime,
      },
      errorTracking: getHttpResponseMetrics(),
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.warn({ err: error }, "Error fetching system health:");
    res.status(500).json({ error: "Failed to fetch system health" });
  }
});

adminRouter?.get("/moderation/reports", async (req, res) => {
  try {
    const { page = "1", limit = "20", status = "pending" } = req.query;
    const pageNum = Math.max(1, parseInt(page as string) || 1);
    const limitNum = Math.min(
      Math.max(1, parseInt(limit as string) || 20),
      200,
    );
    const offset = (pageNum - 1) * limitNum;
    const statusMap: Record<string, string> = {
      pending: "flagged",
      reviewed: "dismissed",
      resolved: "removed",
    };
    const postStatus = typeof status === "string" ? statusMap[status] : undefined;
    const baseQuery = db
      .select({
        id: posts.id,
        userId: posts.userId,
        platform: posts.platform,
        content: posts.content,
        status: posts.status,
        createdAt: posts.createdAt,
      })
      .from(posts);
    const whereClause =
      status !== "all" && postStatus ? eq(posts.status, postStatus) : undefined;
    const [flaggedPosts, totalResult, statusCounts] = await Promise.all([
      baseQuery
        .where(whereClause)
        .orderBy(desc(posts.createdAt))
        .limit(limitNum)
        .offset(offset),
      db.select({ count: count() }).from(posts).where(whereClause),
      db
        .select({ status: posts.status, count: count() })
        .from(posts)
        .where(or(eq(posts.status, "flagged"), eq(posts.status, "dismissed"), eq(posts.status, "removed")))
        .groupBy(posts.status),
    ]);
    const counts = new Map(statusCounts.map((row) => [row.status, Number(row.count)]));
    res.json({
      reports: flaggedPosts.map((post) => ({
        id: post.id,
        contentType: "social_post",
        contentId: post.id,
        contentTitle: `${post.platform || "Social"} post`,
        reportedBy: "Flagged post queue (report provenance unavailable)",
        reportedByUsername: "Unknown",
        reason: "flagged_content",
        description: post.content,
        status:
          post.status === "flagged"
            ? "pending"
            : post.status === "removed"
              ? "resolved"
              : "reviewed",
        createdAt: post.createdAt,
        targetUserId: post.userId,
        targetUsername: post.userId,
      })),
      pagination: {
        total: Number(totalResult[0]?.count ?? 0),
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(Number(totalResult[0]?.count ?? 0) / limitNum),
      },
      stats: {
        pending: counts.get("flagged") ?? 0,
        reviewed: counts.get("dismissed") ?? 0,
        resolved: counts.get("removed") ?? 0,
      },
    });
  } catch (error) {
    logger.warn({ err: error }, "Error fetching moderation reports:");
    res.status(500).json({ error: "Failed to fetch moderation reports" });
  }
});

adminRouter?.post("/moderation/reports/:reportId/review", async (req, res) => {
  try {
    const { reportId } = req.params as Record<string, string>;
    const { action, notes } = req.body;

    const validActions = [
      "approve",
      "remove_content",
      "warn_user",
      "ban_user",
      "dismiss",
    ];
    if (!validActions?.includes(action)) {
      return res
        .status(400)
        .json({ error: `Invalid action. Allowed: ${validActions?.join(", ")}` });
    }

    const [report] = await db
      .select({ id: posts.id, userId: posts.userId })
      .from(posts)
      .where(eq(posts.id, reportId))
      .limit(1);
    if (!report) return res.status(404).json({ error: "Report not found" });
    const { status: newStatus, reviewedAt } = await moderate({
      actorId: req.user.id, ip: req.ip || "unknown", action,
      idempotencyKey: req.get("Idempotency-Key") || req.body.idempotencyKey,
      contentId: reportId, reason: typeof notes === "string" ? notes.slice(0, 4000) : action,
    });
    logger.info(`Admin ${req.user?.email} reviewed report ${reportId} with action: ${action}. Notes: ${notes || "None"}`);

    res.json({
      success: true,
      message: `Report reviewed with action: ${action}`,
      report: {
        id: reportId,
        status: newStatus === "removed" ? "resolved" : newStatus === "dismissed" ? "reviewed" : "pending",
        reviewedBy: req.user?.email,
        reviewedAt,
        action,
        notes,
      },
    });
  } catch (error) {
    logger.warn({ err: error }, "Error reviewing moderation report:");
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Failed to review moderation report" });
  }
});

adminRouter?.post("/moderation/content/:contentId/remove", async (req, res) => {
  try {
    const { contentId } = req.params as Record<string, string>;
    const { reason, notifyUser = true } = req.body;
    if (typeof reason !== "string" || !reason.trim() || reason.length > 4000 || typeof notifyUser !== "boolean") {
      return res.status(400).json({ error: "A reason (1–4000 characters) and boolean notifyUser are required" });
    }
    const result = await moderate({
      actorId: req.user.id, ip: req.ip || "unknown", action: "remove_content",
      idempotencyKey: req.get("Idempotency-Key") || req.body.idempotencyKey,
      contentId, reason, notify: notifyUser,
    });

    logger.info(
      `Admin ${req.user?.email} removed content ${contentId}. Reason: ${reason}`,
    );

    res.json({
      success: true,
      message: "Content removed successfully",
      contentId,
      reason,
      notifiedUser: result.notifiedUser,
    });
  } catch (error) {
    logger.warn({ err: error }, "Error removing content:");
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Failed to remove content" });
  }
});

adminRouter?.post("/moderation/users/:userId/warn", async (req, res) => {
  try {
    const { userId } = req.params as Record<string, string>;
    const { reason, severity = "minor" } = req.body;
    if (typeof severity !== "string" || severity.length > 64) return res.status(400).json({ error: "Invalid severity" });
    if (typeof reason !== "string" || !reason.trim() || reason.length > 4000) {
      return res.status(400).json({ error: "A reason (1–4000 characters) is required" });
    }
    const decision = await moderate({
      actorId: req.user.id, ip: req.ip || "unknown", action: "warn_user", userId, reason,
      severity,
      idempotencyKey: req.get("Idempotency-Key") || req.body.idempotencyKey,
    });

    logger.info(
      `Admin ${req.user?.email} warned user ${userId}. Severity: ${severity}. Reason: ${reason}`,
    );

    res.json({
      success: true,
      message: "User warned successfully",
      userId,
      severity,
      reason,
      timestamp: decision.reviewedAt,
    });
  } catch (error) {
    logger.warn({ err: error }, "Error warning user:");
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Failed to warn user" });
  }
});

adminRouter?.post("/moderation/users/:userId/ban", async (req, res) => {
  try {
    const { userId } = req.params as Record<string, string>;
    const { reason, duration } = req.body;

    if (userId === req.user?.id) {
      return res.status(400).json({ error: "Cannot ban your own account" });
    }

    if (typeof reason !== "string" || !reason.trim() || reason.length > 4000) {
      return res.status(400).json({ error: "A reason (1–4000 characters) is required" });
    }
    if (duration && duration !== "permanent") {
      return res.status(400).json({ error: "Only permanent bans are supported; timed suspension requires an expiry enforcement service" });
    }
    const decision = await moderate({
      actorId: req.user.id, ip: req.ip || "unknown", action: "ban_user", userId, reason,
      idempotencyKey: req.get("Idempotency-Key") || req.body.idempotencyKey,
    });

    logger.info(
      `Admin ${req.user?.email} banned user ${userId}. Duration: ${duration || "permanent"}. Reason: ${reason}`,
    );

    res.json({
      success: true,
      message: "User banned successfully",
      userId,
      duration: duration || "permanent",
      reason,
      timestamp: decision.reviewedAt,
    });
  } catch (error) {
    logger.warn({ err: error }, "Error banning user:");
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Failed to ban user" });
  }
});

adminRouter?.get("/analytics", async (_req, res) => {
  try {
    const now = new Date();
    const thirtyDaysAgo = new Date(now?.getTime() - 30 * 24 * 60 * 60 * 1000);

    const thisMonthStart = new Date(now?.getFullYear(), now?.getMonth(), 1);
    const lastMonthStart = new Date(now?.getFullYear(), now?.getMonth() - 1, 1);
    const lastMonthEnd = new Date(
      now?.getFullYear(),
      now?.getMonth(),
      0,
      23,
      59,
      59,
      999,
    );

    const [
      totalUsersResult,
      newUsersResult,
      totalProjectsResult,
      totalReleasesResult,
      subscriptionStatsResult,
      totalRevenueResult,
      totalStreamsResult,
      thisMonthRevenueResult,
      lastMonthRevenueResult,
      thisMonthProjectsResult,
      lastMonthProjectsResult,
      userGrowthResult,
    ] = await Promise.all([
      db.select({ count: count() }).from(users),
      db
        .select({ count: count() })
        .from(users)
        .where(gte(users.createdAt, thirtyDaysAgo)),
      db.select({ count: count() }).from(projects),
      db.select({ count: count() }).from(releases),
      db
        .select({
          plan: users.subscriptionTier,
          count: count(),
        })
        .from(users)
        .groupBy(users.subscriptionTier),
      db
        .select({ total: sql<number>`COALESCE(SUM(${orders.amount}), 0)` })
        .from(orders)
        .where(eq(orders.status, "completed")),
      // Scope to last 90 days — an unbounded SUM across the entire analytics table
      // becomes a catastrophic full-table scan at 90 M users (billions of rows).
      // The admin dashboard shows rolling metrics so 90 d is the correct window.
      db
        .select({ total: sql<number>`COALESCE(SUM(${analytics.streams}), 0)` })
        .from(analytics)
        .where(
          gte(
            analytics.date,
            new Date(now?.getTime() - 90 * 24 * 60 * 60 * 1000),
          ),
        ),
      db
        .select({ total: sql<number>`COALESCE(SUM(${orders.amount}), 0)` })
        .from(orders)
        .where(
          and(
            eq(orders.status, "completed"),
            gte(orders.createdAt, thisMonthStart),
          ),
        ),
      db
        .select({ total: sql<number>`COALESCE(SUM(${orders.amount}), 0)` })
        .from(orders)
        .where(
          and(
            eq(orders.status, "completed"),
            gte(orders.createdAt, lastMonthStart),
            lte(orders.createdAt, lastMonthEnd),
          ),
        ),
      db
        .select({ count: count() })
        .from(projects)
        .where(gte(projects.createdAt, thisMonthStart)),
      db
        .select({ count: count() })
        .from(projects)
        .where(
          and(
            gte(projects.createdAt, lastMonthStart),
            lte(projects.createdAt, lastMonthEnd),
          ),
        ),
      db
        .select({
          date: sql<string>`DATE(${users.createdAt})`,
          count: count(),
        })
        .from(users)
        .where(gte(users.createdAt, thirtyDaysAgo))
        .groupBy(sql`DATE(${users.createdAt})`),
    ]);

    const totalUsers = totalUsersResult[0]?.count || 0;
    const newUsers = newUsersResult[0]?.count || 0;
    const totalProjects = totalProjectsResult[0]?.count || 0;
    const totalReleases = totalReleasesResult[0]?.count || 0;
    const totalRevenue = Number(totalRevenueResult[0]?.total) || 0;
    const totalStreams = Number(totalStreamsResult[0]?.total) || 0;

    const thisMonthRevenue = Number(thisMonthRevenueResult[0]?.total) || 0;
    const lastMonthRevenue = Number(lastMonthRevenueResult[0]?.total) || 0;
    const revenueGrowth =
      lastMonthRevenue > 0
        ? ((thisMonthRevenue - lastMonthRevenue) / lastMonthRevenue) * 100
        : 0;

    const thisMonthProjects = thisMonthProjectsResult[0]?.count || 0;
    const lastMonthProjects = lastMonthProjectsResult[0]?.count || 0;
    const projectsGrowth =
      lastMonthProjects > 0
        ? ((thisMonthProjects - lastMonthProjects) / lastMonthProjects) * 100
        : 0;

    const userGrowthRate = totalUsers > 0 ? (newUsers / (totalUsers || 1)) * 100 : 0;

    const subscriptionStats = subscriptionStatsResult?.map((s) => ({
      plan: s.plan || "free",
      count: s.count,
    }));

    const userGrowthMap = new Map<string, number>();
    for (const row of userGrowthResult) {
      userGrowthMap?.set(String(row?.date), Number(row?.count));
    }
    const userGrowth = [];
    for (let i = 29; i >= 0; i--) {
      const date = new Date(now?.getTime() - i * 24 * 60 * 60 * 1000);
      const dateStr = date?.toISOString().split("T")[0];
      userGrowth?.push({
        date: dateStr,
        count: userGrowthMap.get(dateStr) || 0,
      });
    }

    res.json({
      totalUsers,
      newUsers,
      recentSignups: newUsers,
      totalProjects,
      totalReleases,
      totalRevenue: Math.round(totalRevenue * 100) / 100,
      totalStreams,
      revenueGrowth: Math.round(revenueGrowth * 10) / 10,
      projectsGrowth: Math.round(projectsGrowth * 10) / 10,
      userGrowthRate,
      monthlyGrowth: userGrowthRate,
      subscriptionStats,
      userGrowth,
      featureUsage: [],
      topCountries: [],
    });
  } catch (error) {
    logger.warn({ err: error }, "Error fetching analytics:");
    res.status(500).json({ error: "Failed to fetch analytics" });
  }
});

adminRouter?.get("/metrics", async (_req, res) => {
  try {
    const memUsage = process.memoryUsage();
    process.uptime();

    const [activeUsersResult] = await db
      .select({ count: count() })
      .from(users)
      .where(eq(users.subscriptionStatus, "active"))
      .limit(1);

    let diskUsagePercent: number | null = null;
    try {
      diskUsagePercent = getDiskUsagePercent(fs.statfsSync?.("/"));
    } catch {
      diskUsagePercent = null;
    }

    res.json({
      cpu: getRealCpuUsage(),
      memory: Math.floor((memUsage?.heapUsed / memUsage?.heapTotal) * 100),
      disk: diskUsagePercent,
      uptime: Math.floor(process.uptime()),
      activeUsers: activeUsersResult[0]?.count || 0,
    });
  } catch (error) {
    logger.warn({ err: error }, "Error fetching metrics:");
    res.status(500).json({ error: "Failed to fetch metrics" });
  }
});

adminRouter?.get("/settings", async (_req, res) => {
  try {
    const settings = await db
      .select()
      .from(systemSettings)
      .where(like(systemSettings.key, "platform.%"))
      .limit(100);

    const settingsMap: Record<string, any> = {
      emailNotifications: true,
      maintenanceMode: false,
      userRegistrationEnabled: false,
      apiRateLimit: 1000,
      webhookEndpoint: null,
    };

    settings?.forEach((s) => {
      const key = s?.key.replace("platform.", "");
      try {
        settingsMap[key] = JSON.parse((s?.value as string));
      } catch {
        settingsMap[key] = s?.value;
      }
    });

    settingsMap.adminOnlyMode = isAdminOnlyMode();
    settingsMap.effectiveUserRegistrationEnabled =
      !settingsMap.adminOnlyMode && settingsMap.userRegistrationEnabled === true;

    res.json(settingsMap);
  } catch (error) {
    logger.warn({ err: error }, "Error fetching settings:");
    res.status(500).json({ error: "Failed to fetch settings" });
  }
});

async function updateSetting(key: string, value: unknown) {
  const fullKey = `platform.${key}`;
  const stringValue = JSON.stringify(value);

  const existing = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.key, fullKey))
    .limit(1);

  if (existing?.length > 0) {
    await db
      .update(systemSettings)
      .set({ value: stringValue, updatedAt: new Date() })
      .where(eq(systemSettings.key, fullKey));
  } else {
    await db
      .insert(systemSettings)
      .values({ key: fullKey, value: stringValue });
  }
}

adminRouter?.put("/settings", async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return res.status(400).json({ error: "Request body must be an object" });
  }

  const allowed = new Set([
    "emailNotifications",
    "maintenanceMode",
    "userRegistrationEnabled",
  ]);
  const entries = Object.entries(body);
  if (entries.length === 0) {
    return res.status(400).json({ error: "At least one setting is required" });
  }
  const unknownKeys = entries
    .map(([key]) => key)
    .filter((key) => !allowed.has(key));
  if (unknownKeys.length > 0) {
    return res.status(400).json({
      error: "Unknown setting keys",
      keys: unknownKeys,
    });
  }
  for (const [key, value] of entries) {
    if (typeof value !== "boolean") {
      return res.status(400).json({ error: `${key} must be boolean` });
    }
  }

  try {
    await db.transaction(async (transaction) => {
      for (const [key, value] of entries) {
        const fullKey = `platform.${key}`;
        const serializedValue = JSON.stringify(value);
        await transaction
          .insert(systemSettings)
          .values({
            key: fullKey,
            value: serializedValue,
            updatedBy: req.user!.id,
          })
          .onConflictDoUpdate({
            target: systemSettings.key,
            set: {
              value: serializedValue,
              updatedBy: req.user!.id,
              updatedAt: new Date(),
            },
          });
      }
    });
    return res.json({
      success: true,
      updated: entries.map(([key]) => key),
    });
  } catch (error) {
    logger.warn({ err: error }, "Error updating admin settings");
    return res.status(500).json({ error: "Failed to update settings" });
  }
});

adminRouter?.post("/settings/notifications", async (req, res) => {
  try {
    const { enabled } = req.body;
    if (typeof enabled !== "boolean") {
      return res.status(400).json({ error: "enabled must be boolean" });
    }
    await updateSetting("emailNotifications", enabled);
    res.json({ success: true, enabled });
  } catch (error) {
    logger.warn({ err: error }, "Error updating notifications setting:");
    res.status(500).json({ error: "Failed to update setting" });
  }
});

adminRouter?.post("/settings/maintenance", async (req, res) => {
  try {
    const { enabled } = req.body;
    if (typeof enabled !== "boolean") return res.status(400).json({ error: "enabled must be boolean" });
    await updateSetting("maintenanceMode", enabled);
    res.json({ success: true, enabled });
  } catch (error) {
    logger.warn({ err: error }, "Error updating maintenance setting:");
    res.status(500).json({ error: "Failed to update setting" });
  }
});

adminRouter?.post("/settings/registration", async (req, res) => {
  try {
    const { enabled } = req.body;
    if (typeof enabled !== "boolean") return res.status(400).json({ error: "enabled must be boolean" });
    await updateSetting("userRegistrationEnabled", enabled);
    res.json({ success: true, enabled });
  } catch (error) {
    logger.warn({ err: error }, "Error updating registration setting:");
    res.status(500).json({ error: "Failed to update setting" });
  }
});

adminRouter?.get("/activity", async (req, res) => {
  try {
    const limitNum = Math.min(
      100,
      Math.max(1, parseInt(String(req.query.limit ?? "20"), 10) || 20),
    );
    const [recentUsers, recentReleases, pendingFixers] = await Promise.all([
      db
        .select({ email: users.email, username: users.username, createdAt: users.createdAt })
        .from(users)
        .orderBy(desc(users.createdAt))
        .limit(limitNum),
      db
        .select({ title: releases.title, createdAt: releases.createdAt })
        .from(releases)
        .orderBy(desc(releases.createdAt))
        .limit(Math.ceil(limitNum / 2)),
      db
        .select({ artistName: artistProfiles.artistName, fixerRequestedAt: artistProfiles.fixerRequestedAt })
        .from(artistProfiles)
        .where(and(eq(artistProfiles.fixerPending, true), eq(artistProfiles.fixerStatus, "pending")))
        .orderBy(desc(artistProfiles.fixerRequestedAt))
        .limit(5),
    ]);
    const activities = [
      ...recentUsers.map((user) => ({
        type: "success",
        action: `New user registered: ${user.email || user.username || "unknown"}`,
        user: "System",
        time: formatTimeAgo(user.createdAt),
        timestamp: user.createdAt,
      })),
      ...recentReleases.map((release) => ({
        type: "info",
        action: `Release submitted: ${release.title}`,
        user: "System",
        time: formatTimeAgo(release.createdAt),
        timestamp: release.createdAt,
      })),
      ...pendingFixers.map((fixer) => ({
        type: "warning",
        action: `Artist fixer request pending: ${fixer.artistName}`,
        user: "System",
        time: formatTimeAgo(fixer.fixerRequestedAt),
        timestamp: fixer.fixerRequestedAt,
      })),
    ]
      .sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime())
      .slice(0, limitNum);

    res.json(activities);
  } catch (error) {
    logger.warn({ err: error }, "Error fetching activity:");
    res.status(500).json({ error: "Failed to fetch activity" });
  }
});

adminRouter?.post(
  "/users/:userId/email",
  adminEmailLimiter,
  async (req, res) => {
    try {
      const { userId } = req.params as Record<string, string>;
      const { subject, message } = req.body;

      if (!subject || !message) {
        return res
          .status(400)
          .json({ error: "Subject and message are required" });
      }

      const targetUser = await db
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      if (!targetUser?.length) {
        return res.status(404).json({ error: "User not found" });
      }

      logger.info(
        `Admin ${req.user?.email} initiated email to ${targetUser[0].email}: ${subject}`,
      );

      res.json({
        success: true,
        message:
          "Email request logged. Note: Email delivery requires SendGrid configuration.",
        recipient: targetUser[0].email,
      });
    } catch (error) {
      logger.warn({ err: error }, "Error processing email request:");
      res.status(500).json({ error: "Failed to process email request" });
    }
  },
);

function formatTimeAgo(date: Date | null): string {
  if (!date) return "Unknown";
  const now = new Date();
  const diff = now?.getTime() - new Date(date).getTime();
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);

  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  return `${days}d ago`;
}

function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

// ============================================================================
// FINANCIAL CONFIG — Admin-editable rates and settings
// ============================================================================

// GET /api/admin/financial-config/royalty-rates
adminRouter?.get("/financial-config/royalty-rates", async (_req, res) => {
  try {
    const rates = await db
      .select()
      .from(platformRoyaltyRates)
      .orderBy(platformRoyaltyRates.displayName)
      .limit(100);
    res.json({ success: true, rates });
  } catch (err) {
    logger.warn({ err: err }, "Error fetching royalty rates:");
    res.status(500).json({ error: "Failed to fetch royalty rates" });
  }
});

// PATCH /api/admin/financial-config/royalty-rates/:id
adminRouter?.patch("/financial-config/royalty-rates/:id", async (req, res) => {
  try {
    const id = parseInt((req.params.id as string), 10);
    if (isNaN(id) || id <= 0)
      return res.status(400).json({ error: "Invalid rate ID" });
    const { baseRatePerStream, premiumMultiplier, notes } = req.body;
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (baseRatePerStream !== undefined) {
      const rate = Number(baseRatePerStream);
      if (!Number.isFinite(rate) || rate < 0) {
        return res.status(400).json({ error: "baseRatePerStream must be a non-negative number" });
      }
      updates.baseRatePerStream = rate;
    }
    if (premiumMultiplier !== undefined) {
      const multiplier = Number(premiumMultiplier);
      if (!Number.isFinite(multiplier) || multiplier < 0) {
        return res.status(400).json({ error: "premiumMultiplier must be a non-negative number" });
      }
      updates.premiumMultiplier = multiplier;
    }
    if (notes !== undefined) updates.notes = notes;

    const [updated] = await db
      .update(platformRoyaltyRates)
      .set(updates)
      .where(eq(platformRoyaltyRates.id, id))
      .returning();

    if (!updated) return res.status(404).json({ error: "Rate not found" });
    res.json({ success: true, rate: updated });
  } catch (err) {
    logger.warn({ err: err }, "Error updating royalty rate:");
    res.status(500).json({ error: "Failed to update royalty rate" });
  }
});

// GET /api/admin/financial-config/tax-treaties
adminRouter?.get("/financial-config/tax-treaties", async (_req, res) => {
  try {
    const treaties = await db
      .select()
      .from(taxTreatyRates)
      .orderBy(taxTreatyRates.countryName)
      .limit(200);
    res.json({ success: true, treaties });
  } catch (err) {
    logger.warn({ err: err }, "Error fetching tax treaty rates:");
    res.status(500).json({ error: "Failed to fetch tax treaty rates" });
  }
});

// PATCH /api/admin/financial-config/tax-treaties/:id
adminRouter?.patch("/financial-config/tax-treaties/:id", async (req, res) => {
  try {
    const id = parseInt((req.params.id as string), 10);
    if (isNaN(id) || id <= 0)
      return res.status(400).json({ error: "Invalid treaty ID" });
    const { withholdingRate, treatyRate, hasTreaty, notes } = req.body;
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (withholdingRate !== undefined) {
      const rate = Number(withholdingRate);
      if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
        return res.status(400).json({ error: "withholdingRate must be a number between 0 and 1" });
      }
      updates.withholdingRate = rate;
    }
    if (treatyRate !== undefined) {
      const rate = Number(treatyRate);
      if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
        return res.status(400).json({ error: "treatyRate must be a number between 0 and 1" });
      }
      updates.treatyRate = rate;
    }
    if (hasTreaty !== undefined) {
      if (typeof hasTreaty !== "boolean") {
        return res.status(400).json({ error: "hasTreaty must be a boolean" });
      }
      updates.hasTreaty = hasTreaty;
    }
    if (notes !== undefined) updates.notes = notes;

    const [updated] = await db
      .update(taxTreatyRates)
      .set(updates)
      .where(eq(taxTreatyRates.id, id))
      .returning();

    if (!updated) return res.status(404).json({ error: "Treaty not found" });
    res.json({ success: true, treaty: updated });
  } catch (err) {
    logger.warn({ err: err }, "Error updating tax treaty rate:");
    res.status(500).json({ error: "Failed to update tax treaty rate" });
  }
});

// GET /api/admin/financial-config/label-settings
adminRouter?.get("/financial-config/label-settings", async (_req, res) => {
  try {
    const settings = await db
      .select()
      .from(labelSettings)
      .orderBy(labelSettings.key)
      .limit(200);
    res.json({ success: true, settings });
  } catch (err) {
    logger.warn({ err: err }, "Error fetching label settings:");
    res.status(500).json({ error: "Failed to fetch label settings" });
  }
});

// PATCH /api/admin/financial-config/label-settings/:key
adminRouter?.patch("/financial-config/label-settings/:key", async (req, res) => {
  try {
    const { key } = req.params as Record<string, string>;
    const { value } = req.body;
    if (typeof key !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(key)) {
      return res.status(400).json({ error: "Invalid setting key" });
    }
    if (typeof value !== "string" || value.length > 10_000) {
      return res.status(400).json({ error: "value must be a string up to 10000 characters" });
    }

    const [updated] = await db
      .update(labelSettings)
      .set({ value, updatedAt: new Date() })
      .where(eq(labelSettings.key, key))
      .returning();

    if (!updated) {
      // Upsert if key doesn't exist
      const [inserted] = await db
        .insert(labelSettings)
        .values({ key, value })
        .returning();
      return res.json({ success: true, setting: inserted });
    }
    res.json({ success: true, setting: updated });
  } catch (err) {
    logger.warn({ err: err }, "Error updating label setting:");
    res.status(500).json({ error: "Failed to update label setting" });
  }
});

// ─── Chain Error Auto-Fixer ───────────────────────────────────────────────────

adminRouter.get("/chain-fixer/status", async (_req, res) => {
  try {
    res.json(chainErrorAutoFixer.getStatus());
  } catch (err) {
    logger.warn({ err: err }, "Admin route error:");
    res.status(500).json({ error: (err as Error).message });
  }
});

adminRouter.post("/chain-fixer/reset/:patternId", async (req, res) => {
  try {
    const ok = chainErrorAutoFixer.resetPattern((req.params.patternId as string));
    res.json({ success: ok });
  } catch (err) {
    logger.warn({ err: err }, "Admin route error:");
    res.status(500).json({ error: (err as Error).message });
  }
});

// Autofix directive — the operating charter for all automated fix surfaces.
adminRouter.get("/autofix/directive", async (_req, res) => {
  try {
    const { getAutofixDirective, getAutofixDirectiveSummary } = await import(
      "../services/autofixDirective.js"
    );
    res.json({
      ...getAutofixDirectiveSummary(),
      directive: getAutofixDirective(),
    });
  } catch (err) {
    logger.warn({ err: err }, "Admin route error:");
    res.status(500).json({ error: (err as Error).message });
  }
});

// Directive execution status — the latest honest cycle report (probes,
// error classification, measured scorecard).
adminRouter.get("/autofix/directive/status", async (_req, res) => {
  try {
    const { directiveExecutor } = await import(
      "../services/directiveExecutor.js"
    );
    const report = directiveExecutor.getLastReport();
    res.json(
      report ?? { message: "No cycle completed yet — executor may be starting" },
    );
  } catch (err) {
    logger.warn({ err: err }, "Admin route error:");
    res.status(500).json({ error: (err as Error).message });
  }
});

// Error knowledge base — what the platform knows how to recognise, what it can
// genuinely self-heal, and what it must escalate to a human.
adminRouter.get("/knowledge-base", async (_req, res) => {
  try {
    const {
      ERROR_KNOWLEDGE_BASE,
      getKnowledgeBaseSummary,
      getEscalationClasses,
    } = await import("../services/errorKnowledgeBase.js");
    res.json({
      summary: getKnowledgeBaseSummary(),
      // Classes that page a human even when the symptom is suppressed.
      escalation: getEscalationClasses().map((e) => ({
        id: e.id,
        title: e.title,
        severity: e.severity,
        impact: e.impact,
        fix: e.fix,
      })),
      entries: ERROR_KNOWLEDGE_BASE.map((e) => ({
        id: e.id,
        title: e.title,
        category: e.category,
        severity: e.severity,
        remediation: e.remediation,
        autoRemediable: e.autoRemediable,
        rootCause: e.rootCause,
        impact: e.impact,
        fix: e.fix,
        verifyBy: e.verifyBy ?? null,
        precursorOf: e.precursorOf ?? [],
      })),
    });
  } catch (err) {
    logger.warn({ err: err }, "Admin route error:");
    res.status(500).json({ error: (err as Error).message });
  }
});

// Classify an arbitrary error string against the knowledge base.
adminRouter.post("/knowledge-base/classify", async (req, res) => {
  try {
    const { message } = req.body ?? {};
    if (!message || typeof message !== "string") {
      return res.status(400).json({ error: "message (string) is required" });
    }
    const { classifyError, explainUnknownError, getDownstreamClasses } =
      await import("../services/errorKnowledgeBase.js");
    const matches = classifyError(message);
    if (matches.length === 0) {
      return res.json({ recognised: false, ...explainUnknownError(message) });
    }
    res.json({
      recognised: true,
      matches: matches.map((m) => ({
        id: m.id,
        title: m.title,
        severity: m.severity,
        category: m.category,
        remediation: m.remediation,
        autoRemediable: m.autoRemediable,
        rootCause: m.rootCause,
        impact: m.impact,
        fix: m.fix,
        downstream: getDownstreamClasses(m.id).map((d) => d.id),
      })),
    });
  } catch (err) {
    logger.warn({ err: err }, "Admin route error:");
    res.status(500).json({ error: (err as Error).message });
  }
});

adminRouter.post("/chain-fixer/force-check", async (req, res) => {
  try {
    const { message } = req.body;
    if (!message) return res.status(400).json({ error: "message is required" });
    chainErrorAutoFixer.forceCheck(message);
    res.json({ success: true });
  } catch (err) {
    logger.warn({ err: err }, "Admin route error:");
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── Platform Auto-Fixer routes ──────────────────────────────────────────────

adminRouter.get("/platform-fixer/status", async (_req, res) => {
  try {
    res.json(platformAutoFixer.getStatus());
  } catch (err) {
    logger.warn({ err: err }, "Admin route error:");
    res.status(500).json({ error: (err as Error).message });
  }
});

adminRouter.get("/platform-fixer/subsystems", async (_req, res) => {
  try {
    res.json(platformAutoFixer.getSubsystems());
  } catch (err) {
    logger.warn({ err: err }, "Admin route error:");
    res.status(500).json({ error: (err as Error).message });
  }
});

adminRouter.get("/platform-fixer/patches", async (_req, res) => {
  try {
    res.json(platformAutoFixer.getPatches());
  } catch (err) {
    logger.warn({ err: err }, "Admin route error:");
    res.status(500).json({ error: (err as Error).message });
  }
});

adminRouter.get("/platform-fixer/incidents", async (_req, res) => {
  try {
    res.json(platformAutoFixer.getIncidents());
  } catch (err) {
    logger.warn({ err: err }, "Admin route error:");
    res.status(500).json({ error: (err as Error).message });
  }
});

adminRouter.post("/platform-fixer/scan", async (_req, res) => {
  try {
    await platformAutoFixer.runFullScan();
    res.json({ success: true, status: platformAutoFixer.getStatus() });
  } catch (err) {
    logger.warn({ err: err }, "Admin route error:");
    res.status(500).json({ error: (err as Error).message });
  }
});

adminRouter.post("/platform-fixer/probe/:name", async (req, res) => {
  try {
    const result = await platformAutoFixer.forceProbe(
      req.params.name as unknown as Record<string, unknown>,
    );
    if (!result)
      return res
        .status(404)
        .json({ error: `Unknown subsystem: ${(req.params.name as string)}` });
    res.json(result);
  } catch (err) {
    logger.warn({ err: err }, "Admin route error:");
    res.status(500).json({ error: (err as Error).message });
  }
});

adminRouter.post("/platform-fixer/patch/:id/revert", async (req, res) => {
  try {
    const ok = await platformAutoFixer.revertPatch((req.params.id as string), "admin request");
    if (!ok)
      return res
        .status(409)
        .json({ error: "Patch could not be reverted: it is missing, inactive, or its rollback action failed" });
    res.json({ success: true });
  } catch (err) {
    logger.warn({ err: err }, "Admin route error:");
    res.status(500).json({ error: (err as Error).message });
  }
});

adminRouter.get("/platform-fixer/degraded-routes", async (_req, res) => {
  try {
    res.json({ degradedRoutes: platformAutoFixer.getDegradedRoutes() });
  } catch (err) {
    logger.warn({ err: err }, "Admin route error:");
    res.status(500).json({ error: (err as Error).message });
  }
});

// ── PERMANENT FIX REGISTRY ──────────────────────────────────────────────────
// Shows all permanent improvements accumulated across sessions: which constants
// have been raised, by how much, and why.  This is the record of the codebase
// getting better over time.

adminRouter.get("/permanent-fixes", async (_req, res) => {
  try {
    res.json(permanentFixRegistry.getStatus());
  } catch (err) {
    logger.warn({ err: err }, "Admin route error:");
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── System Intelligence endpoints ────────────────────────────────────────────
adminRouter.get("/intelligence/status", (_req, res) => {
  try {
    res.json(systemIntelligence.getStatus());
  } catch (err) {
    logger.warn({ err }, "[IntelligenceRoute] /status error");
    res.status(500).json({ error: "Intelligence layer unavailable" });
  }
});

adminRouter.get("/intelligence/narrative", (_req, res) => {
  try {
    res.json(systemIntelligence.narrateSystemState());
  } catch (err) {
    logger.warn({ err }, "[IntelligenceRoute] /narrative error");
    res.status(500).json({ error: "Intelligence layer unavailable" });
  }
});

adminRouter.get("/intelligence/insights", (_req, res) => {
  try {
    const insights = systemIntelligence.getInsights();
    res.json({ insights, count: insights.length, generatedAt: Date.now() });
  } catch (err) {
    logger.warn({ err }, "[IntelligenceRoute] /insights error");
    res.status(500).json({ error: "Intelligence layer unavailable" });
  }
});

adminRouter.get("/intelligence/security", (_req, res) => {
  try {
    res.json(systemIntelligence.getSecurityReport());
  } catch (err) {
    logger.warn({ err }, "[IntelligenceRoute] /security error");
    res.status(500).json({ error: "Intelligence layer unavailable" });
  }
});

adminRouter.get("/intelligence/events", (req, res) => {
  try {
    const limit = Math.min(
      500,
      Math.max(10, parseInt(String(req.query.limit ?? "100"), 10)),
    );
    const events = systemIntelligence.getEventWindow(limit);
    res.json({
      events,
      count: events.length,
      windowMinutes: 10,
      generatedAt: Date.now(),
    });
  } catch (err) {
    logger.warn({ err }, "[IntelligenceRoute] /events error");
    res.status(500).json({ error: "Intelligence layer unavailable" });
  }
});

adminRouter.post("/intelligence/analyze", (req, res) => {
  try {
    const body = req.body as Record<string, unknown>;
    const text = typeof body.text === "string" ? body.text.slice(0, 2000) : "";
    if (!text) {
      return res
        .status(400)
        .json({ error: 'Provide { "text": "..." } in request body' });
    }
    const understandings = systemIntelligence?.analyzeCurrentState();
    const narrative = systemIntelligence?.narrateSystemState();
    const hintedClass = /pdim.*5\d\d|5\d\d.*pdim/i?.test(text)
      ? "pdim_cold_start"
      : /lua.*executor|luaexecutor/i?.test(text)
        ? "lua_executor_saturation"
        : /missing lock|bullmq.*lock/i?.test(text)
          ? "bullmq_lock_race"
          : /heap|memory|oom/i?.test(text)
            ? "memory_pressure"
            : /sql|injection|union.*select/i?.test(text?.toLowerCase())
              ? "sql_injection"
              : /xss|<script|javascript:/i?.test(text?.toLowerCase())
                ? "xss_attempt"
                : /\.\.\/|path.*travers/i?.test(text?.toLowerCase())
                  ? "path_traversal"
                  : null;
    const hintedUnderstanding = hintedClass
      ? (understandings?.find((u) => u?.errorClass === hintedClass) ??
        understandings[0])
      : understandings[0];
    res.json({
      inputText: text.slice(0, 200) + (text?.length > 200 ? "…" : ""),
      mostLikelyUnderstanding: hintedUnderstanding ?? null,
      allActiveUnderstandings: understandings,
      narrative,
      analyzedAt: Date.now(),
    });
  } catch (err) {
    logger.warn({ err }, "[IntelligenceRoute] /analyze error");
    res.status(500).json({ error: "Intelligence layer unavailable" });
  }
});

// ── Sentry smoke-test ─────────────────────────────────────────────────────────
// POST /api/admin/sentry-test
// Admin-only endpoint that fires a controlled captureMessage so operators can
// verify the Sentry DSN is valid and events are arriving in the dashboard
// before relying on alerting in production.
//
// Response shape:
//   { dispatched: true,  flushed: true,  mode: "production" }  — event sent & flushed
//   { dispatched: true,  flushed: false, mode: "production" }  — sent but flush timed out
//   { dispatched: false, flushed: false, mode: "production", reason: "..." } — Sentry unavailable
//   { dispatched: false, flushed: false, mode: "development" } — Sentry intentionally off in dev
adminRouter.post("/sentry-test", async (_req: Request, res: Response) => {
  const isProduction =
    process.env.NODE_ENV === "production" || !!process.env.REPLIT_DEPLOYMENT;

  if (!isProduction) {
    logger.info("[SentryTest] Sentry is disabled in development — smoke-test skipped");
    return res.json({
      dispatched: false,
      flushed: false,
      mode: "development",
      message: "Sentry is intentionally disabled outside production. Deploy to verify the pipeline.",
    });
  }

  if (!Sentry) {
    logger.warn("[SentryTest] @sentry/node unavailable — cannot dispatch smoke-test");
    return res.status(503).json({
      dispatched: false,
      flushed: false,
      mode: "production",
      reason: "@sentry/node unavailable — check installation and restart the server",
    });
  }

  try {
    Sentry.captureMessage("sentry-smoke-test", {
      level: "info",
      extra: { triggeredBy: "admin-sentry-test", timestamp: new Date().toISOString() },
    });
    logger.info("[SentryTest] captureMessage dispatched, flushing…");

    const flushed = await Sentry.flush(5000).catch(() => false);

    if (flushed) {
      logger.info("[SentryTest] Sentry dispatch confirmed — event flushed successfully");
    } else {
      logger.warn("[SentryTest] Sentry flush timed out — event may still be queued");
    }

    return res.json({
      dispatched: true,
      flushed: !!flushed,
      mode: "production",
      message: flushed
        ? "Sentry dispatch confirmed. Check your Sentry project for the 'sentry-smoke-test' event."
        : "Event dispatched but flush timed out — it may still arrive. Check your Sentry project.",
    });
  } catch (err) {
    logger.warn({ err }, "[SentryTest] Unexpected error during smoke-test");
    return res.status(500).json({
      dispatched: false,
      flushed: false,
      mode: "production",
      reason: err instanceof Error ? err.message : String(err),
    });
  }
});

export default adminRouter;
