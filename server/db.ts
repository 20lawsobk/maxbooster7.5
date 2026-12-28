import { readTwiceIfBroken, retryConnections } from "./lib/resilientPool.js";
import {
  Pool,
  neonConfig,
  type PoolClient,
} from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-serverless";
import type { NeonDatabase } from "drizzle-orm/neon-serverless";
import { Pool as NodePostgresPool } from "pg";
import { drizzle as drizzleNodePostgres } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import ws from "ws";
import * as schema from "@shared/schema";
import { config } from "./config/defaults.js";
import { createHash } from "crypto";
import { logger } from "./logger.js";
import { configureApplicationDatabaseSession } from "./lib/databaseSession.js";

neonConfig.webSocketConstructor = ws;

if (!config?.database.url) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

// Database Query Telemetry with bounded ring buffer (O(1) memory, O(1) updates)
// NOTE: Current implementation scales to ~1M QPM. For multi-billion QPM (10B users):
// - Increase sampling tiers to 1-in-10k/100k
// - Scale ring buffer size with sample rate OR use per-tier reservoirs
// - Target: <1000 writes/sec overhead, preserve 15-min window fidelity
interface QueryRecord {
  timestamp: number;
  sqlHash: string; // Only store hash for security
  duration: number;
}

class QueryTelemetry {
  private ringBuffer: QueryRecord[] = [];
  private bufferIndex: number = 0;
  private readonly maxSize = 1000; // Bounded to 1000 queries max

  // Running aggregates for O(1) calculations
  private lifetimeTotal = 0;
  private lifetimeSlow = 0;
  private runningSum = 0;
  private slowestEver: { sqlHash: string; duration: number } | null = null;

  // Sampling for high-QPS scenarios (store 1 in N queries)
  private sampleRate = 1; // Start with 100% sampling
  private queriesSinceLastSample = 0;
  private trackingStartTime = Date?.now(); // Fixed timestamp for QPS calculation

  // Connection warmup grace period: Neon serverless pgbouncer adds 300–600ms
  // to the first query on each fresh connection — not representative of steady-state
  // performance.  90s covers the full autonomous-systems startup window so
  // Neon connection-pool cold starts don't generate spurious warn logs.
  private readonly warmupGraceMs = 90_000; // 90 seconds after first query
  private firstQueryTime: number | null = null;

  private hashSql(sql: string): string {
    // Cryptographic hash for SQL identification - prevents collision spoofing
    const hash = createHash("sha256").update(sql).digest("hex");
    return `sql_${hash.substring(0, 16)}`; // First 16 chars of SHA-256
  }

  recordQuery(sql: string, duration: number): void {
    const now = Date.now();
    const sqlHash = this.hashSql(sql);

    if (this.firstQueryTime === null) {
      this.firstQueryTime = now;
    }

    const isWarmingUp = now - this.firstQueryTime < this.warmupGraceMs;

    // Update running aggregates (always track for accurate lifetime stats)
    this.lifetimeTotal++;
    this.runningSum += duration;

    // 1000ms threshold: Neon pgbouncer adds 300–600ms on fresh connection slots;
    // queries taking < 1s are normal Neon behaviour, not a real problem.
    // Only flag queries that would genuinely degrade user experience (> 1s).
    if (duration > 1000 && !isWarmingUp) {
      this.lifetimeSlow++;
      const isDev = !(
        process.env.NODE_ENV === "production" || !!process.env.REPLIT_DEPLOYMENT
      );
      const sqlPreview = isDev
        ? sql.substring(0, 200).replace(/\s+/g, " ")
        : "";
      logger.warn({
        message: `⚠️ Slow query detected (${duration}ms)`,
        sqlHash,
        preview: isDev ? sqlPreview : undefined,
      });
    }

    // Track slowest query
    if (!this.slowestEver || duration > this.slowestEver.duration) {
      this.slowestEver = { sqlHash, duration };
    }

    // Adaptive sampling: At high QPS, sample queries instead of storing all
    // This keeps memory bounded while preserving statistical accuracy
    this.queriesSinceLastSample++;

    // Auto-adjust sample rate based on QPS (every 10,000 queries)
    if (this.lifetimeTotal % 10000 === 0) {
      const elapsedMs = Math.max(1, Date.now() - this.trackingStartTime);
      const avgQueriesPerMinute = (this.lifetimeTotal / elapsedMs) * 60000;

      if (avgQueriesPerMinute > 1000000) {
        // >1M QPM = extremely high load
        this.sampleRate = 1000; // Sample 1 in 1000 queries
      } else if (avgQueriesPerMinute > 100000) {
        // >100K QPM = very high load
        this.sampleRate = 100; // Sample 1 in 100 queries
      } else if (avgQueriesPerMinute > 10000) {
        // >10K QPM = high load
        this.sampleRate = 10; // Sample 1 in 10 queries
      } else if (avgQueriesPerMinute > 1000) {
        // >1K QPM = medium load
        this.sampleRate = 5; // Sample 1 in 5 queries
      } else {
        this.sampleRate = 1; // Sample all queries at low load
      }
    }

    // Add to ring buffer with sampling (overwrites oldest when full)
    if (this.queriesSinceLastSample >= this.sampleRate) {
      this.ringBuffer[this.bufferIndex] = { timestamp: now, sqlHash, duration };
      this.bufferIndex = (this.bufferIndex + 1) % this.maxSize;
      this.queriesSinceLastSample = 0;
    }
  }

