/**
 * Advertising experiment registry and decision engine.
 *
 * A campaign with two or more creatives is an experiment. The decision is
 * computed from measured delivery (platform-reported metrics and first-party
 * clicks) with the app's own statistics. Applying a winner is a real change:
 * the winning creative goes first and losing creatives pause.
 */
import { and, desc, eq } from "drizzle-orm";
import { db } from "../db.js";
import { adCampaigns, adCreatives, adExperiments } from "@shared/schema";
import {
  evaluateExperiment,
  type ExperimentDecision,
  type VariantResult,
} from "@shared/advertisingStats";

export type ExperimentMetric = "click_rate" | "engagement_rate" | "conversion_rate";

export interface VariantMeasurement extends VariantResult {
  name: string;
  status: string | null;
}

function metricCounts(
  metric: ExperimentMetric,
  performance: Record<string, unknown>,
): { trials: number; successes: number } {
  const impressions = Math.max(0, Number(performance.impressions ?? 0) || 0);
  const clicks = Math.max(0, Number(performance.clicks ?? 0) || 0);
  const engagements = Math.max(0, Number(performance.engagements ?? 0) || 0);
  const conversions = Math.max(0, Number(performance.conversions ?? 0) || 0);
  switch (metric) {
    case "engagement_rate":
      return { trials: impressions, successes: Math.min(impressions, engagements) };
    case "conversion_rate":
      return { trials: clicks, successes: Math.min(clicks, conversions) };
    case "click_rate":
    default:
      return { trials: impressions, successes: Math.min(impressions, clicks) };
  }
}

export class AdvertisingExperimentService {
  private async ownedCampaign(userId: string, campaignId: string) {
    const [campaign] = await db
      .select()
      .from(adCampaigns)
      .where(and(eq(adCampaigns.id, campaignId), eq(adCampaigns.userId, userId)))
      .limit(1);
    return campaign ?? null;
  }

  /** Creative-level delivery used for the experiment decision. */
  async measureVariants(
    userId: string,
    campaignId: string,
    metric: ExperimentMetric,
  ): Promise<VariantMeasurement[]> {
    const creatives = await db
      .select()
      .from(adCreatives)
      .where(
        and(eq(adCreatives.campaignId, campaignId), eq(adCreatives.userId, userId)),
      );
    return creatives.map((creative) => {
      const performance = (creative.performance as Record<string, unknown> | null) ?? {};
      const counts = metricCounts(metric, performance);
      return {
        key: creative.id,
        name: creative.name,
        status: creative.status,
        trials: counts.trials,
        successes: counts.successes,
      };
    });
  }

  async create(
    userId: string,
    input: {
      campaignId: string;
      name?: string;
      metric?: ExperimentMetric;
      minRuntimeHours?: number;
      minSampleSize?: number;
      minimumDetectableEffect?: number;
    },
  ) {
    const campaign = await this.ownedCampaign(userId, input.campaignId);
    if (!campaign) throw new Error("Campaign not found");
    const creatives = await this.measureVariants(
      userId,
      campaign.id,
      input.metric ?? "click_rate",
    );
    if (creatives.length < 2) {
      throw new Error("An experiment needs at least two creatives on the campaign");
    }
    const [experiment] = await db
      .insert(adExperiments)
      .values({
        userId,
        campaignId: campaign.id,
        name: (input.name?.trim() || `${campaign.name} creative test`).slice(0, 200),
        metric: input.metric ?? "click_rate",
        minRuntimeHours: Math.min(720, Math.max(0, Math.floor(input.minRuntimeHours ?? 24))),
        minSampleSize: Math.min(1_000_000, Math.max(10, Math.floor(input.minSampleSize ?? 100))),
        minimumDetectableEffect: Math.min(
          0.5,
          Math.max(0.001, Number(input.minimumDetectableEffect ?? 0.01)),
        ),
        status: "running",
      })
      .returning();
    return experiment;
  }

  async evaluate(userId: string, experimentId: string) {
    const [experiment] = await db
      .select()
      .from(adExperiments)
      .where(
        and(eq(adExperiments.id, experimentId), eq(adExperiments.userId, userId)),
      )
      .limit(1);
    if (!experiment) throw new Error("Experiment not found");
    const variants = await this.measureVariants(
      userId,
      experiment.campaignId,
      experiment.metric as ExperimentMetric,
    );
    const decision = evaluateExperiment(variants, {
      startedAt: experiment.startedAt,
      minRuntimeHours: experiment.minRuntimeHours,
      minSampleSize: experiment.minSampleSize,
      minimumDetectableEffect: experiment.minimumDetectableEffect,
    });
    return { experiment, variants, decision };
  }

