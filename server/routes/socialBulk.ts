import { Router } from "express";
import { z } from "zod";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "../db.js";
import {
  bulkSchedulePostSchema,
  bulkValidatePostSchema,
  posts,
  scheduledPostBatches,
  socialAccounts,
  socialCampaigns,
  type BulkPost,
} from "@shared/schema";
import { logger } from "../logger.js";
import { requireAuth } from "../middleware/auth.js";
import {
  checkBulkPosts,
  summarizeBatch,
  type BulkIssue,
} from "../services/bulkPostValidation.js";
import { socialQueueService } from "../services/socialQueueService.js";

const router = Router();

/** Rows that point at an account or campaign the user does not own. */
async function ownershipIssues(
  userId: string,
  rows: readonly BulkPost[],
): Promise<BulkIssue[]> {
  const unique = (field: "socialAccountId" | "campaignId") => [
    ...new Set(rows.flatMap((row) => row[field] ?? [])),
  ];
  const accountIds = unique("socialAccountId");
  const campaignIds = unique("campaignId");
  const [accounts, campaigns] = await Promise.all([
    accountIds.length
      ? db
          .select({ id: socialAccounts.id, platform: socialAccounts.platform })
          .from(socialAccounts)
          .where(
            and(
              inArray(socialAccounts.id, accountIds),
              eq(socialAccounts.userId, userId),
            ),
          )
      : [],
    campaignIds.length
      ? db
          .select({ id: socialCampaigns.id })
          .from(socialCampaigns)
          .where(
            and(
              inArray(socialCampaigns.id, campaignIds),
              eq(socialCampaigns.userId, userId),
            ),
          )
      : [],
  ]);
  const platformOf = new Map<string, string>(
    accounts.map((a) => [a.id, a.platform]),
  );
  const ownedCampaigns = new Set(campaigns.map((c) => c.id));
  return rows.flatMap((row, index) => {
    const issues: BulkIssue[] = [];
    if (row.socialAccountId) {
      const platform = platformOf.get(row.socialAccountId);
      if (!platform)
        issues.push({
          index,
          field: "socialAccountId",
          message: "Social account not found",
        });
      else if (platform.toLowerCase() !== row.platform.trim().toLowerCase())
        issues.push({
          index,
          field: "socialAccountId",
          message: `That account is on ${platform}`,
        });
    }
    if (row.campaignId && !ownedCampaigns.has(row.campaignId))
      issues.push({
        index,
        field: "campaignId",
        message: "Campaign not found",
      });
    return issues;
  });
}

function reply(
  res: import("express").Response,
  error: unknown,
  message: string,
) {
  if (error instanceof z.ZodError)
    return res
      .status(400)
      .json({ error: "Validation failed", details: error.issues });
  logger.error({ err: error }, message);
  return res.status(500).json({ error: message });
}

router.post("/validate", requireAuth, async (req, res) => {
  try {
    const { posts: rows } = bulkValidatePostSchema.parse(req.body);
    const { errors, warnings } = checkBulkPosts(rows);
    errors.push(...(await ownershipIssues(req.user!.id, rows)));
    return res.json({
      valid: errors.length === 0,
      totalPosts: rows.length,
      errors,
      warnings,
    });
  } catch (error) {
    return reply(res, error, "Could not validate the posts");
  }
});

