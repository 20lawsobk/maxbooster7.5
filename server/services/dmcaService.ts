// @ts-nocheck
import { db } from "../db.js";
import { dmcaNotices, dmcaStrikes, legalHolds, users, projects, type DmcaNotice as DMCANotice, type DmcaStrike as DMCAStrike, type LegalHold } from "@shared/schema";
import { eq, and, desc, count } from "drizzle-orm";
import { logger } from "../logger.js";
import { senderEmail } from "../config/appAddress.js";
import { emailService } from "./emailService.js";
import { notificationService } from "./notificationService.js";
import {
  isActiveDmcaStrike,
  planCounterNoticeEmailAttempt,
  type CounterNoticeEmailState,
} from "./dmcaRules.js";

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}

export type DMCANoticeType = "takedown" | "counter";
export type DMCANoticeStatus =
  | "pending"
  | "processed"
  | "disputed"
  | "restored"
  | "rejected";
export type DMCAContentType = "track" | "artwork" | "video" | "other";

export interface DMCANoticeSubmission {
  type: DMCANoticeType;
  contentId: string;
  contentType: DMCAContentType;
  claimantName: string;
  claimantEmail: string;
  claimantAddress: string;
  claimantPhone?: string;
  originalWorkUrl: string;
  originalWorkDescription?: string;
  infringingUrl?: string;
  signature: string;
  goodFaithStatement: boolean;
  accuracyStatement: boolean;
  perjuryStatement: boolean;
}

export interface CounterNoticeSubmission {
  originalNoticeId: string;
  claimantName: string;
  claimantEmail: string;
  claimantAddress: string;
  counterNoticeReason: string;
  signature: string;
  goodFaithStatement: boolean;
  perjuryStatement: boolean;
}

export interface StrikeInfo {
  userId: string;
  activeStrikes: number;
  totalStrikes: number;
  strikes: DMCAStrike[];
  isRepeatInfringer: boolean;
  accountStatus: "good_standing" | "warned" | "suspended" | "terminated";
}

export interface LegalHoldRequest {
  contentId: string;
  contentType: string;
  holdReason: string;
  holdType: "dmca" | "legal" | "investigation" | "preservation";
  dmcaNoticeId?: string;
  userId?: string;
}

const MAX_STRIKES = 3;
const STRIKE_EXPIRATION_DAYS = 365;
const COUNTER_NOTICE_WAIT_DAYS = 10;

export class DMCAService {
  async submitNotice(submission: DMCANoticeSubmission): Promise<DMCANotice> {
    if (
      !submission?.goodFaithStatement ||
      !submission?.accuracyStatement ||
      !submission?.perjuryStatement
    ) {
      throw new Error("All required statements must be affirmed");
    }

    if (!this.isValidEmail(submission?.claimantEmail)) {
      throw new Error("Invalid claimant email address");
    }

    const contentOwner = await this.findContentOwner(
      submission?.contentId,
      submission?.contentType,
    );

    const [notice] = await db
      .insert(dmcaNotices)
      .values({
        type: submission.type,
        status: "pending",
        contentId: submission.contentId,
        contentType: submission.contentType,
        contentOwnerId: contentOwner?.id ?? null,
        claimantName: submission.claimantName,
        claimantEmail: submission.claimantEmail,
        claimantAddress: submission.claimantAddress,
        claimantPhone: submission.claimantPhone,
        originalWorkUrl: submission.originalWorkUrl,
        originalWorkDescription: submission.originalWorkDescription,
        infringingUrl: submission.infringingUrl,
        signature: submission.signature,
        goodFaithStatement: submission.goodFaithStatement,
        accuracyStatement: submission.accuracyStatement,
        perjuryStatement: submission.perjuryStatement,
      } as any)
      .returning();

    logger.info(`DMCA notice submitted: ${notice?.id}, type: ${(notice as any)?.type}`);

    await this.notifyContentOwner(notice);
    await this.notifyAdministrators(notice);

    return notice;
  }