  getMetrics() {
    const now = Date.now();
    const windowMs = 15 * 60 * 1000; // 15 minutes

    // Filter recent queries from ring buffer
    const recentQueries = this.ringBuffer.filter(
      (q) => q && q.timestamp && now - q.timestamp < windowMs,
    );

    if (recentQueries.length === 0) {
      return {
        windowedQueries: 0,
        windowedSlow: 0,
        p95Latency: 0,
        windowedAverage: 0,
        lifetimeTotal: this.lifetimeTotal,
        lifetimeSlow: this.lifetimeSlow,
        lifetimeAverage:
          this.lifetimeTotal > 0
            ? Math.round((this.runningSum / this.lifetimeTotal) * 100) / 100
            : 0,
        slowestQuery: this.slowestEver,
        lastRefresh: new Date().toISOString(),
        windowMinutes: 15,
      };
    }

    // Calculate windowed metrics
    const windowedSlow = recentQueries.filter((q) => q.duration > 1000).length;
    const durations = recentQueries
      .map((q) => q.duration)
      .sort((a, b) => a - b);
    const p95Index = Math.floor(durations.length * 0.95);
    const p95Latency = durations[p95Index] || 0;
    const windowedAverage =
      durations.reduce((sum, d) => sum + d, 0) / (durations.length || 1);

    return {
      windowedQueries: recentQueries.length,
      windowedSlow,
      p95Latency: Math.round(p95Latency * 100) / 100,
      windowedAverage: Math.round(windowedAverage * 100) / 100,
      lifetimeTotal: this.lifetimeTotal,
      lifetimeSlow: this.lifetimeSlow,
      lifetimeAverage:
        this.lifetimeTotal > 0
          ? Math.round((this.runningSum / this.lifetimeTotal) * 100) / 100
          : 0,
      slowestQuery: this.slowestEver,
      lastRefresh: new Date().toISOString(),
      windowMinutes: 15,
    };
  }
}

const queryTelemetry = new QueryTelemetry();

// Export telemetry accessor
export function getQueryTelemetry() {
  return queryTelemetry.getMetrics();
}

function createInstrumentedPool(
  options: ConstructorParameters<typeof Pool>[0],
  name: string,
  fallback?: Pool,
): Pool {
  const pool = retryConnections(new Pool(options), {
    fallback,
    onTrouble: (error, next) => logger.warn({
      value: (error as Error | undefined)?.message,
      message: `[DB] No ${name} connection — ${next}`,
    }),
  });
  const baseQuery = pool.query.bind(pool) as (...args: unknown[]) => unknown;

  pool.query = ((...args: unknown[]) => {
    const startTime = Date.now();
    const sql =
      typeof args[0] === "string"
        ? args[0]
        : ((args[0] as { text?: string } | undefined)?.text ?? "unknown");

    const usesCallback = typeof args.at(-1) === "function";
    const result = usesCallback
      ? baseQuery(...args)
      : readTwiceIfBroken(sql, () => baseQuery(...args) as Promise<unknown>);
    if (result && typeof (result as Promise<unknown>).then === "function") {
      return (result as Promise<unknown>)
        .then((queryResult) => {
          queryTelemetry.recordQuery(sql, Date.now() - startTime);
          return queryResult;
        })
        .catch((error: unknown) => {
          queryTelemetry.recordQuery(sql, Date.now() - startTime);
          throw error;
        });
    }

    queryTelemetry.recordQuery(sql, Date.now() - startTime);
    return result;
  }) as typeof pool.query;

  return pool;
}

// The Neon serverless pool speaks PostgreSQL over Neon's WebSocket proxy and
// therefore cannot connect to a private Unix/TCP PostgreSQL rehearsal target.
// This deliberately narrow switch exists only for the env-isolated assembled
// acceptance runner. It is rejected unless the runner's second safety marker is
// also present, preventing an accidental production adapter change.
const useIsolatedNodePostgres =
  process.env.READINESS_ISOLATED_PG === "1" &&
  process.env.READINESS_EGRESS_GUARD === "1";
if (
  process.env.READINESS_ISOLATED_PG === "1" &&
  process.env.READINESS_EGRESS_GUARD !== "1"
) {
  throw new Error(
    "READINESS_ISOLATED_PG requires the readiness egress guard",
  );
}

