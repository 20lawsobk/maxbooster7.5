/**
 * The cluster primary's part of server/lib/sharedMap.ts: passes changes from one
 * copy of the app on to all others and reports back when they have them.
 */
export interface RelayWorker { id: number; isConnected(): boolean; send(message: unknown): boolean }
export interface RelayCluster { on(event: string, listener: (...args: any[]) => void): unknown }

export function relaySharedMaps(cluster: RelayCluster): void {
  /** Copies that listen. One that is still starting reads the stored state instead. */
  const joined = new Map<number, RelayWorker>();
  const open = new Map<string, { from: RelayWorker; id: number; left: Set<number> }>();
  const send = (worker: RelayWorker, message: unknown): boolean => {
    try { return worker.isConnected() && (worker.send(message), true); } catch { return false; /* it is leaving */ }
  };
  const settle = (key: string, by: number) => {
    const entry = open.get(key);
    if (!entry) return;
    entry.left.delete(by);
    if (entry.left.size) return;
    open.delete(key);
    send(entry.from, { type: "shared:done", id: entry.id });
  };
  cluster.on("message", (worker: RelayWorker, message: any) => {
    if (message?.type === "shared:hello") joined.set(worker.id, worker);
    else if (message?.type === "shared:changes") {
      const key = `${worker.id}:${message.id}`;
      const others = [...joined.values()].filter((other) => other.id !== worker.id);
      const everybody = 0; // stands for "all have been told"
      open.set(key, { from: worker, id: message.id, left: new Set([everybody, ...others.map(({ id }) => id)]) });
      for (const other of others) if (!send(other, { type: "shared:apply", from: worker.id, id: message.id, changes: message.changes })) settle(key, other.id);
      settle(key, everybody);
    } else if (message?.type === "shared:applied") settle(`${message.from}:${message.id}`, worker.id);
  });
  cluster.on("exit", (worker: RelayWorker) => {
    joined.delete(worker.id);
    for (const [key, entry] of [...open]) {
      if (entry.from.id === worker.id) open.delete(key);
      else settle(key, worker.id);
    }
  });
}
