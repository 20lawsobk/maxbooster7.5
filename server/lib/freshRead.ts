/**
 * Reads that many visitors need at the same moment are done once for all of them.
 *
 * Who asks while a read is under way gets the next one, never the running one:
 * nobody ever receives an answer that was read before they asked. So this may be
 * used for sign-ins and safety switches, where a remembered answer may not.
 */
export function batchedRead<T>(
  readMany: (keys: string[]) => Promise<Map<string, T>>,
  { together = 200, atOnce = 2 } = {},
): (key: string) => Promise<T | undefined> {
  type Waiter = { resolve: (value: T | undefined) => void; reject: (error: unknown) => void };
  const waiting = new Map<string, Waiter[]>();
  let running = 0, scheduled = false;

  const run = async () => {
    const keys = [...waiting.keys()].slice(0, together);
    if (!keys.length) return;
    const waiters = keys.map((key) => waiting.get(key)!);
    for (const key of keys) waiting.delete(key);
    running++;
    try {
      const found = await readMany(keys);
      waiters.forEach((group, index) => { for (const { resolve } of group) resolve(found.get(keys[index])); });
    } catch (error) {
      for (const group of waiters) for (const { reject } of group) reject(error);
    } finally {
      running--;
      start();
    }
  };
  // Everything that arrives in the same turn of the event loop travels together.
  const start = () => {
    if (scheduled || running >= atOnce || !waiting.size) return;
    scheduled = true;
    setImmediate(() => { scheduled = false; void run(); if (waiting.size) start(); });
  };

  return (key) => new Promise((resolve, reject) => {
    const group = waiting.get(key);
    if (group) group.push({ resolve, reject });
    else waiting.set(key, [{ resolve, reject }]);
    start();
  });
}

/** The same for one value that everybody shares. */
export function sharedRead<T>(read: () => Promise<T>): () => Promise<T> {
  const get = batchedRead<T>(async ([key]) => new Map([[key, await read()]]), { atOnce: 1 });
  return async () => (await get("")) as T;
}