router.post("/schedule", requireAuth, async (req, res) => {
  try {
    const userId = req.user!.id;
    const { posts: rows, name, metadata } = bulkSchedulePostSchema.parse(
      req.body,
    );
    const { errors } = checkBulkPosts(rows);
    errors.push(...(await ownershipIssues(userId, rows)));
    if (errors.length)
      return res.status(400).json({ error: "Validation failed", errors });

    const now = new Date();
    // Batch and posts are saved together, so a failure leaves neither behind.
    const { batch, saved } = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(scheduledPostBatches)
        .values({
          userId,
          name: name ?? `Bulk schedule ${now.toISOString().slice(0, 16)}`,
          status: "processing",
          metadata: metadata ?? {},
        })
        .returning();
      const inserted = await tx
        .insert(posts)
        .values(
          rows.map((row) => ({
            userId,
            batchId: created.id,
            campaignId: row.campaignId ?? null,
            socialAccountId: row.socialAccountId ?? null,
            platform: row.platform.trim().toLowerCase(),
            content: row.content,
            mediaUrls: row.mediaUrls ?? [],
            status: "scheduled",
            scheduledAt: row.scheduledAt ? new Date(row.scheduledAt) : now,
          })),
        )
        .returning();
      await tx
        .update(scheduledPostBatches)
        .set({ postIds: inserted.map((post) => post.id) })
        .where(eq(scheduledPostBatches.id, created.id));
      return { batch: created, saved: inserted };
    });

    const queued = await Promise.allSettled(
      saved.map((post) =>
        socialQueueService.addSocialPostJob({
          postId: post.id,
          batchId: batch.id,
          platform: post.platform,
          content: post.content ?? "",
          mediaUrls: post.mediaUrls ?? [],
          socialAccountId: post.socialAccountId ?? undefined,
          campaignId: post.campaignId ?? undefined,
          scheduledAt: post.scheduledAt ?? now,
        } as Parameters<typeof socialQueueService.addSocialPostJob>[0]),
      ),
    );
    const failures = queued.flatMap((result, index) =>
      result.status === "rejected" ? [{ index, reason: result.reason }] : [],
    );
    if (failures.length) {
      logger.error(
        { err: failures[0].reason, batchId: batch.id, failed: failures.length },
        "Some bulk posts could not be queued",
      );
      await db
        .update(posts)
        .set({ status: "failed" })
        .where(
          and(
            inArray(posts.id, failures.map(({ index }) => saved[index].id)),
            eq(posts.status, "scheduled"),
          ),
        );
    }
    return res.status(failures.length === saved.length ? 503 : 201).json({
      success: failures.length === 0,
      batchId: batch.id,
      totalPosts: saved.length,
      queuedPosts: saved.length - failures.length,
      failed: failures.map(({ index }) => ({
        index,
        message: "This post could not be queued",
      })),
    });
  } catch (error) {
    return reply(res, error, "Could not schedule the posts");
  }
});

router.get("/status/:batchId", requireAuth, async (req, res) => {
  try {
    const userId = req.user!.id;
    const batchId = String(req.params.batchId);
    const [batch] = await db
      .select()
      .from(scheduledPostBatches)
      .where(
        and(
          eq(scheduledPostBatches.id, batchId),
          eq(scheduledPostBatches.userId, userId),
        ),
      )
      .limit(1);
    if (!batch) return res.status(404).json({ error: "Batch not found" });
    const rows = await db
      .select()
      .from(posts)
      .where(and(eq(posts.batchId, batchId), eq(posts.userId, userId)))
      .orderBy(posts.scheduledAt)
      .limit(500);
    return res.json({
      batchId: batch.id,
      name: batch.name,
      createdAt: batch.createdAt,
      ...summarizeBatch(batch.status, rows.map((post) => post.status)),
      posts: rows.map(({ id, platform, status, scheduledAt, publishedAt }) => ({
        id,
        platform,
        status,
        scheduledAt,
        publishedAt,
      })),
    });
  } catch (error) {
    return reply(res, error, "Could not read the batch");
  }
});

router.delete("/:batchId", requireAuth, async (req, res) => {
  try {
    const cancelled = await socialQueueService.cancelBatch(
      String(req.params.batchId),
      req.user!.id,
    );
    if (!cancelled)
      return res
        .status(404)
        .json({ error: "Batch not found or already finished" });
    return res.json({ success: true });
  } catch (error) {
    return reply(res, error, "Could not cancel the batch");
  }
});

router.get("/batches", requireAuth, async (req, res) => {
  try {
    const userId = req.user!.id;
    const whole = (value: unknown, fallback: number, max: number) => {
      const raw = parseInt(String(value), 10);
      return Math.min(max, Math.max(1, Number.isFinite(raw) && raw !== 0 ? raw : fallback));
    };
    const page = whole(req.query.page, 1, 1000);
    const pageSize = whole(req.query.pageSize, 50, 100);
    const batches = await db
      .select()
      .from(scheduledPostBatches)
      .where(eq(scheduledPostBatches.userId, userId))
      .orderBy(desc(scheduledPostBatches.createdAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    const statuses = batches.length
      ? await db
          .select({ batchId: posts.batchId, status: posts.status })
          .from(posts)
          .where(
            and(
              inArray(posts.batchId, batches.map((batch) => batch.id)),
              eq(posts.userId, userId),
            ),
          )
      : [];
    return res.json({
      page,
      pageSize,
      batches: batches.map((batch) => ({
        id: batch.id,
        name: batch.name,
        createdAt: batch.createdAt,
        ...summarizeBatch(
          batch.status,
          statuses.flatMap((row) =>
            row.batchId === batch.id ? [row.status] : [],
          ),
        ),
      })),
    });
  } catch (error) {
    return reply(res, error, "Could not list the batches");
  }
});

router.get("/status", requireAuth, async (req, res) => {
  try {
    const stats = await socialQueueService.getQueueStats(req.user!.id);
    return res.json({
      status: "ready",
      queuedPosts: stats.socialPosts.waiting,
      processingPosts: stats.socialPosts.active,
      source: "persisted-work",
    });
  } catch (error) {
    return reply(res, error, "Could not read the queue");
  }
});

export default router;
