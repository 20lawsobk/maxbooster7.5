import { randomUUID } from "node:crypto";

/**
 * One after another across all copies of the app, for work that reads something
 * from storage, changes it and writes it back.
 */
export interface LockStorage {
  set(key: string, value: string, ...options: unknown[]): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(...keys: string[]): Promise<unknown>;
}

/** A copy that dies while it works gives the lock back after this time. */
const HELD_MS = 30_000;

export async function withCopyLock<T>(storage: LockStorage, name: string, work: () => Promise<T>, { heldMs = HELD_MS } = {}): Promise<T> {
  const key = `copy-lock:${name}`, mine = randomUUID();
  // Longer than a lock can be held, so that waiting always comes to an end.
  for (const giveUp = Date.now() + heldMs * 2, start = Date.now(); (await storage.set(key, mine, "PX", heldMs, "NX")) !== "OK";) {
    if (Date.now() > giveUp) throw new Error(`"${name}" is still being changed by another copy of the app`);
    const waited = Date.now() - start;
    await new Promise((resolve) => setTimeout(resolve, Math.min(200, 5 + waited / 5) * (0.5 + Math.random())));
  }
  // Large work takes longer: keep the lock as long as this copy lives.
  const renew = setInterval(() => void storage.set(key, mine, "PX", heldMs, "XX").catch(() => {}), heldMs / 3);
  renew.unref?.();
  try { return await work(); } finally {
    clearInterval(renew);
    await storage.get(key).then((holder) => holder === mine ? storage.del(key) : undefined).catch(() => {}); // it ends by itself
  }
}
