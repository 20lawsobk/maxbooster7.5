import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHECK_EVERY_MS, CRASH_LOOP_DELAY_MS, FROZEN_AFTER_MS, FROZEN_WITH_OTHERS_AFTER_MS, NEVER_STARTED_AFTER_MS,
  REPLACEMENT_READY_WITHIN_MS, RETIRE_WITHIN_MS, superviseWorkers,
} from "../../server/clusterWorkerPool.js";

class FakeCluster extends EventEmitter {
  forks: Array<{ id: number; env: Record<string, string>; signals: string[]; process: { pid: number; kill: (signal?: string) => boolean } }> = [];
  fork(env: Record<string, string> = {}) {
    const id = this.forks.length + 1;
    const worker = { id, env, signals: [] as string[], process: { pid: 100 + id, kill: (signal = "SIGTERM") => { worker.signals.push(signal); return true; } } };
    this.forks.push(worker);
    return worker as never;
  }
  say(id: number, type: string, more = {}) { this.emit("message", this.forks[id - 1], { type, ...more }); }
  exit(id: number, code: number | null = 1, signal: string | null = null) { this.emit("exit", this.forks[id - 1], code, signal); }
}

let time = 0;
let timers: Array<{ at: number; run: () => void }> = [];
const advance = async (ms: number) => {
  const until = time + ms;
  for (;;) {
    timers.sort((a, b) => a.at - b.at);
    if (!timers.length || timers[0].at > until) break;
    const timer = timers.shift()!;
    time = Math.max(time, timer.at);
    timer.run();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  }
  time = until;
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
};
const setup = (workerCount = 1) => {
  const cluster = new FakeCluster();
  const log = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const pool = superviseWorkers(cluster, { workerCount, log, now: () => time, later: (run, ms) => { timers.push({ at: time + ms, run }); } });
  pool.start()();
  return { cluster, pool, log };
};
/** Checks happen every few seconds in real life; a single late one means the machine slept. */
const watch = async (pool: { check(): void }, ms: number) => {
  for (let passed = 0; passed < ms; passed += CHECK_EVERY_MS) { await advance(CHECK_EVERY_MS); pool.check(); }
};

