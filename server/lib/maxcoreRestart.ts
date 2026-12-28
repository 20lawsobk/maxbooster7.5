/**
 * Carry a MaxCore request through a supervised restart.
 *
 * MaxCore runs beside the app and is restarted automatically when it stops.
 * While it restarts, new connections are refused.
 */

/** A supervised restart normally takes well under a minute. */
const RESTART_WAIT_MS = Number(process.env.MAXCORE_RESTART_WAIT_MS ?? 60_000);
const RESTART_POLL_MS = 2_000;

/** True only when the connection was refused, i.e. nothing was sent. */
export function wasNeverSent(error: unknown): boolean {
  const seen = error as { code?: unknown; cause?: { code?: unknown; errors?: unknown[] } } | null;
  const codes = [seen?.code, seen?.cause?.code,
    ...(Array.isArray(seen?.cause?.errors)
      ? seen.cause.errors.map((entry) => (entry as { code?: unknown })?.code) : [])];
  return codes.includes("ECONNREFUSED");
}

let refusedSince: number | null = null;
let lastRefusedAt = 0;

/**
 * Send once, and again only while MaxCore is refusing connections. A request
 * that may have been received is never repeated, so nothing is created twice.
 *
 * The wait belongs to the outage, not to each request: when MaxCore stays away
 * longer than a restart takes, later callers hear so at once.
 */
export async function sendThroughRestart<T>(
  send: () => Promise<T>,
  waitMs = RESTART_WAIT_MS,
  pollMs = RESTART_POLL_MS,
): Promise<T> {
  for (;;) {
    try {
      const result = await send();
      refusedSince = null;
      return result;
    } catch (error) {
      if (!wasNeverSent(error)) {
        refusedSince = null;
        throw error;
      }
      const now = Date.now();
      // Nobody asked for a while, so this may be a new outage.
      if (refusedSince === null || now - lastRefusedAt > Math.max(waitMs, pollMs)) refusedSince = now;
      lastRefusedAt = now;
      if (now + pollMs > refusedSince + waitMs) throw error;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}