  async submitCounterNotice(
    submission: CounterNoticeSubmission,
  ): Promise<DMCANotice> {
    const originalNotice = await this.getNotice(submission?.originalNoticeId);
    if (!originalNotice) {
      throw new Error("Original DMCA notice not found");
    }

    if (originalNotice?.type !== "takedown") {
      throw new Error("Can only counter a takedown notice");
    }

    const [existingCounterNotice] = await db
      .select()
      .from(dmcaNotices)
      .where(and(
        eq(dmcaNotices.relatedNoticeId, originalNotice.id),
        eq(dmcaNotices.type, "counter"),
      ))
      .limit(1);

    if (
      originalNotice.status !== "processed" &&
      !(originalNotice.status === "disputed" && existingCounterNotice)
    ) {
      throw new Error("Can only counter a processed takedown notice");
    }

    if (!submission?.goodFaithStatement || !submission?.perjuryStatement) {
      throw new Error("All required statements must be affirmed");
    }

    const counterNotice = existingCounterNotice ?? (await db
      .insert(dmcaNotices)
      .values({
        type: "counter",
        status: "pending",
        contentId: originalNotice.contentId,
        contentType: originalNotice.contentType,
        contentOwnerId: (originalNotice as any).contentOwnerId ?? null,
        claimantName: submission.claimantName,
        claimantEmail: submission.claimantEmail,
        claimantAddress: submission.claimantAddress,
        originalWorkUrl: (originalNotice as any).originalWorkUrl,
        signature: submission.signature,
        goodFaithStatement: submission.goodFaithStatement,
        perjuryStatement: submission.perjuryStatement,
        relatedNoticeId: originalNotice.id,
        counterNoticeReason: submission.counterNoticeReason,
      } as any)
      .returning())[0];

    if (!counterNotice) {
      throw new Error("Counter-notice could not be persisted");
    }

    // The stable provider idempotency key and persisted attempt state make this
    // safe to retry if the database update below fails after provider acceptance.
    await this.notifyOriginalClaimant(counterNotice, originalNotice);

    await db
      .update(dmcaNotices)
      .set({ status: "disputed" })
      .where(eq(dmcaNotices.id, originalNotice.id));

    logger.info(
      `Counter-notice submitted: ${counterNotice.id} for original: ${originalNotice.id}`,
    );

    await this.notifyAdministrators(counterNotice);
    await this.scheduleContentRestoration(counterNotice);

    return counterNotice;
  }

  async processNotice(
    noticeId: string,
    adminId: string,
    action: "approve" | "reject",
    notes?: string,
  ): Promise<DMCANotice> {
    const notice = await this.getNotice(noticeId);
    if (!notice) {
      throw new Error("Notice not found");
    }

    if (notice?.status !== "pending") {
      throw new Error("Notice has already been processed");
    }

    if (action === "approve") {
      if (notice?.type === "takedown") {
        await this.executeTakedown(notice);
        if (notice?.contentOwnerId) {
          await this.addStrike(
            notice?.contentOwnerId,
            notice?.id,
            "DMCA takedown processed",
          );
        }
      } else {
        await this.executeRestoration(notice);
      }
    }

    const newStatus = action === "approve" ? "processed" : "rejected";

    const [updatedNotice] = await db
      .update(dmcaNotices)
      .set({
        status: newStatus,
        processedAt: new Date(),
        processedBy: adminId,
        adminNotes: notes,
      } as any)
      .where(eq(dmcaNotices.id, noticeId))
      .returning();

    logger.info(`DMCA notice ${noticeId} ${action}ed by ${adminId}`);

    return updatedNotice;
  }

  async executeTakedown(notice: DMCANotice): Promise<void> {
    await this.createLegalHold({
      contentId: notice.contentId,
      contentType: notice.contentType,
      holdReason: `DMCA takedown notice ${notice?.id}`,
      holdType: "dmca",
      dmcaNoticeId: notice.id,
      userId: notice.contentOwnerId ?? undefined,
    });

    logger.warn(
      {
        noticeId: notice.id,
        contentId: notice.contentId,
        legalHoldCreated: true,
        contentVisibilityChanged: false,
      },
      "DMCA legal hold recorded; this method does not itself remove or unpublish content",
    );
  }

