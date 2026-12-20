import type { Cluster } from "cluster";
import type { Server } from "http";

/**
 * Keep the primary's liveness socket until every worker has bound the public
 * application port. The cluster "online" event only means the process started;
 * workers can still be loading routes and dependencies before they listen.
 *
 * NOTE: In Node.js, workers that bind with `{ reusePort: true }` use OS-level
 * SO_REUSEPORT sockets and do NOT emit `cluster.on("listening")` on the primary.
 * Workers therefore also send an explicit `{ type: "worker:listening", port }`
 * IPC message from their `httpServer.listen` callback, and we handle both.
 */
export function releasePrimaryPortWhenWorkersListen(
  cluster: Cluster,
  primaryServer: Server,
  workerCount: number,
  primaryPort: number,
  onReleased: () => void,
): void {
  if (!Number.isInteger(workerCount) || workerCount < 1) {
    throw new RangeError(`workerCount must be a positive integer; got ${workerCount}`);
  }

  const listeningWorkers = new Set<number>();
  let released = false;

  const markWorkerListening = (workerId: number, port: unknown) => {
    if (Number(port) !== primaryPort) return;
    listeningWorkers.add(workerId);

    if (listeningWorkers.size >= workerCount && !released) {
      released = true;
      primaryServer.close(onReleased);
      // Close idle keep-alive sockets so Replit's reverse proxy immediately stops
      // reusing connections pinned to the primary health server.
      if (typeof primaryServer.closeIdleConnections === "function") {
        primaryServer.closeIdleConnections();
      }
    }
  };

  cluster.on("exit", (worker) => {
    if (!released) listeningWorkers.delete(worker.id);
  });

  cluster.on("listening", (worker, address) => {
    markWorkerListening(worker.id, address?.port);
  });

  cluster.on("message", (worker, message: unknown) => {
    if (
      message &&
      typeof message === "object" &&
      (message as { type?: unknown }).type === "worker:listening"
    ) {
      markWorkerListening(worker.id, (message as { port?: unknown }).port);
    }
  });
}
