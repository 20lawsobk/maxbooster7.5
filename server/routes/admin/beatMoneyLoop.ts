/**
 * Beat Money Loop — Admin Routes
 *
 * All endpoints require admin role (requireAdmin middleware).
 * The loop runs as the admin account matched by ADMIN_EMAIL at startup.
 */

import { Router } from "express";
import { requireAdmin, require2FA } from "../../middleware/auth.js";
import { beatMoneyLoopService } from "../../services/beatMoneyLoopService.js";
import { db } from "../../db.js";
import { beatMoneyLoopCycles, beatMoneyLoopState } from "@shared/schema";
import { desc, eq, gte } from "drizzle-orm";
import { logger } from "../../logger.js";
import { z } from "zod";

const router = Router();

router.use(requireAdmin);
router.use(require2FA);

const cycleOverrides = z.object({
  genre: z.string().trim().min(1).max(100).optional(),
  mood: z.string().trim().min(1).max(100).optional(),
  key: z.string().trim().regex(/^[A-G](?:#|b)?(?:\s+(?:major|minor))?$/i).optional(),
}).strict();

router.get("/status", async (_req, res) => {
  try {
    const status = await beatMoneyLoopService.getStatus();
    res.json(status);
  } catch (err) {
    logger.warn({ err }, "[BeatMoneyLoop] /status failed");
    res.status(500).json({ error: "Failed to load status" });
  }
});

router.post("/enable", async (_req, res) => {
  try {
    const status = await beatMoneyLoopService?.enable();
    res.json({ ok: true, status });
  } catch (err) {
    logger.warn({ err }, "[BeatMoneyLoop] /enable failed");
    res.status(500).json({ error: (err as Error).message });
  }
});

router.post("/disable", async (_req, res) => {
  try {
    const status = await beatMoneyLoopService?.disable();
    res.json({ ok: true, status });
  } catch (err) {
    logger.warn({ err }, "[BeatMoneyLoop] /disable failed");
    res.status(500).json({ error: (err as Error).message });
  }
});

router.post("/run-now", async (req, res) => {
  // 202 Accepted pattern: a cycle can take 10+ minutes (MaxCore audio jobs have
  // no server-side timeouts). Holding the HTTP connection open would get killed
  // by the proxy (~120 s). Kick off the cycle in the background and return
  // immediately; the client tracks progress via GET /status and /cycles.
  //
  // Optional body: { genre, mood, key } to override the random scan selection.
  const parsed = cycleOverrides.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Invalid beat generation preferences", issues: parsed.error.issues });
  const { genre, mood, key } = parsed.data;
  const overrides = (genre || mood || key) ? { genre, mood, key } : undefined;
  try {
    if (beatMoneyLoopService.isCycleInFlight()) {
      return res.status(409).json({
        error: "A Beat Money Loop cycle is already in-flight",
      });
    }
    // Report success only after the cluster lock and the pending row exist.
    // Otherwise a second replica (or a double click) receives 202 for a cycle
    // that was rejected after the response was sent.
    let resolveClaim: (cycleId: string) => void = () => {};
    let rejectClaim: (error: Error) => void = () => {};
    const claimed = new Promise<string>((resolve, reject) => {
      resolveClaim = resolve;
      rejectClaim = reject;
    });
    let claimedCycleId: string | null = null;
    const run = beatMoneyLoopService.runCycle("manual", overrides, {
      onClaimed: (cycleId) => {
        claimedCycleId = cycleId;
        resolveClaim(cycleId);
      },
    });
    run
      .then((result) => {
        logger.info(
          `[BeatMoneyLoop] manual cycle finished: ${JSON.stringify(result)?.slice(0, 300)}`,
        );
      })
      .catch((err) => {
        logger.warn({ err }, "[BeatMoneyLoop] manual cycle failed");
        rejectClaim(err instanceof Error ? err : new Error(String(err)));
      });
    let cycleId: string | null;
    try {
      cycleId = await Promise.race([
        claimed,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000)),
      ]);
    } catch (claimError) {
      const message =
        claimError instanceof Error ? claimError.message : String(claimError);
      return res.status(409).json({ error: message });
    }
    if (!cycleId) {
      return res.status(409).json({
        error:
          "The cycle did not claim its database lock in time. Poll GET /api/admin/beat-money-loop/status before retrying.",
        ...(claimedCycleId ? { cycleId: claimedCycleId } : {}),
      });
    }
    res.status(202).json({
      ok: true,
      status: "started",
      cycleId,
      message:
        "Cycle started in background. Poll GET /api/admin/beat-money-loop/status for progress.",
    });
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    logger.warn({ err }, "[BeatMoneyLoop] /run-now failed");
    res.status(500).json({ error: msg });
  }
});

const settingsUpdateSchema = z.object({
  reviewBeforePost: z.boolean().optional(),
  fallbackBasePrice: z.number().min(9.99).max(500).optional(),
  licenseMultipliers: z.object({
    basic: z.number().min(0.5).max(5).optional(),
    premium: z.number().min(1).max(20).optional(),
    unlimited: z.number().min(1.5).max(50).optional(),
    exclusive: z.number().min(2).max(100).optional(),
  }).strict().optional(),
}).strict();

