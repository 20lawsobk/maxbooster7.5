/**
 * Autonomous Updates
 *
 * Boot owner of the Self-Evolution Engine. When the server starts, this keeps
 * Max Booster upgrading itself without anyone opening the admin page: it runs
 * the engine's hourly cycle on the one worker that owns background work,
 * records every outcome, and obeys the kill switch and an admin's pause.
 *
 * Detection, evidence, validation, applying and rollback all live in
 * self-evolution-engine.ts. This file holds no second copy of that logic and
 * creates no trends, metrics or model versions: MaxCore owns model lifecycle.
 */

import { EventEmitter } from "events";
import { logger } from "./logger.js";
import { selfEvolution } from "./self-evolution-engine.js";
import { storage } from "./storage.js";

export interface AutonomousUpdatesStatus {
  state: "running" | "paused" | "stopped" | "disabled";
  reason: string;
  engine: ReturnType<typeof selfEvolution.getStatus>;
}

interface CycleResult {
  cycleId: string;
  changes?: number;
  upgrades?: number;
  error?: unknown;
}

export class AutonomousUpdatesOrchestrator extends EventEmitter {
  private started = false;

  constructor() {
    super();
    selfEvolution.on("cycleCompleted", (result: CycleResult) => {
      void this.record("completed", result);
    });
    selfEvolution.on("cycleFailed", (result: CycleResult) => {
      void this.record("failed", result);
    });
  }

  /**
   * Starts the hourly upgrade cycle. Returns the resulting status, so the
   * caller reports what happened rather than assuming it started.
   */
  async start(): Promise<AutonomousUpdatesStatus> {
    if (selfEvolution.canAutoStart()) {
      this.started = true;
      await selfEvolution.start();
      this.emit("started");
    } else {
      logger.warn(
        `[AutonomousUpdates] Not started: ${selfEvolution.getProductionSafetyStatus().reason}`,
      );
    }
    return this.getStatus();
  }

  async stop(): Promise<void> {
    this.started = false;
    await selfEvolution.stop();
    this.emit("stopped");
  }

  getStatus(): AutonomousUpdatesStatus {
    const engine = selfEvolution.getStatus();
    const gate = selfEvolution.getProductionSafetyStatus();
    if (!gate.autoEvolutionEnabled)
      return { state: "disabled", reason: gate.reason, engine };
    if (engine.paused)
      return { state: "paused", reason: "Paused by an admin", engine };
    return this.started
      ? { state: "running", reason: gate.reason, engine }
      : { state: "stopped", reason: "Not started on this worker", engine };
  }

  /** Audit trail for each cycle, including the ones that failed. */
  private async record(
    status: "completed" | "failed",
    result: CycleResult,
  ): Promise<void> {
    const error =
      result.error instanceof Error
        ? result.error.message
        : result.error
          ? String(result.error)
          : null;
    try {
      await storage.createOptimizationTask({
        taskType: "autonomous_update_cycle",
        status,
        description: error
          ? `Upgrade cycle failed: ${error}`
          : `Upgrade cycle: ${result.changes ?? 0} change(s) detected, ${result.upgrades ?? 0} upgrade(s) applied`,
        metrics: {
          cycleId: result.cycleId,
          changesDetected: result.changes ?? 0,
          upgradesApplied: result.upgrades ?? 0,
          error,
        },
      });
    } catch (err) {
      logger.error(
        { err, cycleId: result.cycleId },
        "[AutonomousUpdates] Could not write the cycle audit record",
      );
    }
  }
}

export const autonomousUpdates = new AutonomousUpdatesOrchestrator();
