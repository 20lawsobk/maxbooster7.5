import type { Cluster } from "cluster";
import type { Server } from "http";

/**
 * Keep the primary's liveness socket until every worker has bound the public
 * application port. The cluster "online" event only means the process started;
 * workers can still be loading routes and dependencies before they listen.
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

  cluster.on("exit", (worker) => {
    if (!released) listeningWorkers.delete(worker.id);
  });

  cluster.on("listening", (worker, address) => {
    if (Number(address.port) !== primaryPort) return;
    listeningWorkers.add(worker.id);

    if (listeningWorkers.size >= workerCount && !released) {
      released = true;
      primaryServer.close(onReleased);
    }
  });
}