router.get("/settings", async (_req, res) => {
  try {
    const settings = await beatMoneyLoopService.getSettings();
    res.json({ ok: true, settings });
  } catch (err) {
    logger.warn({ err }, "[BeatMoneyLoop] GET /settings failed");
    res.status(500).json({ error: "Failed to load settings" });
  }
});

router.patch("/settings", async (req, res) => {
  const parsed = settingsUpdateSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid Beat Money Loop settings", issues: parsed.error.issues });
  }
  try {
    const updatedBy = (req as { user?: { id?: string } }).user?.id;
    const settings = await beatMoneyLoopService.updateSettings(parsed.data, updatedBy);
    res.json({ ok: true, settings });
  } catch (err) {
    logger.warn({ err }, "[BeatMoneyLoop] PATCH /settings failed");
    res.status(500).json({ error: "Failed to save settings" });
  }
});

router.post("/cycles/:cycleId/approve-post", async (req, res) => {
  const cycleId = String(req.params.cycleId || "").trim();
  if (!cycleId) {
    return res.status(400).json({ error: "cycleId is required" });
  }
  try {
    const result = await beatMoneyLoopService.approveAndPostCycle(cycleId);
    res.status(result.ok ? 200 : 409).json(result);
  } catch (err) {
    const message = (err as Error).message || "Failed to approve and post cycle";
    const statusCode = /not found/i.test(message)
      ? 404
      : /pending admin review/i.test(message)
        ? 409
        : 500;
    logger.warn({ err, cycleId }, "[BeatMoneyLoop] /approve-post failed");
    res.status(statusCode).json({ ok: false, error: message });
  }
});

router.get("/cycles", async (req, res) => {
  try {
    const limit = Math.min(
      200,
      Math.max(1, parseInt(String(req.query.limit ?? "50"), 10) || 50),
    );
    const cycles = await db
      .select()
      .from(beatMoneyLoopCycles)
      .orderBy(desc(beatMoneyLoopCycles.startedAt))
      .limit(limit);
    res.json({ cycles });
  } catch (err) {
    logger.warn({ err }, "[BeatMoneyLoop] /cycles failed");
    res.status(500).json({ error: "Failed to load cycles" });
  }
});

export default router;

// ── Loop Health Score ──────────────────────────────────────────────────────
//
// GET /api/admin/beat-money-loop/health-score
//
// Computes a single 0–100 "Loop Health Score" from four dimensions:
//   1. Success Rate        (40 pts) — successfulCycles / totalCycles
//   2. Revenue Momentum    (25 pts) — trailing-7-day revenue vs prior 7 days
//   3. Catalog Freshness   (20 pts) — cycles in last 7 days vs expected cadence
//   4. Marketplace Sale Velocity (15 pts) — completed marketplace orders in
//      the trailing week compared with the prior week
//
// Each dimension returns a 0–1 signal which is multiplied by its max points.
// Returns score, per-dimension breakdown, dragging factors, and fix actions.

