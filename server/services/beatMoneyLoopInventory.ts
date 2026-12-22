export const INITIAL_BEAT_MONEY_LOOP_INVENTORY_TARGET = 20;
export const MAX_BEAT_MONEY_LOOP_BATCH_SIZE = 3;

export interface BeatMoneyLoopDemandMetrics {
  plays: number;
  downloads: number;
  settledSales: number;
  settledRevenueCents: number;
}

export type BeatMoneyLoopInventoryStatus =
  | "not_started"
  | "in_progress"
  | "paused"
  | "complete";

export interface BeatMoneyLoopInventoryPlan {
  batchSize: number;
  inventoryStatus: BeatMoneyLoopInventoryStatus;
  remaining: number;
}

function finiteCount(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

/**
 * Select a bounded follow-up batch from current storefront outcomes.
 * Plays without downloads or settled earnings contract production; no observed
 * demand pauses it. One failure limits the next batch to one; two pause it.
 */
export function calculateBeatMoneyLoopDemandBatch(
  metrics: BeatMoneyLoopDemandMetrics,
  consecutiveFailures: number,
): number {
  const failures = finiteCount(consecutiveFailures);
  if (failures >= 2) return 0;

  const plays = finiteCount(metrics.plays);
  const downloads = finiteCount(metrics.downloads);
  const settledSales = finiteCount(metrics.settledSales);
  const settledRevenueCents = finiteCount(metrics.settledRevenueCents);

  if (plays === 0 && downloads === 0 && settledSales === 0 && settledRevenueCents === 0) {
    return 0;
  }

  const downloadConversion = plays > 0 ? downloads / plays : 0;
  if (
    plays >= 20 &&
    downloadConversion < 0.02 &&
    settledSales === 0 &&
    settledRevenueCents === 0
  ) {
    return 0;
  }

  if (
    settledSales >= 3 ||
    settledRevenueCents >= 10_000 ||
    (downloads >= 5 && downloadConversion >= 0.05)
  ) {
    return failures === 1 ? 1 : MAX_BEAT_MONEY_LOOP_BATCH_SIZE;
  }
  if (
    settledSales > 0 ||
    settledRevenueCents > 0 ||
    (downloads > 0 && downloadConversion >= 0.02)
  ) {
    return failures === 1 ? 1 : 2;
  }
  return 1;
}

export function planBeatMoneyLoopInventory(args: {
  enabled: boolean;
  initialInventoryStarted: boolean;
  initialInventoryCompleted: boolean;
  playableListings: number;
  consecutiveFailures: number;
  demand: BeatMoneyLoopDemandMetrics;
}): BeatMoneyLoopInventoryPlan {
  const playableListings = finiteCount(args.playableListings);
  const remaining = Math.max(
    0,
    INITIAL_BEAT_MONEY_LOOP_INVENTORY_TARGET - playableListings,
  );
  if (args.initialInventoryCompleted || remaining === 0) {
    return { batchSize: 0, inventoryStatus: "complete", remaining: 0 };
  }
  if (!args.enabled && !args.initialInventoryStarted) {
    return { batchSize: 0, inventoryStatus: "not_started", remaining };
  }
  if (!args.enabled) {
    return { batchSize: 0, inventoryStatus: "paused", remaining };
  }
  if (finiteCount(args.consecutiveFailures) >= 2) {
    return { batchSize: 0, inventoryStatus: "paused", remaining };
  }

  if (args.initialInventoryStarted) {
    return {
      batchSize: Math.min(
        args.consecutiveFailures === 1 ? 1 : MAX_BEAT_MONEY_LOOP_BATCH_SIZE,
        remaining,
      ),
      inventoryStatus: "in_progress",
      remaining,
    };
  }

  const batchSize = calculateBeatMoneyLoopDemandBatch(
    args.demand,
    args.consecutiveFailures,
  );
  return {
    batchSize,
    inventoryStatus: batchSize > 0 ? "complete" : "paused",
    remaining: 0,
  };
}
