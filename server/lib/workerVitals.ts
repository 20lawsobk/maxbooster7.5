/** What an application worker tells the cluster primary about itself. */
import { WORKER_ALIVE_EVERY_MS } from "../clusterWorkerPool.js";

/** True for a worker that joins others which already serve every page. */
export const listensWhenReady = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.CLUSTER_WORKER_ID !== undefined && env.WORKER_LISTEN_WHEN_READY === "1";

function tell(message: Record<string, unknown>): boolean {
  if (typeof process.send !== "function" || process.env.CLUSTER_WORKER_ID === undefined) return false;
  try {
    process.send(message);
    return true;
  } catch {
    return false; // the channel closes first during shutdown
  }
}

/** A worker that stops sending this is frozen, and the primary restarts it. */
export function startWorkerVitals(): void {
  if (!tell({ type: "worker:alive" })) return;
  setInterval(() => tell({ type: "worker:alive" }), WORKER_ALIVE_EVERY_MS).unref();
}

/** Every page and API of this worker is available. */
export const announceWorkerReady = (): boolean => tell({ type: "worker:ready" });

/** This worker takes no new visitors; the primary covers the port if nobody else does. */
export const announceWorkerClosing = (): boolean => tell({ type: "worker:closing" });

/** Ask for a replacement to be started before this worker leaves. False when nobody can provide one. */
export const requestReplacement = (reason: string): boolean => tell({ type: "worker:fault", reason });