  async executeRestoration(notice: DMCANotice): Promise<void> {
    await db
      .update(legalHolds)
      .set({
        status: "released",
        releasedAt: new Date(),
        releasedBy: "system",
      })
      .where(
        and(
          eq(legalHolds.contentId, notice?.contentId),
          eq(legalHolds.status, "active"),
        ),
      );

    const [_updatedNotice] = await db
      .update(dmcaNotices)
      .set({
        status: "restored",
        resolvedAt: new Date(),
      })
      .where(eq(dmcaNotices.id, notice?.id))
      .returning();

    if (notice?.relatedNoticeId) {
      await db
        .update(dmcaNotices)
        .set({ status: "restored" })
        .where(eq(dmcaNotices.id, notice?.relatedNoticeId));
    }

    logger.warn(
      {
        noticeId: notice.id,
        contentId: notice.contentId,
        legalHoldReleased: true,
        contentVisibilityChanged: false,
      },
      "DMCA legal hold released; this method does not itself restore content visibility",
    );
  }

  async addStrike(
    userId: string,
    noticeId: string,
    reason: string,
  ): Promise<DMCAStrike> {
    const strikeInfo = await this.getStrikeInfo(userId);
    const newStrikeNumber = strikeInfo?.activeStrikes + 1;

    const expiresAt = new Date();
    expiresAt?.setDate(expiresAt?.getDate() + STRIKE_EXPIRATION_DAYS);

    const [strike] = await db
      .insert(dmcaStrikes)
      .values({
        userId,
        noticeId,
        strikeNumber: newStrikeNumber,
        reason,
        isActive: true,
        expiresAt,
        // dmcaStrikes requires contentType and contentId (notNull in schema)
        contentType: "notice",
        contentId: noticeId,
      } as any)
      .returning();

    logger.info(
      `Strike ${newStrikeNumber} added for user ${userId}, notice: ${noticeId}`,
    );

    if (newStrikeNumber >= MAX_STRIKES) {
      await this.handleRepeatInfringer(userId);
    } else if (newStrikeNumber === MAX_STRIKES - 1) {
      await this.sendFinalWarning(userId);
    }

    return strike;
  }

  async revokeStrike(
    strikeId: string,
    adminId: string,
    reason: string,
  ): Promise<DMCAStrike> {
    const [strike] = await db
      .update(dmcaStrikes)
      .set({
        isActive: false,
        revokedAt: new Date(),
        revokedBy: adminId,
        revokeReason: reason,
      } as any)
      .where(eq(dmcaStrikes.id, strikeId))
      .returning();

    logger.info(`Strike ${strikeId} revoked by ${adminId}: ${reason}`);

    return strike;
  }

  async getStrikeInfo(userId: string): Promise<StrikeInfo> {
    const allStrikes = await db
      .select()
      .from(dmcaStrikes)
      .where(eq(dmcaStrikes.userId, userId))
      .orderBy(desc(dmcaStrikes.createdAt));

    const now = new Date();
    const activeStrikes = allStrikes.filter((strike) =>
      isActiveDmcaStrike(strike, now),
    );

    const activeCount = activeStrikes?.length;
    let accountStatus: StrikeInfo["accountStatus"] = "good_standing";

    if (activeCount >= MAX_STRIKES) {
      accountStatus = "terminated";
    } else if (activeCount === MAX_STRIKES - 1) {
      accountStatus = "warned";
    } else if (activeCount > 0) {
      accountStatus = "warned";
    }

    return {
      userId,
      activeStrikes: activeCount,
      totalStrikes: allStrikes.length,
      strikes: allStrikes,
      isRepeatInfringer: activeCount >= MAX_STRIKES,
      accountStatus,
    };
  }

