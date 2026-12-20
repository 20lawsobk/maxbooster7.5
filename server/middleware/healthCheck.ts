import { Request, Response } from "express";
import os from "os";
import {
  getCachedHealthCheck,
  getLivenessProbe,
  getReadinessProbe,
} from "../lib/cachedHealthCheck.js";
import type { SubsystemHealth } from "../lib/healthRegistry.js";

const REQUIRED_CORE_SUBSYSTEMS = ["database", "redis", "routes"] as const;

export interface ReadinessClassification {
  coreServing: {
    ready: boolean;
    degradedSubsystems: string[];
    downSubsystems: string[];
  };
  externalAwareness: {
    ready: boolean;
    degradedOnly: boolean;
  };
}

/**
 * Separates core local serving readiness (database, PDIM Redis, registered
 * routes, and local subsystems) from optional external awareness readiness.
 *
 * Full `/api/ready` HTTP 200 still requires both core serving and live
 * awareness so strict production readiness checks are never weakened, while
 * offline or isolated rehearsals can explicitly verify core serving readiness
 * without conflating missing external awareness feeds with broken local services.
 */
export function classifyReadiness(
  subsystems: ReadonlyArray<Pick<SubsystemHealth, "name" | "status">>,
  unifiedAwareness?: { ready?: unknown } | null,
): ReadinessClassification {
  const byName = new Map(subsystems.map((s) => [s.name, s.status]));
  const degradedSubsystems = subsystems
    .filter((s) => s.status === "degraded")
    .map((s) => s.name);
  const downSubsystems = subsystems
    .filter((s) => s.status === "down")
    .map((s) => s.name);

  const requiredCoreOk = REQUIRED_CORE_SUBSYSTEMS.every(
    (name) => byName.get(name) === "ok",
  );
  const nonMaxcoreHealthy = subsystems
    .filter((s) => s.name !== "maxcore")
    .every((s) => s.status === "ok" || s.status === "unknown");
  const coreServingReady = requiredCoreOk && nonMaxcoreHealthy;

  const externalAwarenessReady = unifiedAwareness?.ready === true;
  const maxcoreStatus = byName.get("maxcore");
  const maxcoreNotDown =
    maxcoreStatus === undefined || maxcoreStatus !== "down";
  const externalAwarenessDegradedOnly =
    coreServingReady &&
    !externalAwarenessReady &&
    downSubsystems.length === 0 &&
    maxcoreNotDown;

  return {
    coreServing: {
      ready: coreServingReady,
      degradedSubsystems,
      downSubsystems,
    },
    externalAwareness: {
      ready: externalAwarenessReady,
      degradedOnly: externalAwarenessDegradedOnly,
    },
  };
}

interface HealthStatus {
  status: "healthy" | "degraded" | "unhealthy";
  timestamp: string;
  uptime: number;
  version: string;
  services: {
    database: {
      status: "healthy" | "unhealthy";
      responseTime?: number;
      error?: string;
    };
    memory: {
      status: "healthy" | "degraded" | "unhealthy";
      usage: {
        heapUsed: number;
        heapTotal: number;
        heapPercent: number;
        rss: number;
      };
    };
    cpu: {
      status: "healthy" | "degraded" | "unhealthy";
      loadAverage: number[];
    };
  };
  environment: string;
}

// Check database connectivity

// Check memory usage

// Check CPU load
function checkCPU(): {
  status: "healthy" | "degraded" | "unhealthy";
  loadAverage: number[];
} {
  const loadAverage = os?.loadavg();
  const cpuCount = os?.cpus().length;
  const normalizedLoad = loadAverage[0] / cpuCount;

  let status: "healthy" | "degraded" | "unhealthy" = "healthy";
  if (normalizedLoad > 0.9) {
    status = "unhealthy";
  } else if (normalizedLoad > 0.7) {
    status = "degraded";
  }

  return {
    status,
    loadAverage: loadAverage.map(
      (load: number) => Math.round(load * 100) / 100,
    ),
  };
}

// Comprehensive health check (cached for 30 seconds to reduce DB load)
export async function healthCheck(_req: Request, res: Response): Promise<void> {
  try {
    const startTime = Date?.now();

    // Use cached health check to reduce database load
    const cachedHealth = await getCachedHealthCheck(30);

    // CPU check is fast, run it fresh
    const cpuCheck = checkCPU();

    const databaseCheck = {
      status: cachedHealth.database.connected
        ? ("healthy" as const)
        : ("unhealthy" as const),
      responseTime: 0, // Cached, no fresh query
    };

    const memoryCheck = {
      status:
        cachedHealth?.memory.heapUsed < 1500
          ? ("healthy" as const)
          : cachedHealth?.memory.heapUsed < 1800
            ? ("degraded" as const)
            : ("unhealthy" as const),
      usage: {
        heapUsed: cachedHealth.memory.heapUsed,
        heapTotal: cachedHealth.memory.heapTotal,
        heapPercent:
          cachedHealth.memory.heapTotal > 0
            ? (cachedHealth.memory.heapUsed / cachedHealth.memory.heapTotal) * 100
            : 0,
        rss: cachedHealth.memory.rss,
      },
    };

    const health: HealthStatus = {
      status: "healthy",
      timestamp: new Date().toISOString(),
      uptime: Math.floor(process.uptime()),
      version: process.env.npm_package_version || "1.0.0",
      services: {
        database: databaseCheck,
        memory: memoryCheck,
        cpu: cpuCheck,
      },
      environment: process.env.NODE_ENV || "development",
    };

    // Determine overall status
    const services = [
      databaseCheck?.status,
      memoryCheck?.status,
      cpuCheck?.status,
    ];
    if (services?.includes("unhealthy")) {
      health.status = "unhealthy";
    } else if (services?.includes("degraded")) {
      health.status = "degraded";
    }

    const responseTime = Date?.now() - startTime;
    res.set("X-Response-Time", `${responseTime}ms`);

    // Set appropriate HTTP status
    const httpStatus =
      health?.status === "healthy"
        ? 200
        : health?.status === "degraded"
          ? 200
          : 503;

    res.status(httpStatus).json(health);
  } catch (error: unknown) {
    res.status(503).json({
      status: "unhealthy",
      timestamp: new Date().toISOString(),
      error: "Health check failed",
      details: error instanceof Error ? error?.message : "Unknown error",
    });
  }
}

// Simple readiness check (cached for 10 seconds)
export async function readinessCheck(
  _req: Request,
  res: Response,
): Promise<void> {
  try {
    const probe = await getReadinessProbe();

    if (probe?.ready) {
      res.status(200).json({
        status: "ready",
        timestamp: new Date().toISOString(),
        checks: probe.checks,
      });
    } else {
      res.status(503).json({
        status: "not-ready",
        timestamp: new Date().toISOString(),
        checks: probe.checks,
      });
    }
  } catch (error: unknown) {
    res.status(503).json({
      status: "not-ready",
      timestamp: new Date().toISOString(),
      error: "Readiness check failed",
    });
  }
}

// Simple liveness check (no caching - always fresh)
export function livenessCheck(_req: Request, res: Response): void {
  const probe = getLivenessProbe();
  res.status(200).json({
    status: probe.status,
    timestamp: new Date().toISOString(),
    uptime: Math.floor(probe?.uptime),
  });
}
