/**
 * Daily check for unusual days in a user's own recorded analytics.
 *
 * Only measured columns are compared. Listeners used to be guessed from
 * streams, and "engagement" was streams times a constant; both are gone.
 */
import { sqlPool, type SqlClient } from "../lib/sqlTransaction.js";
import { logger } from "../logger.js";
import type { AnalyticsJobData } from "./queueService.js";

export const METRICS = ["streams", "revenue", "listeners"] as const;
export type Metric = (typeof METRICS)[number];
const BASELINE_DAYS = 7;

export interface DailyPoint {
  date: string;
  streams: number;
  revenue: number;
  listeners: number;
  notified?: boolean;
}
export interface Anomaly {
  metric: Metric;
  date: string;
  direction: "above" | "below";
  value: number;
  baseline: number;
  /** Null when the baseline is zero, where a percentage has no meaning. */
  deviationPercentage: number | null;
  zScore: number;
  severity: "warning" | "critical";
}

/** Compares the last day with the 7 recorded days before it. */
export function detectLatest(points: readonly DailyPoint[]): Anomaly[] {
  if (points.length < BASELINE_DAYS + 1) return [];
  const today = points[points.length - 1];
  const history = points.slice(-1 - BASELINE_DAYS, -1);
  return METRICS.flatMap((metric) => {
    const values = history.map((point) => point[metric]);
    const mean = values.reduce((sum, value) => sum + value, 0) / (values.length || 1);
    const deviation = Math.sqrt(
      values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length || 1),
    );
    const value = today[metric];
    // Same rule as the anomalies page: no spread means no z-score.
    if (deviation === 0) return [];
    const zScore = (value - mean) / deviation;
    if (Math.abs(zScore) < 2) return [];
    return [{
      metric, date: today.date, value, baseline: mean, zScore,
      direction: zScore > 0 ? ("above" as const) : ("below" as const),
      deviationPercentage: mean === 0 ? null : ((value - mean) / mean) * 100,
      severity: Math.abs(zScore) >= 3 ? ("critical" as const) : ("warning" as const),
    }];
  });
}

type Notify = (options: {
  userId: string; type: string; title: string; message: string; link?: string;
  metadata?: Record<string, unknown>;
}) => Promise<unknown>;

export class AnalyticsAnomalyService {
  constructor(
    private readonly database: SqlClient = sqlPool,
    private readonly notify: Notify = async (options) =>
      (await import("./notificationService.js")).notificationService.send(options),
  ) {}

  /** Users with a complete day of data yesterday, in pages. */
  async usersToCheck(after = "", limit = 500): Promise<string[]> {
    const { rows } = await this.database.query(
      `SELECT DISTINCT user_id FROM analytics
       WHERE date >= current_date - 1 AND date < current_date AND user_id > $1
       ORDER BY user_id LIMIT $2`, [after, limit]);
    return rows.map((row) => row.user_id);
  }

  async processAnomalyDetection(data: AnalyticsJobData): Promise<{ anomaliesFound: number }> {
    const { userId } = data;
    if (!userId) throw new Error("userId is required for anomaly detection");
    // Yesterday is the last full day; today's partial total would look like a drop.
    const { rows } = await this.database.query(
      `SELECT to_char(date, 'YYYY-MM-DD') AS date, sum(COALESCE(streams, 0))::float8 AS streams,
         sum(COALESCE(revenue, 0))::float8 AS revenue, sum(COALESCE(total_listeners, 0))::float8 AS listeners,
         bool_or(metadata ? 'anomalyNotifiedAt') AS notified
       FROM analytics WHERE user_id = $1 AND date >= current_date - 30 AND date < current_date
       GROUP BY 1 ORDER BY 1`, [userId]);
    const points = rows as DailyPoint[];
    const latest = points[points.length - 1];
    if (!latest || latest.notified) return { anomaliesFound: 0 };
    const anomalies = detectLatest(points);
    if (!anomalies.length) return { anomaliesFound: 0 };
    // Claimed first, so a retried job cannot notify twice for one day.
    const claimed = await this.database.query(
      `UPDATE analytics SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('anomalyNotifiedAt', now())
       WHERE user_id = $1 AND date >= $2::date AND date < $2::date + 1
         AND NOT COALESCE(metadata ? 'anomalyNotifiedAt', false) RETURNING id`, [userId, latest.date]);
    if (!claimed.rows.length) return { anomaliesFound: 0 };
    const describe = (a: Anomaly) => {
      const amount = (n: number) => (a.metric === "revenue" ? n.toFixed(2) : Math.round(n).toString());
      const change = a.deviationPercentage === null ? "" : ` (${a.deviationPercentage > 0 ? "+" : ""}${a.deviationPercentage.toFixed(0)}%)`;
      return `${a.metric} ${amount(a.value)} against a 7-day average of ${amount(a.baseline)}${change}`;
    };
    await this.notify({
      userId, type: "analytics_anomaly", title: `Unusual activity on ${latest.date}`,
      message: `${anomalies.map(describe).join("; ")}.`, link: "/analytics", metadata: { anomalies },
    });
    logger.info({ userId, anomalies: anomalies.length }, "[Anomalies] User notified");
    return { anomaliesFound: anomalies.length };
  }

  /** Daily job: one queued check per user, so one failure cannot stop the rest. */
  async enqueueDaily(): Promise<number> {
    const { queueService } = await import("./queueService.js");
    let queued = 0;
    for (let page = await this.usersToCheck(); page.length; page = await this.usersToCheck(page[page.length - 1])) {
      for (const userId of page) {
        await queueService.addAnalyticsJob("anomaly-detection", { userId, type: "anomaly-detection" });
        queued++;
      }
    }
    return queued;
  }
}

export const analyticsAnomalyService = new AnalyticsAnomalyService();