  async list(userId: string) {
    const experiments = await db
      .select()
      .from(adExperiments)
      .where(eq(adExperiments.userId, userId))
      .orderBy(desc(adExperiments.createdAt))
      .limit(50);

    return Promise.all(
      experiments.map(async (experiment) => {
        const variants = await this.measureVariants(
          userId,
          experiment.campaignId,
          experiment.metric as ExperimentMetric,
        );
        const stored = (experiment.result as { decision?: ExperimentDecision } | null)
          ?.decision;
        const decision =
          experiment.status === "running"
            ? evaluateExperiment(variants, {
                startedAt: experiment.startedAt,
                minRuntimeHours: experiment.minRuntimeHours,
                minSampleSize: experiment.minSampleSize,
                minimumDetectableEffect: experiment.minimumDetectableEffect,
              })
            : stored ?? null;
        return {
          id: experiment.id,
          campaignId: experiment.campaignId,
          name: experiment.name,
          status: experiment.status,
          metric: experiment.metric,
          startedAt: experiment.startedAt,
          concludedAt: experiment.concludedAt,
          winnerCreativeId: experiment.winnerCreativeId,
          variants,
          decision,
        };
      }),
    );
  }

  /**
   * Conclude an experiment. `apply` performs the real optimisation: winner
   * first, losers paused. Without a winner nothing is changed.
   */
  async decide(userId: string, experimentId: string, apply: boolean) {
    const { experiment, variants, decision } = await this.evaluate(userId, experimentId);
    if (experiment.status !== "running") {
      return { experiment, variants, decision, applied: false };
    }
    if (decision.decision !== "winner" || !decision.winnerKey) {
      return { experiment, variants, decision, applied: false };
    }

    let applied = false;
    if (apply) {
      const [campaign] = await db
        .select()
        .from(adCampaigns)
        .where(
          and(
            eq(adCampaigns.id, experiment.campaignId),
            eq(adCampaigns.userId, userId),
          ),
        )
        .limit(1);
      if (!campaign) throw new Error("Campaign not found");
      const winnerId = decision.winnerKey;
      const current = Array.isArray(campaign.creativeIds) ? campaign.creativeIds : [];
      const ordered = [
        winnerId,
        ...current.filter((id) => id !== winnerId),
        ...variants
          .map((variant) => variant.key)
          .filter((id) => id !== winnerId && !current.includes(id)),
      ];
      const losers = variants
        .map((variant) => variant.key)
        .filter((id) => id !== winnerId);
      await db.transaction(async (tx) => {
        await tx
          .update(adCampaigns)
          .set({
            creativeIds: ordered,
            aiOptimizations: {
              ...((campaign.aiOptimizations as Record<string, unknown> | null) ?? {}),
              experimentWinner: winnerId,
              experimentDecision: decision,
              decidedAt: new Date().toISOString(),
            },
            updatedAt: new Date(),
          })
          .where(eq(adCampaigns.id, campaign.id));
        for (const loser of losers) {
          await tx
            .update(adCreatives)
            .set({ status: "paused" })
            .where(
              and(
                eq(adCreatives.id, loser),
                eq(adCreatives.campaignId, campaign.id),
                eq(adCreatives.userId, userId),
              ),
            );
        }
        await tx
          .update(adExperiments)
          .set({
            status: "completed",
            winnerCreativeId: winnerId,
            result: { decision, variants },
            concludedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(adExperiments.id, experiment.id));
      });
      applied = true;
    }

    return { experiment, variants, decision, applied };
  }

  async stop(userId: string, experimentId: string) {
    const [updated] = await db
      .update(adExperiments)
      .set({ status: "stopped", concludedAt: new Date(), updatedAt: new Date() })
      .where(
        and(eq(adExperiments.id, experimentId), eq(adExperiments.userId, userId)),
      )
      .returning();
    return updated ?? null;
  }
}

export const advertisingExperimentService = new AdvertisingExperimentService();
