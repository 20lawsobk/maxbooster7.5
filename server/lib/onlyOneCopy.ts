import { randomUUID } from "node:crypto";
import { logger } from "../logger.js";

/**
 * Lets one copy of the app do a job that every copy has planned.
 *
 * Every copy runs the same timers. Without this, four copies would send each
 * daily mail four times. The first copy to reserve a period in storage does the
 * job; for the others that period is over. When storage is away, only the first
 * copy may, so a job runs at most once either way.
 */
const me = randomUUID();
const copies = () => Math.max(1, Number(process.env.PDIM_CLUSTER_WORKERS) || 1);
const firstCopy = () => (process.env.CLUSTER_WORKER_ID ?? "0") === "0";

type Reserve = (key: string, owner: string, ms: number) => Promise<boolean>;
const reserveInStorage: Reserve = async (key, owner, ms) => {
  const { getRedisClient } = await import("./redisClient.js");
  return (await (getRedisClient() as any).set(key, owner, "PX", ms, "NX")) === "OK";
};

/** Runs `work` in one copy per period of `everyMs`. Resolves to whether it was this one. */
export async function onlyOneCopy(name: string, everyMs: number, work: () => unknown, { now = Date.now(), reserve = reserveInStorage } = {}): Promise<boolean> {
  if (copies() > 1) {
    let mine: boolean;
    try {
      // Timers of different copies differ by seconds, so a period starts at the same moment for all.
      mine = await reserve(`only-one-copy:${name}:${Math.floor(now / everyMs)}`, me, Math.max(60_000, everyMs * 2));
    } catch (error) {
      mine = firstCopy();
      logger.warn({ err: error, job: name }, `[OnlyOneCopy] Storage is away; ${mine ? "the first copy does this job" : "left to the first copy"}`);
    }
    if (!mine) return false;
  }
  await work();
  return true;
}
