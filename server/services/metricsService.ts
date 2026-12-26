import { db } from "../db.js";
import { systemMetrics, alertRules, alertIncidents } from "@shared/schema";
import { eq, desc, and, gte, lte, sql } from "drizzle-orm";
import { logger } from "../logger.js";

export interface AlertRuleInput {
  name: string;
  metricName: string;
  condition: string;
  threshold: number | string;
  durationSecs?: number;
  /** Either a list of names or a map such as `{ email: true }`. */
  channels?: string[] | Record<string, unknown>;
  isActive?: boolean;
}

/** The metric and window a rule watches live in its metadata. */
function ruleSettings(rule: typeof alertRules.$inferSelect) {
  const metadata = (rule.metadata ?? {}) as Record<string, unknown>;
  return {
    metricName:
      typeof metadata.metricName === "string" ? metadata.metricName : null,
    durationSecs: Number(metadata.durationSecs) || 300,
  };
}

const incidentForRule = (ruleId: string) =>
  and(
    eq(alertIncidents.source, `alert_rule:${ruleId}`),
    eq(alertIncidents.status, "triggered"),
  );

export class MetricsService {
  /**
   * Record one sample. Samples are stored as they arrive and grouped into
   * minute buckets when read.
   */
  async recordMetric(
    metricName: string,
    value: number,
    source: string = "server",
    tags: Record<string, unknown> = {},
  ): Promise<void> {
    if (!Number.isFinite(value)) {
      throw new Error("Metric value must be a finite number");
    }
    await db
      .insert(systemMetrics)
      .values({ metricType: metricName, value, source, tags });
  }

  /**
   * Get metrics for a time period, one row per minute
   */
  async getMetrics(
    metricName: string,
    startTime: Date,
    endTime: Date,
    source?: string,
  ): Promise<
    Array<{
      bucketStart: Date;
      avgValue: number;
      minValue: number;
      maxValue: number;
    }>
  > {
    const conditions = [
      eq(systemMetrics.metricType, metricName),
      gte(systemMetrics.timestamp, startTime),
      lte(systemMetrics.timestamp, endTime),
    ];
    if (source) conditions.push(eq(systemMetrics.source, source));

    const bucket = sql`date_trunc('minute', ${systemMetrics.timestamp})`;
    const rows = await db
      .select({
        bucketStart: sql<Date | string>`${bucket}`,
        avgValue: sql<number>`avg(${systemMetrics.value})`,
        minValue: sql<number>`min(${systemMetrics.value})`,
        maxValue: sql<number>`max(${systemMetrics.value})`,
      })
      .from(systemMetrics)
      .where(and(...conditions))
      .groupBy(bucket)
      .orderBy(desc(bucket))
      .limit(1440);

    // The newest day of buckets, returned oldest first for charts and alerts.
    return rows.reverse().map((row) => ({
      bucketStart: new Date(row.bucketStart),
      avgValue: Number(row.avgValue),
      minValue: Number(row.minValue),
      maxValue: Number(row.maxValue),
    }));
  }

  /**
   * Create an alert rule
   */
  async createAlertRule(data: AlertRuleInput): Promise<void> {
    try {
      const threshold = Number(data.threshold);
      if (!Number.isFinite(threshold)) {
        throw new Error("Alert threshold must be a number");
      }
      const channels = Array.isArray(data.channels)
        ? data.channels
        : Object.entries(data.channels ?? { email: true })
            .filter(([, enabled]) => Boolean(enabled))
            .map(([channel]) => channel);
      await db.insert(alertRules).values({
        name: data.name,
        condition: data.condition,
        threshold,
        channels,
        isActive: data.isActive ?? true,
        metadata: {
          metricName: data.metricName,
          durationSecs: data.durationSecs ?? 300,
        },
      });
    } catch (error: unknown) {
      logger.warn({ err: error }, "Failed to create alert rule:");
      throw error;
    }
  }

  /**
   * Evaluate alert rules and trigger incidents
   */
  async evaluateAlerts(): Promise<void> {
    try {
      const activeRules = await db
        .select()
        .from(alertRules)
        .where(eq(alertRules.isActive, true))
        .limit(200);

      for (const rule of activeRules) {
        const { metricName, durationSecs } = ruleSettings(rule);
        if (!metricName) continue;
        const endTime = new Date();
        const startTime = new Date(endTime.getTime() - durationSecs * 1000);

        const metrics = await this.getMetrics(metricName, startTime, endTime);

        if (metrics?.length === 0) continue;

        const latestValue = metrics[metrics?.length - 1].avgValue;
        const threshold = rule?.threshold ?? 0;
        let shouldTrigger = false;

        switch (rule?.condition) {
          case "gt":
            shouldTrigger = latestValue > threshold;
            break;
          case "lt":
            shouldTrigger = latestValue < threshold;
            break;
          case "outside":
            shouldTrigger = Math.abs(latestValue) > threshold;
            break;
          case "inside":
            shouldTrigger = Math.abs(latestValue) < threshold;
            break;
        }

        if (shouldTrigger) {
          const existingIncidents = await db
            .select({ id: alertIncidents.id })
            .from(alertIncidents)
            .where(incidentForRule(rule.id))
            .limit(1);

          if (existingIncidents?.length === 0) {
            await db.insert(alertIncidents).values({
              alertType: metricName,
              severity: rule.severity ?? "warning",
              message: `${rule.name}: ${metricName} is ${latestValue} (${rule.condition} ${threshold})`,
              source: `alert_rule:${rule.id}`,
              status: "triggered",
              metadata: {
                ruleId: rule.id,
                metricName,
                value: latestValue,
                threshold,
                condition: rule.condition,
              },
            });

            logger.info(
              `Alert triggered: ${rule?.name} (${latestValue} ${rule?.condition} ${threshold})`,
            );
          }
        } else {
          await db
            .update(alertIncidents)
            .set({
              status: "resolved",
              resolvedAt: new Date(),
            })
            .where(incidentForRule(rule.id));
        }
      }
    } catch (error: unknown) {
      logger.warn({ err: error }, "Failed to evaluate alerts:");
    }
  }

  /**
   * Get active alert incidents
   */
  async getActiveIncidents(): Promise<any[]> {
    try {
      const incidents = await db
        .select({
          incident: alertIncidents,
          rule: alertRules,
        })
        .from(alertIncidents)
        .innerJoin(
          alertRules,
          eq(alertIncidents.source, sql`'alert_rule:' || ${alertRules.id}`),
        )
        .where(eq(alertIncidents.status, "triggered"))
        .orderBy(desc(alertIncidents.createdAt));

      return incidents;
    } catch (error: unknown) {
      logger.warn({ err: error }, "Failed to get active incidents:");
      return [];
    }
  }
}

export const metricsService = new MetricsService();
