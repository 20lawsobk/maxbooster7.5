import { afterEach, describe, expect, it, vi } from "vitest";
import { DistributedRateLimiter, type SlidingWindowRedis } from "../../server/middleware/scalableRateLimiter.js";

/** The shared counter of all workers, as the storage's script keeps it. */
function sharedCounter() {
  let hits: number[] = [];
  const counter = {
    calls: 0, down: false,
    async eval(_script: string, _keys: number, _key: string, from: string, limit: string, now: string, _id: string, _ttl: string, batch: string) {
      counter.calls++;
      if (counter.down) throw new Error("synthetic outage");
      hits = hits.filter((at) => at >= Number(from));
      if (hits.length + Number(batch) > Number(limit)) return [1, 0];
      for (let index = 0; index < Number(batch); index++) hits.push(Number(now));
      return [0, Number(limit) - hits.length];
    },
    async zcount() { throw new Error("synthetic outage"); },
  };
  return counter as typeof counter & SlidingWindowRedis;
}
const allowed = async (limiter: DistributedRateLimiter, visits: number, key = "visitor") => {
  let count = 0;
  for (let index = 0; index < visits; index++) if (!(await limiter.isRateLimited(key)).limited) count++;
  return count;
};
afterEach(() => vi.useRealTimers());

describe("rate limits", () => {
  it("cost an ordinary visitor no call, and still stop exactly at the limit", async () => {
    const counter = sharedCounter();
    const limiter = new DistributedRateLimiter({ windowMs: 60_000, maxRequests: 1_000 }, counter);
    expect(await allowed(limiter, 250)).toBe(250);
    expect(counter.calls).toBe(0);
    expect(await allowed(limiter, 2_000)).toBe(750);
  });

  it("are shared by all workers once a visitor is busy", async () => {
    const counter = sharedCounter();
    const [one, two] = [1, 2].map(() => new DistributedRateLimiter({ windowMs: 60_000, maxRequests: 1_000 }, counter));
    const total = await allowed(one, 900) + await allowed(two, 900);
    expect(total).toBeGreaterThanOrEqual(1_000);
    expect(total).toBeLessThanOrEqual(1_250);
  });

  it("are exact from the first request when they are small", async () => {
    const counter = sharedCounter();
    const limiter = new DistributedRateLimiter({ windowMs: 60_000, maxRequests: 10 }, counter);
    await allowed(limiter, 1);
    expect(counter.calls).toBe(1);
    expect(await allowed(limiter, 30)).toBe(9);
  });

  it("open again in the next window", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const counter = sharedCounter();
    const limiter = new DistributedRateLimiter({ windowMs: 60_000, maxRequests: 100 }, counter);
    expect(await allowed(limiter, 300)).toBe(100);
    vi.setSystemTime(1_000_000 + 61_000);
    expect(await allowed(limiter, 300)).toBe(100);
  });

  it("follow a limit that an administrator changes, and keep working when the shared counter is away", async () => {
    const counter = sharedCounter();
    let limit = 200;
    const handle = new DistributedRateLimiter({ windowMs: 60_000, maxRequests: 1_000, resolveMaxRequests: async () => limit }, counter).middleware();
    const visit = async (ip: string) => {
      const res = { statusCode: 200, setHeader() {}, status(code: number) { this.statusCode = code; return this; }, json() { return this; } };
      await handle({ ip } as never, res as never, () => {});
      return res.statusCode;
    };
    const good = async (ip: string, visits: number) => (await Promise.all(Array.from({ length: visits }, () => visit(ip)))).filter((code) => code === 200).length;
    expect(await good("192.0.2.1", 400)).toBeLessThanOrEqual(210);
    limit = 100;
    counter.down = true;
    const during = await good("192.0.2.2", 400);
    expect(during).toBeGreaterThanOrEqual(100);
    expect(during).toBeLessThanOrEqual(130);
  });
});
