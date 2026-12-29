/**
 * Keeps the application workers alive.
 *
 * A worker can fail in four ways, and customers should not notice any of them:
 *  - it exits: another one is started (slower when it keeps happening);
 *  - it freezes (alive, but answering nothing): it is ended and started again;
 *  - it reports a fault: a replacement is brought up first, then it retires;
 *  - new code has to be loaded: the same, one worker after another.
 *
 * A replacement that cannot start never costs a working worker.
 */
export interface PoolWorker {
  id: number;
  process: { pid?: number; kill(signal?: NodeJS.Signals): boolean };
}
export interface PoolCluster {
  fork(env?: Record<string, string>): PoolWorker;
  on(event: string, listener: (...args: any[]) => void): unknown;
}
export interface WorkerPoolOptions {
  workerCount: number;
  now?: () => number;
  later?: (run: () => void, ms: number) => unknown;
  log?: Pick<Console, "log" | "warn" | "error">;
}

export const WORKER_ALIVE_EVERY_MS = 5_000;
/** Loading every route can keep a starting worker busy, so this counts once it is ready. */
export const FROZEN_AFTER_MS = 60_000;
/** The system goes on giving a frozen worker its share of the visitors, so with others at hand it goes sooner. */
export const FROZEN_WITH_OTHERS_AFTER_MS = 20_000;
export const NEVER_STARTED_AFTER_MS = 5 * 60_000;
export const CHECK_EVERY_MS = 5_000;
export const RETIRE_WITHIN_MS = 30_000;
export const REPLACEMENT_READY_WITHIN_MS = 10 * 60_000;
export const MAX_RESTARTS_PER_MINUTE = 10;
export const CRASH_LOOP_DELAY_MS = 30_000;

type Phase = "serving" | "replacement" | "retiring";
interface Entry {
  worker: PoolWorker;
  env: Record<string, string>;
  phase: Phase;
  startedAt: number;
  lastAliveAt: number | null;
  ready: boolean;
  /** For a replacement: settles once it is ready, or has failed. */
  settle?: (ready: boolean) => void;
}