router.get("/health-score", async (_req, res) => {
  try {
    // The score is an operator-facing current-state view, not a snapshot from
    // the scheduler's last heartbeat. Refresh real beat outcomes first; an
    // inability to refresh is surfaced as a 500 rather than presenting stale
    // revenue/conversion data as current.
    await beatMoneyLoopService.analyseRecentCycles();

    // Fetch loop state singleton
    const [state] = await db
      .select()
      .from(beatMoneyLoopState)
      .where(eq(beatMoneyLoopState.id, "singleton"))
      .limit(1);

    const now = new Date();
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const fourteenDaysAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

    // Recent cycles (last 14 days) for momentum calculations
    const recentCycles = await db
      .select()
      .from(beatMoneyLoopCycles)
      .where(gte(beatMoneyLoopCycles.startedAt, fourteenDaysAgo))
      .orderBy(desc(beatMoneyLoopCycles.startedAt))
      .limit(200);

    const last7 = recentCycles.filter(
      (c) => new Date(c.startedAt) >= sevenDaysAgo,
    );
    const prev7 = recentCycles.filter(
      (c) =>
        new Date(c.startedAt) >= fourteenDaysAgo &&
        new Date(c.startedAt) < sevenDaysAgo,
    );

    // ── Dimension 1: Success Rate (40 pts) ──
    const totalCycles = state?.totalCycles ?? 0;
    const successfulCycles = state?.successfulCycles ?? 0;
    const successRate =
      totalCycles > 0 ? successfulCycles / (totalCycles || 1) : 0;
    const successScore = Math.round(successRate * 40);

    // ── Dimension 2: Revenue Momentum (25 pts) ──
    const last7Revenue = last7.reduce((s, c) => s + (c.revenueCents ?? 0), 0);
    const prev7Revenue = prev7.reduce((s, c) => s + (c.revenueCents ?? 0), 0);
    let momentumSignal: number;
    if (prev7Revenue === 0 && last7Revenue === 0) {
      momentumSignal = 0;
    } else if (prev7Revenue === 0) {
      momentumSignal = 1;
    } else {
      // Cap at 2× growth = 100%
      momentumSignal = Math.min(last7Revenue / prev7Revenue, 2) / 2;
    }
    const momentumScore = Math.round(momentumSignal * 25);

    // ── Dimension 3: Catalog Freshness (20 pts) ──
    // Expected: at least 1 successful cycle every 6 hours (4/day = 28/week)
    const expectedCyclesPerWeek = 28;
    const listingSuccessStatuses = new Set([
      "completed", // historical status: promotion completed, sale unverified
      "listed",
      "awaiting_sale",
      "sold",
    ]);
    const last7Successful = last7.filter((c) =>
      listingSuccessStatuses.has(c.status ?? ""),
    ).length;
    const freshnessSignal = Math.min(
      last7Successful / expectedCyclesPerWeek,
      1,
    );
    const freshnessScore = Math.round(freshnessSignal * 20);

    // ── Dimension 4: Completed marketplace sales (15 pts) ──
    // Only cycles linked to a settled marketplace order count as sales.
    const totalPlays = recentCycles.reduce((s, c) => s + (c.plays ?? 0), 0);
    const totalDownloads = recentCycles.reduce(
      (s, c) => s + (c.downloads ?? 0),
      0,
    );
    const last7CompletedSales = last7.filter((c) => c.status === "sold").length;
    const prev7CompletedSales = prev7.filter((c) => c.status === "sold").length;
    let saleVelocitySignal: number;
    if (last7CompletedSales === 0 && prev7CompletedSales === 0) {
      saleVelocitySignal = 0;
    } else if (prev7CompletedSales === 0) {
      saleVelocitySignal = 1;
    } else {
      saleVelocitySignal =
        Math.min(last7CompletedSales / prev7CompletedSales, 2) / 2;
    }
    const saleVelocityScore = Math.round(saleVelocitySignal * 15);

    const totalScore =
      successScore + momentumScore + freshnessScore + saleVelocityScore;

    // ── Dragging factors + fix actions ──
    const draggingFactors: Array<{ dimension: string; message: string; fix: string; fixAction: string }> = [];

    if (successScore < 24) {
      const failCount = (state?.consecutiveFailures ?? 0);
      draggingFactors.push({
        dimension: "Success Rate",
        message: `Only ${Math.round(successRate * 100)}% of cycles create a marketplace listing (${failCount} consecutive failures)`,
        fix: "Run a manual cycle to reset failures",
        fixAction: "run-now",
      });
    }
    if (momentumScore < 15) {
      draggingFactors.push({
        dimension: "Revenue Momentum",
        message:
          prev7Revenue > 0
            ? `Revenue down ${Math.round((1 - momentumSignal * 2) * 100)}% vs last week`
            : "No revenue generated in the last 14 days",
        fix: "Enable advertising on new cycles or lower beat prices",
        fixAction: "enable",
      });
    }
    if (freshnessScore < 12) {
      draggingFactors.push({
        dimension: "Catalog Freshness",
        message: `Only ${last7Successful} new beats added this week (target: ${expectedCyclesPerWeek})`,
        fix: "Enable the loop or shorten the run cadence",
        fixAction: "enable",
      });
    }
    if (saleVelocityScore < 9) {
      draggingFactors.push({
        dimension: "Marketplace Sale Velocity",
        message:
          last7CompletedSales > 0 || prev7CompletedSales > 0
            ? `${last7CompletedSales} completed marketplace sale${last7CompletedSales === 1 ? "" : "s"} this week; ${prev7CompletedSales} the prior week`
            : "No completed marketplace sales in the last 14 days",
        fix: "Review marketplace listing visibility and pricing; another generation cycle cannot guarantee a buyer",
        fixAction: "review-marketplace",
      });
    }

    const grade =
      totalScore >= 85
        ? "A"
        : totalScore >= 70
          ? "B"
          : totalScore >= 50
            ? "C"
            : totalScore >= 30
              ? "D"
              : "F";

    res.json({
      score: totalScore,
      grade,
      enabled: state?.enabled ?? false,
      dimensions: {
        successRate: {
          score: successScore,
          max: 40,
          signal: successRate,
          label: "Success Rate",
        },
        revenueMomentum: {
          score: momentumScore,
          max: 25,
          signal: momentumSignal,
          label: "Revenue Momentum",
        },
        catalogFreshness: {
          score: freshnessScore,
          max: 20,
          signal: freshnessSignal,
          label: "Catalog Freshness",
        },
        payoutVelocity: {
          score: saleVelocityScore,
          max: 15,
          signal: saleVelocitySignal,
          label: "Marketplace Sale Velocity",
        },
      },
      draggingFactors,
      snapshot: {
        totalCycles,
        successfulCycles,
        totalRevenueCents: state?.totalRevenueCents ?? 0,
        last7RevenueCents: last7Revenue,
        prev7RevenueCents: prev7Revenue,
        last7Successful,
        last7CompletedSales,
        prev7CompletedSales,
        totalPlays,
        totalDownloads,
      },
    });
  } catch (err) {
    logger.warn({ err }, "[BeatMoneyLoop] /health-score failed");
    res.status(500).json({ error: "Failed to compute health score" });
  }
});
