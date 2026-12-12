/**
 * First-party advertising attribution.
 *
 * Reads only `ad_touchpoints` rows written by this app's signed tracking
 * routes. There is no third-party ad server, pixel vendor, or data broker in
 * this path. When nothing has been measured yet, the service returns zeros
 * instead of estimates.
 */
import { and, asc, eq, gte } from "drizzle-orm";
import { db } from "../db.js";
import { adTouchpoints } from "@shared/schema";
import {
  allocateAttributionCredit,
  type AttributionModel,
  type TouchpointJourney,
} from "@shared/advertisingStats";

export type TouchpointKind = "impression" | "click" | "conversion";

export const ATTRIBUTION_MODELS: AttributionModel[] = [
  "first-click",
  "last-click",
  "linear",
  "time-decay",
  "position-based",
];

interface TouchpointRow {
  platform: string;
  kind: string;
  visitorId: string;
  occurredAt: Date;
  value: number;
}

export interface ChannelMeasurement {
  channel: string;
  platform: string;
  impressions: number;
  clicks: number;
  conversions: number;
  revenue: number;
  assists: number;
  firstClick: number;
  lastClick: number;
  linear: number;
  timeDecay: number;
  positionBased: number;
  credit: number;
}

export interface MeasurementSummary {
  windowDays: number;
  model: AttributionModel;
  source: "first-party ad touchpoints";
  generatedAt: string;
  totals: {
    impressions: number;
    clicks: number;
    conversions: number;
    revenue: number;
    visitors: number;
    clickThroughRate: number;
    conversionRate: number;
  };
  channels: ChannelMeasurement[];
  models: AttributionModel[];
}

export interface ConversionPath {
  id: string;
  path: string[];
  conversions: number;
  revenue: number;
  avgDaysToConvert: number;
}

const MAX_ROWS = 20_000;

function round(value: number, places = 2): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function toJourneys(rows: TouchpointRow[]): TouchpointJourney[] {
  const byVisitor = new Map<string, TouchpointRow[]>();
  for (const row of rows) {
    const existing = byVisitor.get(row.visitorId) ?? [];
    existing.push(row);
    byVisitor.set(row.visitorId, existing);
  }

  const journeys: TouchpointJourney[] = [];
  for (const [visitorId, visitorRows] of byVisitor) {
    let path: TouchpointRow[] = [];
    for (const row of visitorRows) {
      if (row.kind === "conversion") {
        if (path.length === 0) continue;
        const channels: string[] = [];
        const timestamps: number[] = [];
        for (const touch of path) {
          const platform = touch.platform.toLowerCase();
          if (channels[channels.length - 1] === platform) continue;
          channels.push(platform);
          timestamps.push(touch.occurredAt.getTime());
        }
        if (channels.length > 0) {
          journeys.push({
            visitorId,
            channels,
            timestamps,
            conversionValue: Number(row.value) || 0,
          });
        }
        path = [];
        continue;
      }
      path.push(row);
    }
  }
  return journeys;
}

export class AdvertisingAttributionService {
  /**
   * Record one measured touchpoint. Duplicate deliveries of the same event are
   * ignored by the unique dedupe key, so retries never inflate the numbers.
   */
  async recordTouchpoint(input: {
    userId: string;
    campaignId: string;
    creativeId: string;
    platform: string;
    kind: TouchpointKind;
    visitorId: string;
    dedupeKey: string;
    value?: number;
    occurredAt?: Date;
    metadata?: Record<string, unknown>;
  }): Promise<{ recorded: boolean }> {
    if (!ATTRIBUTION_MODELS.length) return { recorded: false };
    const inserted = await db
      .insert(adTouchpoints)
      .values({
        userId: input.userId,
        campaignId: input.campaignId,
        creativeId: input.creativeId,
        platform: input.platform.toLowerCase().slice(0, 64),
        kind: input.kind,
        visitorId: input.visitorId.slice(0, 64),
        dedupeKey: input.dedupeKey.slice(0, 128),
        value: Math.max(0, Number(input.value) || 0),
        occurredAt: input.occurredAt ?? new Date(),
        metadata: input.metadata ?? null,
      })
      .onConflictDoNothing({ target: adTouchpoints.dedupeKey })
      .returning({ id: adTouchpoints.id });
    return { recorded: inserted.length > 0 };
  }

