import { describe, expect, it } from "vitest";
import {
  calculateBeatMoneyLoopDemandBatch,
  INITIAL_BEAT_MONEY_LOOP_INVENTORY_TARGET,
  planBeatMoneyLoopInventory,
} from "../../server/services/beatMoneyLoopInventory.js";

const noDemand = {
  plays: 0,
  downloads: 0,
  settledSales: 0,
  settledRevenueCents: 0,
};

describe("Beat Money Loop inventory planning", () => {
  it("targets twenty one-time playable listings in batches of at most three", () => {
    const first = planBeatMoneyLoopInventory({
      enabled: true,
      initialInventoryStarted: true,
      initialInventoryCompleted: false,
      playableListings: 0,
      consecutiveFailures: 0,
      demand: noDemand,
    });
    const final = planBeatMoneyLoopInventory({
      enabled: true,
      initialInventoryStarted: true,
      initialInventoryCompleted: false,
      playableListings: 18,
      consecutiveFailures: 0,
      demand: noDemand,
    });

    expect(INITIAL_BEAT_MONEY_LOOP_INVENTORY_TARGET).toBe(20);
    expect(first).toMatchObject({
      batchSize: 3,
      inventoryStatus: "in_progress",
      remaining: 20,
    });
    expect(final).toMatchObject({
      batchSize: 2,
      inventoryStatus: "in_progress",
      remaining: 2,
    });
  });

  it("does not restart the one-time target after it was completed", () => {
    expect(
      planBeatMoneyLoopInventory({
        enabled: true,
        initialInventoryStarted: true,
        initialInventoryCompleted: true,
        playableListings: 7,
        consecutiveFailures: 0,
        demand: noDemand,
      }),
    ).toEqual({
      batchSize: 0,
      inventoryStatus: "complete",
      remaining: 0,
    });
  });

  it("grows from settled sales, revenue, and strong play-to-download conversion", () => {
    expect(
      calculateBeatMoneyLoopDemandBatch(
        { plays: 100, downloads: 8, settledSales: 0, settledRevenueCents: 0 },
        0,
      ),
    ).toBe(3);
    expect(
      calculateBeatMoneyLoopDemandBatch(
        { plays: 40, downloads: 2, settledSales: 1, settledRevenueCents: 2_000 },
        0,
      ),
    ).toBe(2);
    expect(
      calculateBeatMoneyLoopDemandBatch(
        { plays: 100, downloads: 8, settledSales: 4, settledRevenueCents: 20_000 },
        1,
      ),
    ).toBe(1);
    expect(
      calculateBeatMoneyLoopDemandBatch(
        { plays: 4, downloads: 0, settledSales: 0, settledRevenueCents: 0 },
        0,
      ),
    ).toBe(1);
  });

  it("contracts to zero for no demand or repeated plays without conversion", () => {
    expect(calculateBeatMoneyLoopDemandBatch(noDemand, 0)).toBe(0);
    expect(
      calculateBeatMoneyLoopDemandBatch(
        { plays: 100, downloads: 1, settledSales: 0, settledRevenueCents: 0 },
        0,
      ),
    ).toBe(0);
  });

  it("pauses production after repeated failures and when the loop is disabled", () => {
    expect(
      calculateBeatMoneyLoopDemandBatch(
        { plays: 100, downloads: 20, settledSales: 4, settledRevenueCents: 20_000 },
        2,
      ),
    ).toBe(0);
    expect(
      calculateBeatMoneyLoopDemandBatch(
        { plays: 40, downloads: 3, settledSales: 1, settledRevenueCents: 2_000 },
        1,
      ),
    ).toBe(1);
    expect(
      planBeatMoneyLoopInventory({
        enabled: true,
        initialInventoryStarted: true,
        initialInventoryCompleted: false,
        playableListings: 6,
        consecutiveFailures: 2,
        demand: noDemand,
      }),
    ).toMatchObject({ batchSize: 0, inventoryStatus: "paused", remaining: 14 });
    expect(
      planBeatMoneyLoopInventory({
        enabled: true,
        initialInventoryStarted: true,
        initialInventoryCompleted: false,
        playableListings: 6,
        consecutiveFailures: 1,
        demand: noDemand,
      }),
    ).toMatchObject({ batchSize: 1, inventoryStatus: "in_progress", remaining: 14 });
    expect(
      planBeatMoneyLoopInventory({
        enabled: false,
        initialInventoryStarted: true,
        initialInventoryCompleted: false,
        playableListings: 6,
        consecutiveFailures: 0,
        demand: noDemand,
      }),
    ).toMatchObject({ batchSize: 0, inventoryStatus: "paused", remaining: 14 });
  });

  it("resumes from persisted listing count after a restart", () => {
    const persistedState = {
      enabled: true,
      initialInventoryStarted: true,
      initialInventoryCompleted: false,
      playableListings: 7,
      consecutiveFailures: 0,
      demand: noDemand,
    };
    expect(planBeatMoneyLoopInventory(persistedState)).toMatchObject({
      batchSize: 3,
      inventoryStatus: "in_progress",
      remaining: 13,
    });
  });
});