// Keep the adapter-specific pool available for constructing its matching
// Drizzle driver. Both pool implementations expose the node-postgres API used
// by the rest of the server; the public type remains the Neon Pool type that
// predates the isolated acceptance adapter.
const isolatedNodePostgresPool = useIsolatedNodePostgres
  ? retryConnections(new NodePostgresPool({
      connectionString: config.database.url,
      max: config.database.poolSize,
      idleTimeoutMillis: config.database.idleTimeout,
      connectionTimeoutMillis: config.database.connectionTimeout,
    }))
  : null;

// Configure connection pool for optimal performance and scalability.
// node-postgres and Neon intentionally implement the same Pool contract, but
// their declarations come from separate packages and are nominally distinct.
export const pool: Pool = isolatedNodePostgresPool
  ? (isolatedNodePostgresPool as unknown as Pool)
  : createInstrumentedPool({
      connectionString: config.database.url,
      max: config.database.poolSize,
      idleTimeoutMillis: config.database.idleTimeout,
      connectionTimeoutMillis: config.database.connectionTimeout,
    }, "primary");

// Pin the app schema and timeout before the pool exposes each new client.
// The single queued statement is ordered before application queries and works
// with both Neon serverless and the isolated node-postgres acceptance adapter.
function configurePoolClient(client: PoolClient, source: string): void {
  void configureApplicationDatabaseSession(client).catch((err: Error) => {
    logger.error({
      source,
      err: err?.message,
      message: "[DB] Failed to initialize application database session",
    });
  });
}

pool.on("connect", (client: PoolClient) =>
  configurePoolClient(client, "primary"),
);

// Pool-level error handler — prevents unhandled 'error' events from idle client
// disconnects from becoming uncaughtExceptions and crashing the process.
pool.on("error", (err: Error) => {
  logger.warn({ value: err?.message, message: "[DB] Idle client error (pool)" });
});

export type Database = NeonDatabase<typeof schema>;

// The query-builder surface is shared by both PostgreSQL drivers. Publishing a
// single schema-parameterized type is important: exporting the inferred union
// makes overloads such as select()/insert()/transaction() incompatible and
// erases contextual row types throughout the server.
export const db: Database = isolatedNodePostgresPool
  ? (drizzleNodePostgres(isolatedNodePostgresPool, {
      schema,
    }) as unknown as Database)
  : drizzle(pool, { schema });

// Read replica routing: production-only read-write split.
// In production, DATABASE_REPLICA_URLS routes SELECT queries to the Neon read replica.
// In development, all queries run on the primary — replicas are a production resource.
const isProduction =
  process.env.NODE_ENV === "production" || !!process.env.REPLIT_DEPLOYMENT;
const replicaUrl = isProduction
  ? (process.env.DATABASE_REPLICA_URLS || "").split(",").filter(Boolean)[0]
  : undefined;

export const replicaPool = replicaUrl
  ? createInstrumentedPool({
      connectionString: replicaUrl,
      max: config.database.poolSize,
      idleTimeoutMillis: config.database.idleTimeout,
      connectionTimeoutMillis: config.database.connectionTimeout,
    }, "replica", pool)
  : null;

// Prevent uncaughtException from replica pool idle client disconnects
if (replicaPool) {
  replicaPool.on("connect", (client: PoolClient) =>
    configurePoolClient(client, "replica"),
  );
  replicaPool?.on("error", (err: Error) => {
    logger.warn({
      value: err?.message,
      message: "[DB] Idle client error (replica pool)",
    });
  });
}

if (isProduction && replicaPool) {
  logger.info(
    "[db] Read replica pool created — will verify connectivity at startup",
  );
} else if (isProduction && !replicaPool) {
  logger.warn(
    "[db] DATABASE_REPLICA_URLS not set — all queries routed to primary in production",
  );
}

export let dbRead: Database = replicaPool
  ? drizzle(replicaPool, { schema })
  : db;

/**
 * verifyReadReplica — called once at startup.
 * Runs a live SELECT 1 against the replica. If it fails for any reason
 * (bad URL, cold-start timeout, Neon proxy rejection), dbRead is permanently
 * re-pointed to the primary and a loud error is logged. A replica that stops
 * later is covered per connection (resilientPool.ts): reads use the primary.
 */
export async function verifyReadReplica(): Promise<void> {
  if (!replicaPool) return;
  try {
    await dbRead?.execute(sql`SELECT 1`);
    logger.info(
      "[db] ✅ Read replica verified — SELECTs route to Neon replica",
    );
  } catch (err) {
    logger.warn(
      "[db] ❌ Read replica health check FAILED — routing ALL queries to primary",
    );
    logger.warn(`[db]    Replica error: ${(err as any)?.message}`);
    logger.warn(
      "[db]    Check DATABASE_REPLICA_URLS — the replica URL may be invalid or the Neon replica may be down",
    );
    dbRead = db;
  }
}