  async summary(
    userId: string,
    options: { windowDays?: number; model?: AttributionModel } = {},
  ): Promise<MeasurementSummary> {
    const windowDays = Math.min(365, Math.max(1, Math.floor(options.windowDays ?? 30)));
    const model = ATTRIBUTION_MODELS.includes(options.model as AttributionModel)
      ? (options.model as AttributionModel)
      : "position-based";
    const since = new Date(Date.now() - windowDays * 86_400_000);

    const rows = (await db
      .select({
        platform: adTouchpoints.platform,
        kind: adTouchpoints.kind,
        visitorId: adTouchpoints.visitorId,
        occurredAt: adTouchpoints.occurredAt,
        value: adTouchpoints.value,
      })
      .from(adTouchpoints)
      .where(
        and(
          eq(adTouchpoints.userId, userId),
          gte(adTouchpoints.occurredAt, since),
        ),
      )
      .orderBy(asc(adTouchpoints.occurredAt))
      .limit(MAX_ROWS)) as TouchpointRow[];

    const journeys = toJourneys(rows);
    const byModel = new Map<AttributionModel, ReturnType<typeof allocateAttributionCredit>>();
    for (const candidate of ATTRIBUTION_MODELS) {
      byModel.set(candidate, allocateAttributionCredit(journeys, candidate));
    }
    const selected = byModel.get(model)!;

    const channelSet = new Set<string>();
    for (const row of rows) channelSet.add(row.platform.toLowerCase());
    for (const journey of journeys) {
      for (const channel of journey.channels) channelSet.add(channel.toLowerCase());
    }

    const impressionsByChannel = new Map<string, number>();
    const clicksByChannel = new Map<string, number>();
    const visitors = new Set<string>();
    for (const row of rows) {
      const platform = row.platform.toLowerCase();
      visitors.add(row.visitorId);
      if (row.kind === "impression") {
        impressionsByChannel.set(
          platform,
          (impressionsByChannel.get(platform) ?? 0) + 1,
        );
      }
      if (row.kind === "click") {
        clicksByChannel.set(platform, (clicksByChannel.get(platform) ?? 0) + 1);
      }
    }

    const totalCredit = Object.values(selected.credit).reduce(
      (sum, value) => sum + value,
      0,
    );
    const share = (credit: Record<string, number>, channel: string) =>
      totalCredit > 0 ? round(((credit[channel] ?? 0) / totalCredit) * 100) : 0;

    const channels: ChannelMeasurement[] = [...channelSet].sort().map((channel) => {
      const first = byModel.get("first-click")!;
      const last = byModel.get("last-click")!;
      const linear = byModel.get("linear")!;
      const decay = byModel.get("time-decay")!;
      const position = byModel.get("position-based")!;
      return {
        channel,
        platform: channel,
        impressions: impressionsByChannel.get(channel) ?? 0,
        clicks: clicksByChannel.get(channel) ?? 0,
        conversions: last.conversions[channel] ?? 0,
        revenue: round(selected.revenue[channel] ?? 0),
        assists: selected.assists[channel] ?? 0,
        firstClick: share(first.credit, channel),
        lastClick: share(last.credit, channel),
        linear: share(linear.credit, channel),
        timeDecay: share(decay.credit, channel),
        positionBased: share(position.credit, channel),
        credit: round(selected.credit[channel] ?? 0),
      };
    });

    const totalImpressions = channels.reduce((sum, channel) => sum + channel.impressions, 0);
    const totalClicks = channels.reduce((sum, channel) => sum + channel.clicks, 0);
    const conversions = selected.totalConversions;

    return {
      windowDays,
      model,
      source: "first-party ad touchpoints",
      generatedAt: new Date().toISOString(),
      totals: {
        impressions: totalImpressions,
        clicks: totalClicks,
        conversions,
        revenue: round(selected.totalRevenue),
        visitors: visitors.size,
        clickThroughRate:
          totalImpressions > 0 ? round((totalClicks / totalImpressions) * 100) : 0,
        conversionRate: totalClicks > 0 ? round((conversions / totalClicks) * 100) : 0,
      },
      channels,
      models: [...ATTRIBUTION_MODELS],
    };
  }

  /** Conversion paths are real ordered first-party touchpoint sequences. */
  async paths(
    userId: string,
    options: { windowDays?: number; limit?: number } = {},
  ): Promise<ConversionPath[]> {
    const windowDays = Math.min(365, Math.max(1, Math.floor(options.windowDays ?? 30)));
    const limit = Math.min(50, Math.max(1, Math.floor(options.limit ?? 10)));
    const since = new Date(Date.now() - windowDays * 86_400_000);
    const rows = (await db
      .select({
        platform: adTouchpoints.platform,
        kind: adTouchpoints.kind,
        visitorId: adTouchpoints.visitorId,
        occurredAt: adTouchpoints.occurredAt,
        value: adTouchpoints.value,
      })
      .from(adTouchpoints)
      .where(
        and(
          eq(adTouchpoints.userId, userId),
          gte(adTouchpoints.occurredAt, since),
        ),
      )
      .orderBy(asc(adTouchpoints.occurredAt))
      .limit(MAX_ROWS)) as TouchpointRow[];

    const journeys = toJourneys(rows);
    const grouped = new Map<
      string,
      { channels: string[]; conversions: number; revenue: number; dayTotal: number }
    >();
    for (const journey of journeys) {
      const key = journey.channels.join(" → ");
      const entry = grouped.get(key) ?? {
        channels: journey.channels,
        conversions: 0,
        revenue: 0,
        dayTotal: 0,
      };
      entry.conversions += 1;
      entry.revenue += journey.conversionValue ?? 0;
      const timestamps = journey.timestamps ?? [];
      if (timestamps.length > 1) {
        entry.dayTotal +=
          (timestamps[timestamps.length - 1] - timestamps[0]) / 86_400_000;
      }
      grouped.set(key, entry);
    }

    return [...grouped.entries()]
      .map(([key, entry]) => ({
        id: key,
        path: entry.channels,
        conversions: entry.conversions,
        revenue: round(entry.revenue),
        avgDaysToConvert:
          entry.conversions > 0 ? round(entry.dayTotal / entry.conversions, 1) : 0,
      }))
      .sort((a, b) => b.conversions - a.conversions)
      .slice(0, limit);
  }
}

export const advertisingAttributionService = new AdvertisingAttributionService();
