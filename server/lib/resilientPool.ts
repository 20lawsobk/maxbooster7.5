/**
 * Short database interruptions (a Neon restart, a cold start, a dropped
 * network) must not reach customers as errors.
 *
 * Only two things are ever repeated, because repeating them cannot do anything
 * twice: getting a connection, before any statement was sent, and a plain read
 * whose connection broke. Writes are never repeated here.
 */
import { isTransientDatabaseConnectionError } from "./startupDatabaseRetry.js";

type AnyClient = { release: (error?: unknown) => void };
type ConnectCallback = (error: Error | undefined, client: any, release: (error?: unknown) => void) => void;
export interface ConnectablePool {
  connect: (...args: any[]) => any;
}
export interface ConnectionRetryOptions {
  /** Used when this pool gives no connection at all, e.g. the primary for a read replica. */
  fallback?: ConnectablePool;
  delaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onTrouble?: (error: unknown, next: "retry" | "fallback" | "give-up") => void;
}

/** After a complete failure others do not queue up behind the same retries. */
const DOWN_FOR_MS = 5_000;
const FALLBACK_FOR_MS = 30_000;

export function retryConnections<P extends ConnectablePool>(pool: P, options: ConnectionRetryOptions = {}): P {
  const { fallback, onTrouble } = options;
  const delays = options.delaysMs ?? (fallback ? [] : [250, 750, 2_000]);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const connect = pool.connect.bind(pool) as () => Promise<AnyClient>;
  let downUntil = 0;

  const acquire = async (): Promise<AnyClient> => {
    if (fallback && now() < downUntil) return fallback.connect();
    for (let attempt = 0; ; attempt++) {
      try {
        const client = await connect();
        downUntil = 0;
        return client;
      } catch (error) {
        if (fallback) {
          onTrouble?.(error, "fallback");
          downUntil = now() + FALLBACK_FOR_MS;
          return fallback.connect();
        }
        const more = attempt < delays.length && now() >= downUntil && isTransientDatabaseConnectionError(error);
        onTrouble?.(error, more ? "retry" : "give-up");
        if (!more) {
          if (isTransientDatabaseConnectionError(error)) downUntil = now() + DOWN_FOR_MS;
          throw error;
        }
        await sleep(delays[attempt]);
      }
    }
  };

  pool.connect = ((callback?: ConnectCallback) => {
    const client = acquire();
    if (typeof callback !== "function") return client;
    client.then(
      (ready) => callback(undefined, ready, ready.release),
      (error) => callback(error, undefined, () => {}),
    );
    return undefined;
  }) as P["connect"];
  return pool;
}

/** A read that changes nothing, so asking twice gives the same as asking once. */
export function isPlainRead(sql: string): boolean {
  return /^\s*select\b/i.test(sql) &&
    /\bfrom\b/i.test(sql) &&
    !sql.includes(";") &&
    !/\bfor\s+(?:update|share|no\s+key|key\s+share)\b/i.test(sql) &&
    !/\b(?:pg_\w+|nextval|setval|set_config|lo_\w+|dblink\w*|commerce_\w+)\s*\(/i.test(sql);
}

/** Runs a query; a plain read whose connection broke is asked once more. */
export async function readTwiceIfBroken<T>(sql: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!isPlainRead(sql) || !isTransientDatabaseConnectionError(error)) throw error;
    return run();
  }
}