  async handleRepeatInfringer(userId: string): Promise<void> {
    logger.warn(
      `User ${userId} is a repeat infringer (3+ strikes). Initiating account termination.`,
    );

    await this.notifyRepeatInfringer(userId);

    const userProjects = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.userId, userId));

    for (const project of userProjects) {
      await this.createLegalHold({
        contentId: project.id,
        contentType: "project",
        holdReason: "Repeat infringer policy - account terminated",
        holdType: "legal",
        userId,
      });
    }
  }

  async createLegalHold(request: LegalHoldRequest): Promise<LegalHold> {
    const [hold] = await db
      .insert(legalHolds)
      .values({
        contentId: request.contentId,
        contentType: request.contentType,
        reason: request.holdReason,
        holdType: request.holdType,
        dmcaNoticeId: request.dmcaNoticeId,
        status: "active",
        // Legacy legal holds without an associated owner use a stable system identity.
        userId: request.userId ?? "system",
      } as any)
      .returning();

    logger.info(
      `Legal hold created: ${hold?.id} for content ${request?.contentId}`,
    );

    return hold;
  }

  async releaseLegalHold(holdId: string, adminId: string): Promise<LegalHold> {
    const [hold] = await db
      .update(legalHolds)
      .set({
        status: "released",
        releasedAt: new Date(),
        releasedBy: adminId,
      } as any)
      .where(eq(legalHolds.id, holdId))
      .returning();

    logger.info(`Legal hold ${holdId} released by ${adminId}`);

    return hold;
  }

  async getActiveLegalHolds(contentId?: string): Promise<LegalHold[]> {
    const query = contentId
      ? and(
          eq(legalHolds.status, "active"),
          eq(legalHolds.contentId, contentId),
        )
      : eq(legalHolds.status, "active");

    return db
      .select()
      .from(legalHolds)
      .where(query)
      .orderBy(desc(legalHolds.createdAt));
  }

  async getNotice(noticeId: string): Promise<DMCANotice | null> {
    const [notice] = await db
      .select()
      .from(dmcaNotices)
      .where(eq(dmcaNotices.id, noticeId))
      .limit(1);

    return notice || null;
  }

  async getNoticesByUser(userId: string): Promise<DMCANotice[]> {
    try {
      const [user] = await db
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      if (!user) return [];

      // Notices filed by this user's email.
      const noticesAsClaimant = await db
        .select()
        .from(dmcaNotices)
        .where(eq(dmcaNotices.claimantEmail, user.email))
        .orderBy(desc(dmcaNotices.submittedAt));

      // New notices use the explicit content-owner identity. Preserve the
      // project join for older rows created before that column was populated.
      const noticesAgainstContent = await db
        .select()
        .from(dmcaNotices)
        .where(eq(dmcaNotices.contentOwnerId, userId))
        .orderBy(desc(dmcaNotices.submittedAt));

      const legacyNoticesAgainstContent = await db
        .select({
          id: dmcaNotices.id,
          contentType: dmcaNotices.contentType,
          contentId: dmcaNotices.contentId,
          claimantName: dmcaNotices.claimantName,
          claimantEmail: dmcaNotices.claimantEmail,
          description: dmcaNotices.description,
          status: dmcaNotices.status,
          submittedAt: dmcaNotices.submittedAt,
          resolvedAt: dmcaNotices.resolvedAt,
          createdAt: dmcaNotices.createdAt,
        })
        .from(dmcaNotices)
        .innerJoin(projects, eq(dmcaNotices.contentId, projects.id))
        .where(eq(projects.userId, userId))
        .orderBy(desc(dmcaNotices.submittedAt));

      // Combine and deduplicate rows that may match both ownership paths.
      const allNotices = [
        ...noticesAsClaimant,
        ...noticesAgainstContent,
        ...legacyNoticesAgainstContent,
      ];
      const uniqueNotices = allNotices?.filter(
        (notice, index, self) =>
          index === self?.findIndex((n) => n?.id === notice?.id),
      );

      return uniqueNotices;
    } catch (error) {
      logger.warn({ err: error }, "Error fetching notices by user:");
      return [];
    }
  }

  async getPendingNotices(): Promise<DMCANotice[]> {
    return db
      .select()
      .from(dmcaNotices)
      .where(eq(dmcaNotices.status, "pending"))
      .orderBy(dmcaNotices.submittedAt);
  }

  async getAllNotices(options?: {
    limit?: number;
    offset?: number;
    status?: DMCANoticeStatus;
  }): Promise<{ notices: DMCANotice[]; total: number }> {
    let query = db.select().from(dmcaNotices);
    let countQuery = db.select({ count: count() }).from(dmcaNotices);

    if (options?.status) {
      query = query?.where(
        eq(dmcaNotices.status, options?.status),
      ) as typeof query;
      countQuery = countQuery?.where(
        eq(dmcaNotices.status, options?.status),
      ) as typeof countQuery;
    }

    query = query?.orderBy(desc(dmcaNotices.submittedAt)) as typeof query;

    if (options?.limit) {
      query = query?.limit(options?.limit) as typeof query;
    }
    if (options?.offset) {
      query = query?.offset(options?.offset) as typeof query;
    }

    const [notices, [{ count: total }]] = await Promise.all([
      query,
      countQuery,
    ]);

    return { notices, total: Number(total) };
  }

  private async findContentOwner(
    contentId: string,
    contentType: DMCAContentType,
  ): Promise<{ id: string } | null> {
    try {
      if (
        contentType === "track" ||
        contentType === "artwork" ||
        contentType === "video"
      ) {
        const [project] = await db
          .select({ id: projects.id, userId: projects.userId })
          .from(projects)
          .where(eq(projects.id, contentId))
          .limit(1);

        if (project) {
          return { id: project.userId };
        }
      }
    } catch (error) {
      logger.warn({ err: error }, "Error finding content owner:");
    }
    return null;
  }

  private isValidEmail(email: string): boolean {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex?.test(email);
  }

  private async notifyContentOwner(notice: DMCANotice): Promise<void> {
    if (!notice?.contentOwnerId) return;

    try {
      const [user] = await db
        .select({ email: users.email, firstName: users.firstName })
        .from(users)
        .where(eq(users.id, notice?.contentOwnerId))
        .limit(1);

      if (user?.email) {
        const sent = await emailService.send({
          to: user.email,
          subject: "DMCA Notice Received for Your Content",
          html: `
            <h2>DMCA Notice Received</h2>
            <p>Dear ${escapeHtml(user?.firstName || "Content Owner")},</p>
            <p>We have received a DMCA takedown notice for content associated with your account.</p>
            <p><strong>Content ID:</strong> ${escapeHtml(notice?.contentId)}</p>
            <p><strong>Claimant:</strong> ${escapeHtml(notice?.claimantName)}</p>
            <p>You may file a counter-notification if you believe this notice was sent in error.</p>
            <p>Please log in to your account to view the full details and respond.</p>
          `,
        });
        if (!sent) logger.warn({ noticeId: notice.id }, "DMCA content-owner email was not sent");
      }
    } catch (error) {
      logger.warn({ err: error }, "Error notifying content owner:");
    }
  }

  private async notifyAdministrators(notice: DMCANotice): Promise<void> {
    const administrators = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.role, "admin"));

    if (administrators.length === 0) {
      logger.error(
        { noticeId: notice.id },
        "DMCA notice persisted but no administrator account exists to notify",
      );
      return;
    }

    const outcomes = await Promise.allSettled(
      administrators.map((administrator) =>
        notificationService.send({
          userId: administrator.id,
          type: "system",
          title: `DMCA ${notice.type} notice requires review`,
          message: `Notice ${notice.id} concerning ${notice.contentType} ${notice.contentId} requires legal review.`,
          link: "/admin/dmca",
          metadata: { noticeId: notice.id, contentType: notice.contentType },
        }),
      ),
    );
    const delivered = outcomes.some(
      (outcome) =>
        outcome.status === "fulfilled" && outcome.value.delivered,
    );
    if (!delivered) {
      logger.error(
        { noticeId: notice.id, administratorCount: administrators.length },
        "DMCA notice persisted but no administrator notification was confirmed",
      );
    }
  }

  private async notifyOriginalClaimant(
    counterNotice: DMCANotice,
    originalNotice: DMCANotice,
  ): Promise<void> {
    if (
      counterNotice.counterNoticeEmailState === "accepted" &&
      counterNotice.counterNoticeEmailMessageId
    ) {
      return;
    }

    const now = new Date();
    const attemptPlan = planCounterNoticeEmailAttempt(
      counterNotice.counterNoticeEmailState as CounterNoticeEmailState,
      counterNotice.counterNoticeEmailAttemptedAt,
      now,
    );
    if (attemptPlan.action === "manual_review") {
      throw new Error(
        `Counter-notice email requires manual reconciliation: ${attemptPlan.reason}`,
      );
    }

    const operationKey = `dmca-counter-notice:${counterNotice.id}`;
    const attemptAt = attemptPlan.attemptedAt;
    await db
      .update(dmcaNotices)
      .set({
        counterNoticeEmailState: "sending",
        counterNoticeEmailAttemptedAt: attemptAt,
      })
      .where(eq(dmcaNotices.id, counterNotice.id));

    const appFrom = senderEmail();
    const result = await emailService.sendOnce({
      operationKey,
      to: originalNotice.claimantEmail,
      from: appFrom,
      subject: "Counter-Notification Received for Your DMCA Claim",
      html: `
        <h2>Counter-Notification Received</h2>
        <p>Dear ${escapeHtml(originalNotice.claimantName)},</p>
        <p>A counter-notification has been filed in response to your DMCA takedown request.</p>
        <p>Under the DMCA, you have ${COUNTER_NOTICE_WAIT_DAYS} business days to file legal action to prevent restoration of the content.</p>
        <p>If no legal action is filed, the content may be restored after this period, subject to legal review. This system does not automatically restore content.</p>
      `,
      text: `A counter-notification has been filed in response to your DMCA takedown request. Under the DMCA, you have ${COUNTER_NOTICE_WAIT_DAYS} business days to file legal action to prevent restoration. Any restoration requires legal review; this system does not automatically restore content.`,
    });

    if (result.status === "accepted") {
      await db
        .update(dmcaNotices)
        .set({
          counterNoticeEmailState: "accepted",
          counterNoticeEmailMessageId: result.messageId,
        })
        .where(eq(dmcaNotices.id, counterNotice.id));
      return;
    }

    await db
      .update(dmcaNotices)
      .set({
        counterNoticeEmailState: result.status,
        counterNoticeEmailAttemptedAt: attemptAt,
      })
      .where(eq(dmcaNotices.id, counterNotice.id));

    logger.error(
      { noticeId: originalNotice.id, emailStatus: result.status, error: result.error },
      "Counter-notification email was not confirmed accepted; original notice remains retryable",
    );
    throw new Error(
      result.status === "unknown"
        ? "Counter-notification email outcome is unknown; retry safely within the provider idempotency window"
        : "Counter-notification email was rejected; fix email configuration and retry",
    );
  }

  private async scheduleContentRestoration(notice: DMCANotice): Promise<void> {
    const reviewAfter = new Date();
    reviewAfter.setDate(reviewAfter.getDate() + COUNTER_NOTICE_WAIT_DAYS);

    // This service has no durable scheduler for legal restoration. Be explicit:
    // the date is a review target, not a scheduled automatic content restoration.
    logger.warn(
      {
        noticeId: notice.id,
        contentId: notice.contentId,
        legalReviewAfter: reviewAfter.toISOString(),
        automaticRestorationScheduled: false,
      },
      "Counter-notice requires legal review; no automatic restoration job is configured",
    );
  }

  private async sendFinalWarning(userId: string): Promise<void> {
    try {
      const [user] = await db
        .select({ email: users.email, firstName: users.firstName })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      if (user?.email) {
        const sent = await emailService.send({
          to: user.email,
          subject: "Final Warning: Account Termination Risk",
          html: `
            <h2>Final Warning - DMCA Strikes</h2>
            <p>Dear ${escapeHtml(user?.firstName || "User")},</p>
            <p>Your account has received ${MAX_STRIKES - 1} DMCA strikes. One more strike will result in account termination under our repeat infringer policy.</p>
            <p>Please ensure all content you upload is properly licensed or owned by you.</p>
          `,
        });
        if (!sent) logger.warn({ userId }, "DMCA final-warning email was not sent");
      }
    } catch (error) {
      logger.warn({ err: error }, "Error sending final warning:");
    }
  }

  private async notifyRepeatInfringer(userId: string): Promise<void> {
    try {
      const [user] = await db
        .select({ email: users.email, firstName: users.firstName })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      if (user?.email) {
        const sent = await emailService.send({
          to: user.email,
          subject: "Account Terminated - Repeat Infringer Policy",
          html: `
            <h2>Account Termination Notice</h2>
            <p>Dear ${escapeHtml(user?.firstName || "User")},</p>
            <p>Your account has been terminated due to repeated copyright infringement under our repeat infringer policy.</p>
            <p>All your content has been placed on legal hold and is no longer accessible.</p>
            <p>If you believe this action was taken in error, please contact our legal department.</p>
          `,
        });
        if (!sent) logger.warn({ userId }, "DMCA repeat-infringer email was not sent");
      }
    } catch (error) {
      logger.warn({ err: error }, "Error notifying repeat infringer:");
    }
  }
}

export const dmcaService = new DMCAService();
