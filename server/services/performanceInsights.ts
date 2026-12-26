/**
 * Compares a user's last 28 full days with the 28 before them, from recorded
 * analytics and delivered posts. It states what was measured and what to look
 * at. It does not forecast: predictions belong to MaxCore.
 */
import { sqlPool, type SqlClient } from "../lib/sqlTransaction.js";

const WINDOW_DAYS = 28;
/** Below this many recorded days a comparison would mostly show gaps. */
const MIN_DAYS = 14;

export interface MetricChange {
  current: number;
  previous: number;
  /** Null when there is no comparable earlier period. */
  changePercent: number | null;
}
export interface PerformanceInsights {
  generatedAt: string;
  windowDays: number;
  daysWithData: { current: number; previous: number };
  streams: MetricChange;
  revenue: MetricChange;
  posts: Array<{ platform: string; published: number; failed: number }>;
  findings: string[];
}

export function buildFindings(
  input: Omit<PerformanceInsights, "findings" | "generatedAt">,
): string[] {
  const findings: string[] = [];
  const { current, previous } = input.daysWithData;
  if (current < MIN_DAYS || previous < MIN_DAYS)
    findings.push(
      `Not enough history to compare periods yet: ${current} and ${previous} recorded days out of ${input.windowDays}.`,
    );
  for (const [name, metric] of [["Streams", input.streams], ["Revenue", input.revenue]] as const)
    if (metric.changePercent !== null && Math.abs(metric.changePercent) >= 10)
      findings.push(
        `${name} ${metric.changePercent > 0 ? "rose" : "fell"} ${Math.abs(metric.changePercent).toFixed(0)}% against the previous ${input.windowDays} days.`,
      );
  for (const { platform, published, failed } of input.posts)
    if (failed > 0)
      findings.push(
        `${failed} of ${published + failed} posts to ${platform} failed. Check that account's connection.`,
      );
  if (!input.posts.some((post) => post.published > 0))
    findings.push(`No posts were published in the last ${input.windowDays} days.`);
  return findings;
}

export async function analyzePerformance(
  userId: string,
  database: SqlClient = sqlPool,
): Promise<PerformanceInsights> {
  const [metrics, delivery] = await Promise.all([
    database.query(
      `SELECT date >= current_date - $2::int AS recent, count(DISTINCT date::date)::int AS days,
         COALESCE(sum(streams), 0)::float8 AS streams, COALESCE(sum(revenue), 0)::float8 AS revenue
       FROM analytics WHERE user_id = $1 AND date >= current_date - 2 * $2::int AND date < current_date
       GROUP BY 1`, [userId, WINDOW_DAYS]),
    database.query(
      `SELECT platform, count(*) FILTER (WHERE status = 'published')::int AS published,
         count(*) FILTER (WHERE status IN ('failed', 'partially_failed'))::int AS failed
       FROM posts WHERE user_id = $1 AND COALESCE(published_at, scheduled_at) >= current_date - $2::int
         AND status IN ('published', 'failed', 'partially_failed')
       GROUP BY platform ORDER BY platform`, [userId, WINDOW_DAYS]),
  ]);
  const empty = { days: 0, streams: 0, revenue: 0 };
  const now = metrics.rows.find((row) => row.recent) ?? empty;
  const before = metrics.rows.find((row) => !row.recent) ?? empty;
  const comparable = now.days >= MIN_DAYS && before.days >= MIN_DAYS;
  const change = (key: "streams" | "revenue"): MetricChange => ({
    current: now[key], previous: before[key],
    changePercent: comparable && before[key] > 0 ? ((now[key] - before[key]) / before[key]) * 100 : null,
  });
  const result = {
    windowDays: WINDOW_DAYS,
    daysWithData: { current: now.days, previous: before.days },
    streams: change("streams"), revenue: change("revenue"), posts: delivery.rows,
  };
  return { generatedAt: new Date().toISOString(), ...result, findings: buildFindings(result) };
}