export function superviseWorkers(cluster: PoolCluster, options: WorkerPoolOptions) {
  const { workerCount } = options;
  const now = options.now ?? Date.now;
  const later = options.later ?? ((run, ms) => {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return timer;
  });
  const log = options.log ?? console;
  const entries = new Map<number, Entry>();
  /** worker id -> the replacement being prepared for it */
  const replacing = new Map<number, Promise<boolean>>();
  const successors = new Map<number, number>();
  const restarts: number[] = [];
  let stopping = false;
  let rolling = false;
  let lastCheckAt = now();

  const fork = (env: Record<string, string>, phase: Phase): Entry => {
    // While somebody else is serving, a new worker takes no visitors before
    // every page works. Alone, it opens the port at once and shows progress.
    const covered = [...entries.values()].some((other) => other.ready && other.phase !== "retiring");
    const worker = cluster.fork(covered ? { ...env, WORKER_LISTEN_WHEN_READY: "1" } : env);
    const entry: Entry = { worker, env, phase, startedAt: now(), lastAliveAt: null, ready: false };
    entries.set(worker.id, entry);
    return entry;
  };

  const respawn = (env: Record<string, string>) => {
    if (stopping) return;
    while (restarts.length && restarts[0] < now() - 60_000) restarts.shift();
    const crashLoop = restarts.length >= MAX_RESTARTS_PER_MINUTE;
    if (crashLoop) {
      log.error(
        `[Cluster] ${restarts.length} worker restarts in the last minute — waiting ${CRASH_LOOP_DELAY_MS / 1000}s before the next one`,
      );
    } else restarts.push(now());
    later(() => { if (!stopping) fork(env, "serving"); }, crashLoop ? CRASH_LOOP_DELAY_MS : 500);
  };

  const end = (entry: Entry, signal: NodeJS.Signals) => {
    try { entry.worker.process.kill(signal); } catch { /* already gone */ }
  };

  const retire = (entry: Entry) => {
    entry.phase = "retiring";
    end(entry, "SIGTERM");
    later(() => { if (entries.has(entry.worker.id)) end(entry, "SIGKILL"); }, RETIRE_WITHIN_MS);
  };

  /** Bring up a new worker, then let the old one finish. Resolves false when the old one stays. */
  const replace = (id: number, reason: string): Promise<boolean> => {
    const running = replacing.get(id);
    if (running) return running;
    const old = entries.get(id);
    if (!old || stopping || old.phase !== "serving") return Promise.resolve(false);
    log.warn(`[Cluster] Preparing a replacement for worker ${old.worker.process.pid} (${reason})`);
    const next = fork(old.env, "replacement");
    successors.set(id, next.worker.id);
    const done = new Promise<boolean>((resolve) => {
      next.settle = resolve;
      later(() => {
        if (next.phase !== "replacement") return;
        log.error(`[Cluster] Replacement worker ${next.worker.process.pid} did not become ready — keeping the old one`);
        next.phase = "retiring";
        end(next, "SIGKILL");
        next.settle?.(false);
      }, REPLACEMENT_READY_WITHIN_MS);
    }).then((ready) => {
      replacing.delete(id);
      successors.delete(id);
      if (ready) {
        next.phase = "serving";
        const previous = entries.get(id);
        if (previous) {
          log.log(`[Cluster] Worker ${next.worker.process.pid} is ready — retiring worker ${previous.worker.process.pid}`);
          retire(previous);
        }
      }
      return ready;
    });
    replacing.set(id, done);
    return done;
  };

  /** One worker after another, so somebody is always serving. Stops at the first that cannot start. */
  const roll = async (reason: string): Promise<boolean> => {
    if (rolling || stopping) {
      log.log("[Cluster] Rolling restart already in progress — ignoring the duplicate");
      return false;
    }
    rolling = true;
    try {
      for (const entry of [...entries.values()].filter((item) => item.phase === "serving")) {
        if (!entries.has(entry.worker.id)) continue; // it exited meanwhile and already runs new code
        if (!(await replace(entry.worker.id, reason))) {
          log.error("[Cluster] Rolling restart stopped: the new version did not start. The present version keeps serving.");
          return false;
        }
      }
      log.log("[Cluster] Rolling restart complete — every worker runs the new code");
      return true;
    } finally {
      rolling = false;
    }
  };

  const check = () => {
    const at = now();
    // The whole machine was paused, not one worker: give everybody a fresh start.
    const paused = at - lastCheckAt > CHECK_EVERY_MS * 3;
    lastCheckAt = at;
    const answering = [...entries.values()].filter((entry) =>
      entry.ready && entry.phase !== "retiring" && at - (entry.lastAliveAt ?? 0) <= WORKER_ALIVE_EVERY_MS * 2);
    for (const entry of entries.values()) {
      if (paused && entry.lastAliveAt !== null) entry.lastAliveAt = at;
      if (entry.phase === "retiring" || stopping) continue;
      const silentFor = at - (entry.lastAliveAt ?? entry.startedAt);
      const patience = !entry.ready ? NEVER_STARTED_AFTER_MS : answering.length ? FROZEN_WITH_OTHERS_AFTER_MS : FROZEN_AFTER_MS;
      if (silentFor <= patience) continue;
      log.error(`[Cluster] Worker ${entry.worker.process.pid} has not answered for ${Math.round(silentFor / 1000)}s — restarting it`);
      entry.lastAliveAt = at; // once per freeze
      end(entry, "SIGKILL"); // a frozen process cannot act on a polite request
    }
  };

  cluster.on("exit", (worker: PoolWorker, code: number | null, signal: string | null) => {
    const entry = entries.get(worker.id);
    entries.delete(worker.id);
    if (!entry || stopping) return;
    const how = signal ? `signal=${signal}` : `code=${code}`;
    if (entry.phase === "retiring") {
      log.log(`[Cluster] Worker ${worker.process.pid} retired (${how})`);
      return;
    }
    if (entry.phase === "replacement") {
      log.error(`[Cluster] Replacement worker ${worker.process.pid} exited before it was ready (${how})`);
      entry.phase = "retiring";
      const waitingFor = [...successors].find(([, next]) => next === worker.id)?.[0];
      entry.settle?.(false);
      // The worker it was meant for is gone too, so this place is empty.
      if (waitingFor === undefined || !entries.has(waitingFor)) respawn(entry.env);
      return;
    }
    if (successors.has(worker.id)) {
      log.error(`[Cluster] Worker ${worker.process.pid} exited (${how}) — its replacement is already starting`);
      return;
    }
    log.error(`[Cluster] Worker ${worker.process.pid} exited (${how}) — restarting`);
    respawn(entry.env);
  });

  cluster.on("message", (worker: PoolWorker, message: unknown) => {
    const entry = entries.get(worker.id);
    if (!entry || !message || typeof message !== "object") return;
    const { type, reason } = message as { type?: unknown; reason?: unknown };
    if (type === "worker:alive") entry.lastAliveAt = now();
    else if (type === "worker:ready") {
      entry.lastAliveAt = now();
      entry.ready = true;
      if (entry.phase === "replacement") entry.settle?.(true);
    } else if (type === "worker:fault") {
      const tryAgain = (attempt: number) => {
        void replace(worker.id, `it reported a fault: ${String(reason ?? "unknown")}`).then((ready) => {
          const still = entries.get(worker.id);
          if (ready || stopping || still?.phase !== "serving") return;
          // Three replacements failed: a clean start is the best that is left.
          if (attempt >= 3) end(still, "SIGTERM");
          else later(() => tryAgain(attempt + 1), CRASH_LOOP_DELAY_MS);
        });
      };
      if (entry.phase === "serving" && !replacing.has(worker.id)) tryAgain(1);
    }
  });

  return {
    /** Staggered, so workers do not all connect to storage in the same instant. */
    start(staggerMs = 300) {
      for (let index = 0; index < workerCount; index++) {
        const env = { PDIM_CLUSTER_WORKERS: String(workerCount), CLUSTER_WORKER_ID: String(index) };
        if (index === 0) fork(env, "serving");
        else later(() => { if (!stopping) fork(env, "serving"); }, index * staggerMs);
      }
      const timer = setInterval(check, CHECK_EVERY_MS);
      timer.unref?.();
      return () => clearInterval(timer);
    },
    check,
    replace,
    roll,
    stop() { stopping = true; },
    workers: () => [...entries.values()].map((entry) => entry.worker),
  };
}