describe("application workers", () => {
  beforeEach(() => { time = 1_000_000; timers = []; });

  it("replaces a worker that exits, with the same place in the cluster", async () => {
    const { cluster } = setup(2);
    await advance(300);
    expect(cluster.forks.map((worker) => worker.env.CLUSTER_WORKER_ID)).toEqual(["0", "1"]);
    cluster.exit(1);
    await advance(500);
    expect(cluster.forks).toHaveLength(3);
    expect(cluster.forks[2].env).toMatchObject({ CLUSTER_WORKER_ID: "0", PDIM_CLUSTER_WORKERS: "2" });
  });

  it("slows down a crash loop but never gives up", async () => {
    const { cluster } = setup();
    for (let round = 1; round <= 11; round++) { cluster.exit(round); if (round <= 10) await advance(500); }
    expect(cluster.forks).toHaveLength(11);
    await advance(CRASH_LOOP_DELAY_MS - 1);
    expect(cluster.forks).toHaveLength(11);
    await advance(1);
    expect(cluster.forks).toHaveLength(12);
  });

  it("restarts a frozen worker and leaves a talking one alone", async () => {
    const { cluster, pool } = setup(2);
    await advance(300);
    cluster.say(1, "worker:ready"); cluster.say(2, "worker:ready");
    for (let passed = 0; passed <= FROZEN_WITH_OTHERS_AFTER_MS; passed += CHECK_EVERY_MS) {
      expect(cluster.forks[0].signals).toEqual([]);
      await advance(CHECK_EVERY_MS);
      cluster.say(2, "worker:alive");
      pool.check();
    }
    expect(cluster.forks[0].signals).toEqual(["SIGKILL"]);
    expect(cluster.forks[1].signals).toEqual([]);
  });

  it("is more patient with the only worker, and with all of them at once", async () => {
    for (const workers of [1, 2]) {
      const { cluster, pool } = setup(workers);
      await advance(300);
      cluster.forks.forEach(({ id }) => cluster.say(id, "worker:ready"));
      await watch(pool, FROZEN_AFTER_MS);
      expect(cluster.forks[0].signals).toEqual([]);
      await watch(pool, CHECK_EVERY_MS);
      expect(cluster.forks[0].signals).toEqual(["SIGKILL"]);
    }
  });

  it("restarts a worker that never came up", async () => {
    const { cluster, pool } = setup();
    await watch(pool, NEVER_STARTED_AFTER_MS + CHECK_EVERY_MS);
    expect(cluster.forks[0].signals).toEqual(["SIGKILL"]);
  });

  it("blames nobody when the whole machine was paused", async () => {
    const { cluster, pool } = setup();
    cluster.say(1, "worker:ready");
    await advance(60 * 60_000);
    pool.check();
    expect(cluster.forks[0].signals).toEqual([]);
  });

  it("starts the replacement before a faulty worker leaves", async () => {
    const { cluster } = setup();
    cluster.say(1, "worker:ready");
    cluster.say(1, "worker:fault", { reason: "boom" });
    cluster.say(1, "worker:fault", { reason: "boom" });
    expect(cluster.forks).toHaveLength(2);
    expect(cluster.forks[1].env).toMatchObject({ CLUSTER_WORKER_ID: "0", WORKER_LISTEN_WHEN_READY: "1" });
    expect(cluster.forks[0].signals).toEqual([]);
    cluster.say(2, "worker:ready");
    await advance(0);
    expect(cluster.forks[0].signals).toEqual(["SIGTERM"]);
    cluster.exit(1, 0);
    await advance(RETIRE_WITHIN_MS);
    expect(cluster.forks).toHaveLength(2);
  });

  it("ends a retiring worker that will not leave", async () => {
    const { cluster } = setup();
    cluster.say(1, "worker:ready");
    cluster.say(1, "worker:fault");
    cluster.say(2, "worker:ready");
    await advance(0);
    await advance(RETIRE_WITHIN_MS);
    expect(cluster.forks[0].signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("does not start two when a faulty worker dies while its replacement is starting", async () => {
    const { cluster } = setup();
    cluster.say(1, "worker:ready");
    cluster.say(1, "worker:fault");
    cluster.exit(1);
    await advance(60_000);
    expect(cluster.forks).toHaveLength(2);
    cluster.say(2, "worker:ready");
    await advance(0);
    cluster.exit(2);
    await advance(500);
    expect(cluster.forks).toHaveLength(3); // the replacement is a full member now
  });

  it("fills the place when the faulty worker and its replacement are both gone", async () => {
    const { cluster } = setup();
    cluster.say(1, "worker:ready");
    cluster.say(1, "worker:fault");
    cluster.exit(1); cluster.exit(2);
    await advance(500);
    expect(cluster.forks).toHaveLength(3);
  });

  it("keeps the working version when new code cannot start", async () => {
    const { cluster, pool, log } = setup(2);
    await advance(300);
    cluster.say(1, "worker:ready"); cluster.say(2, "worker:ready");
    const rolled = pool.roll("update");
    cluster.exit(3);
    await expect(rolled).resolves.toBe(false);
    await advance(60_000);
    expect(cluster.forks).toHaveLength(3);
    expect(cluster.forks[0].signals).toEqual([]);
    expect(cluster.forks[1].signals).toEqual([]);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining("present version keeps serving"));
  });

  it("gives up on new code that never becomes ready, and can roll again", async () => {
    const { cluster, pool } = setup();
    cluster.say(1, "worker:ready");
    const rolled = pool.roll("update");
    await expect(pool.roll("again")).resolves.toBe(false);
    await advance(REPLACEMENT_READY_WITHIN_MS);
    await expect(rolled).resolves.toBe(false);
    expect(cluster.forks[1].signals).toEqual(["SIGKILL"]);
    cluster.exit(2, null, "SIGKILL");
    const second = pool.roll("fixed");
    cluster.say(3, "worker:ready");
    await expect(second).resolves.toBe(true);
    expect(cluster.forks[0].signals).toEqual(["SIGTERM"]);
  });

  it("rolls one worker at a time", async () => {
    const { cluster, pool } = setup(2);
    await advance(300);
    cluster.say(1, "worker:ready"); cluster.say(2, "worker:ready");
    const rolled = pool.roll("update");
    expect(cluster.forks).toHaveLength(3);
    cluster.say(3, "worker:ready");
    await advance(0);
    expect(cluster.forks).toHaveLength(4);
    expect(cluster.forks[1].signals).toEqual([]);
    cluster.say(4, "worker:ready");
    await expect(rolled).resolves.toBe(true);
    expect(cluster.forks[1].signals).toEqual(["SIGTERM"]);
  });

  it("starts nothing once the application is closing", async () => {
    const { cluster, pool } = setup();
    pool.stop();
    cluster.exit(1);
    await advance(60_000);
    expect(cluster.forks).toHaveLength(1);
  });
});
