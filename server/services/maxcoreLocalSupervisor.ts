/**
 * MaxCore Local Subsystem Supervisor
 *
 * Runs the imported MaxCore API server (external/maxcore/artifacts/api-server)
 * as a supervised child process on loopback. That process in turn supervises
 * the Python AI service (ai-training-server/server.py) — we intentionally do
 * NOT bypass it: the imported Node layer owns Python lifecycle, warm-up,
 * hung-detection and the /uploads proxy, and none of its source is modified.
 *
 * Responsibilities here:
 *  - spawn the child with the correct env (loopback port, shared credentials)
 *  - restart on crash with exponential backoff
 *  - expose status for readiness probes
 *  - stop the child cleanly on shutdown
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { config } from "../config/index.js";
import { runtimePorts, loopbackUrl } from "../config/ports.js";
import { logger } from "../logger.js";
import { computeWorkerSizing, computeHyperGpuSizing, type ComputeSizingResult } from "../computeSizing.js";
import { isDevEnv } from "../lib/envHelpers.js";
import { startNeonPostgresBridge } from "../lib/neonPostgresBridge.js";
import {
  MaxcoreCheckpointStorageError,
  resolveMaxcoreCheckpointForStartup,
  withMaxcoreCheckpointPath,
} from "./maxcoreCheckpointStorage.js";
import { pythonTrustStoreEnv } from "../lib/pythonTrustStore.js";

let databaseBridge: Awaited<ReturnType<typeof startNeonPostgresBridge>> | null = null;

const MAXCORE_ROOT = path.resolve(process.cwd(), "external", "maxcore");
const API_SERVER_DIR = path.join(MAXCORE_ROOT, "artifacts", "api-server");
const TSX_BIN_CANDIDATES = [
  path.join(API_SERVER_DIR, "node_modules", ".bin", "tsx"),
  path.join(MAXCORE_ROOT, "node_modules", ".bin", "tsx"),
];

function resolveTsxBin(): string | null {
  return TSX_BIN_CANDIDATES.find((candidate) => fs.existsSync(candidate)) ?? null;
}

/** Resource-only contract; applies equally to nested Node and Python children. */
export function maxcoreResourceEnv(
  sizing: ComputeSizingResult,
  inheritedNodeOptions = "",
): Record<string, string> {
  // Worker and coordinator are separately reserved by the shared allocator.
  // Split coordinator heap between TSX launcher and actual cluster primary.
  const heapMB = Math.floor(sizing.maxcorePrimaryHeapMB / 2);
  if (!Number.isInteger(heapMB) || heapMB < 1 ||
      !Number.isInteger(sizing.workerHeapMB) || sizing.workerHeapMB < 1 ||
      !Number.isInteger(sizing.pythonThreads) || sizing.pythonThreads < 1) {
    throw new Error("MaxCore Node pool cannot fund its workers and launchers");
  }
  const nodeOptions = inheritedNodeOptions.replace(
    /--max[-_]old[-_]space[-_]size(?:=|\s+)(?:"[^"]*"|'[^']*'|\S+)/g, "",
  ).trim();
  const pythonThreads = String(Math.min(1, sizing.pythonThreads));
  return {
    NODE_OPTIONS: `${nodeOptions} --max-old-space-size=${heapMB}`.trim(),
    NODE_CLUSTER_WORKERS: String(sizing.workerCount),
    MAXCORE_NODE_WORKER_HEAP_MB: String(sizing.workerHeapMB),
    UVICORN_WORKERS: "1",
    MAXCORE_NUM_STREAMS: "1",
    UV_THREADPOOL_SIZE: "1",
    OMP_NUM_THREADS: pythonThreads,
    OPENBLAS_NUM_THREADS: pythonThreads,
    MKL_NUM_THREADS: pythonThreads,
    NUMEXPR_NUM_THREADS: pythonThreads,
    VECLIB_MAXIMUM_THREADS: pythonThreads,
    BLIS_NUM_THREADS: pythonThreads,
    OMP_THREAD_LIMIT: pythonThreads,
    OMP_MAX_ACTIVE_LEVELS: "1",
  };
}

const INITIAL_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;
// A run this long counts as healthy — resets the backoff.
const HEALTHY_RUN_MS = 60_000;

// How often to re-check for the nested workspace while a background capsule
// restore is expected to still be landing it (cheap fs.existsSync — safe to
// poll frequently so we notice completion promptly).
const WORKSPACE_RESTORE_POLL_MS = 3_000;
// Throttle for the "still waiting" log line so a multi-minute restore
// doesn't flood the log every few seconds.
const WORKSPACE_RESTORE_LOG_INTERVAL_MS = 30_000;
// After waiting this long for a background restore that never lands,
// escalate the log level so operators can find a stuck/failed extraction
// instead of only ever seeing quiet info lines.
const WORKSPACE_RESTORE_STALL_MS = 3 * 60_000;

export interface MaxcoreLocalStatus {
  enabled: boolean;
  running: boolean;
  ready: boolean;
  pid: number | null;
  restarts: number;
  lastExit: { code: number | null; signal: string | null; at: string } | null;
  error: string | null;
}

let child: ChildProcess | null = null;
let shuttingDown = false;
let restarts = 0;
let consecutiveCrashes = 0;
let lastStartAt = 0;
let restartTimer: NodeJS.Timeout | null = null;
let lastExit: MaxcoreLocalStatus["lastExit"] = null;
let startupError: string | null = null;
let lastReady = false;
let lastReadyCheck = 0;
const READY_TTL_MS = 5_000;
let readyInFlight: Promise<boolean> | null = null;

type MaxcoreAuthorityMessage = {
  type?: string;
  requestId?: number;
  ready?: boolean;
  status?: MaxcoreLocalStatus;
};

export function isMaxcoreSupervisorOwner(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.CLUSTER_WORKER_ID === undefined;
}

const isClusterWorker = !isMaxcoreSupervisorOwner();
let authorityListenerInstalled = false;
let authorityDisconnected = false;
let authorityRequestId = 0;
let authorityStatus: MaxcoreLocalStatus = {
  enabled: config.maxcoreLocal.enabled,
  running: false,
  ready: false,
  pid: null,
  restarts: 0,
  lastExit: null,
  error: "MaxCore authority has not reported readiness",
};
const authorityWaiters = new Map<
  number,
  (message: MaxcoreAuthorityMessage) => void
>();

/** Cluster workers never own or probe the loopback child directly. Only the
 * cluster primary owns the supervisor; workers trust its IPC response, which
 * is bound to the primary's process-local child handle. */
function installAuthorityListener(): void {
  if (!isClusterWorker || authorityListenerInstalled) return;
  authorityListenerInstalled = true;
  process.on("message", (raw: unknown) => {
    if (!raw || typeof raw !== "object") return;
    const message = raw as MaxcoreAuthorityMessage;
    if (message.type !== "MAXCORE_AUTHORITY_STATUS") return;
    authorityDisconnected = false;
    if (message.status) {
      authorityStatus = {
        ...message.status,
        ready: message.ready === true && message.status.ready === true,
      };
    }
    if (typeof message.requestId === "number") {
      authorityWaiters.get(message.requestId)?.(message);
      authorityWaiters.delete(message.requestId);
    }
  });
  process.on("disconnect", () => {
    authorityDisconnected = true;
    authorityStatus = {
      ...authorityStatus,
      running: false,
      ready: false,
      pid: null,
      error: "MaxCore authority IPC disconnected",
    };
    for (const resolve of authorityWaiters.values()) {
      resolve({ ready: false, status: authorityStatus });
    }
    authorityWaiters.clear();
  });
}

async function requestAuthorityReady(): Promise<boolean> {
  installAuthorityListener();
  if (
    authorityDisconnected ||
    typeof process.send !== "function" ||
    process.connected === false
  ) {
    return false;
  }
  const requestId = ++authorityRequestId;
  return await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      authorityWaiters.delete(requestId);
      authorityStatus = {
        ...authorityStatus,
        ready: false,
        error: "MaxCore authority readiness request timed out",
      };
      resolve(false);
    }, 2_500);
    timer.unref();
    authorityWaiters.set(requestId, (message) => {
      clearTimeout(timer);
      resolve(message.ready === true && message.status?.ready === true);
    });
    try {
      process.send?.({ type: "MAXCORE_STATUS_REQUEST", requestId });
    } catch {
      clearTimeout(timer);
      authorityWaiters.delete(requestId);
      resolve(false);
    }
  });
}

// Pre-spawn provisioning state — getting the nested workspace installed
// before there is even a child to crash-restart. Tracked separately from
// restarts/consecutiveCrashes above, which describe the SPAWNED child's own
// stability; conflating the two would misrepresent both in status/metrics.
let startInFlight = false;
let provisionRetryTimer: NodeJS.Timeout | null = null;
let provisionAttempts = 0;
let workspaceWaitStartedAt = 0;
let lastWorkspaceWaitLogAt = 0;

/** Append `options=-csearch_path=maxcore` to a Postgres URL so the imported
 *  Python service's DDL stays in its own schema, never colliding with Max
 *  Booster's tables in `public`. */
export function withMaxcoreSchema(dbUrl: string): string {
  if (!dbUrl) return dbUrl;
  // Neon's pooler rejects the `options` startup parameter, so use the
  // unpooled host — the Python service maintains its own connection pool.
  const direct = dbUrl.replace("-pooler.", ".");
  const sep = direct.includes("?") ? "&" : "?";
  return `${direct}${sep}options=${encodeURIComponent("-csearch_path=maxcore")}`;
}

/** Postgres only *selects* schemas via search_path — it never creates them.
 *  On a fresh database the Python child's first CREATE TABLE would fail, so
 *  bootstrap the schema explicitly before each spawn (idempotent). */
export async function ensureMaxcoreSchema(dbUrl: string): Promise<boolean> {
  if (!dbUrl) return false;
  try {
    const { default: pg } = await import("pg");
    const client = new pg.Client({
      connectionString: dbUrl.replace("-pooler.", "."),
      connectionTimeoutMillis: 8_000,
    });
    await client.connect();
    try {
      await client.query("CREATE SCHEMA IF NOT EXISTS maxcore");
    } finally {
      await client.end();
    }
    return true;
  } catch (err) {
    logger.error(
      `[MaxCoreLocal] Failed to ensure maxcore schema: ${(err as Error).message}`,
    );
    return false;
  }
}

function backoffMs(): number {
  return Math.min(
    INITIAL_BACKOFF_MS * Math.pow(2, Math.max(0, consecutiveCrashes - 1)),
    MAX_BACKOFF_MS,
  );
}

function provisionBackoffMs(): number {
  return Math.min(
    INITIAL_BACKOFF_MS * Math.pow(2, Math.max(0, provisionAttempts - 1)),
    MAX_BACKOFF_MS,
  );
}

function scheduleProvisionRetry(delayMs: number): void {
  if (shuttingDown || provisionRetryTimer) return;
  provisionRetryTimer = setTimeout(() => {
    provisionRetryTimer = null;
    void startMaxcoreLocal();
  }, delayMs);
  provisionRetryTimer.unref();
}

/** True only while external/maxcore is both absent AND a packed capsule for
 *  it sits at the project root — the signature of a deploy-style checkout
 *  where start.sh's background `dist/pdim-restore.mjs` restore (kicked off
 *  before this process even starts — see start.sh's "PDIM restore" step and
 *  the capsule packing in script/build.ts) is still landing it, as opposed
 *  to a git checkout that simply never had the nested workspace installed.
 *  Distinguishing the two matters: scripts/bootstrap-maxcore.sh immediately
 *  fails ("not present — nothing to do") when the directory doesn't exist
 *  yet, which is the expected, self-resolving state while a restore is in
 *  flight — not a real bootstrap failure. */
function backgroundRestorePending(): boolean {
  if (fs.existsSync(MAXCORE_ROOT)) return false;
  const capsule = path.resolve(process.cwd(), "external_maxcore.pdim");
  return fs.existsSync(capsule);
}

// In production, start.sh already kicked off dist/pdim-restore.mjs in the
// background before this process even started, so backgroundRestorePending()
// waiting it out (above) is genuinely self-resolving there. But
// scripts/start-dev.sh (dev mode) never runs that restore step at all — it
// only execs `tsx server/index.ts` directly. If a capsule is present here
// (e.g. because a deploy build previously ran in this same workspace: the
// build packs external/maxcore into external_maxcore.pdim and deletes the
// source directory, same as node_modules/python_runtime/external/pdim),
// nothing will EVER extract it in dev, so the "waiting, self-resolving" log
// line would be silently, permanently false for the rest of the process
// lifetime — the exact dishonest-degrade shape this pass targets everywhere
// else. Self-heal once by running the identical restore mechanism start.sh
// uses, instead of polling forever for a restorer that was never started.
let devSelfRestoreAttempted = false;
async function attemptDevSelfRestore(): Promise<void> {
  if (devSelfRestoreAttempted || !isDevEnv()) return;
  devSelfRestoreAttempted = true;
  const restoreScript = path.resolve(process.cwd(), "dist", "pdim-restore.mjs");
  if (!fs.existsSync(restoreScript)) {
    logger.error(
      "[MaxCoreLocal] external/maxcore is missing, a restore capsule (external_maxcore.pdim) is present, but dist/pdim-restore.mjs does not exist so it cannot be auto-restored in dev — run `npm run build` once to produce it, or `bash scripts/bootstrap-maxcore.sh` after restoring the directory manually. MaxCore will stay unreachable until then.",
    );
    return;
  }
  logger.warn(
    "[MaxCoreLocal] external/maxcore is missing with a restore capsule present and no production boot restorer running (dev mode) — self-restoring now via dist/pdim-restore.mjs...",
  );
  await new Promise<void>((resolve) => {
    const proc = spawn(process.execPath, [restoreScript, "background"], {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pipe = (d: Buffer) => {
      const t = d.toString().trimEnd();
      if (t) logger.info(`[MaxCoreLocal] [self-restore] ${t.slice(0, 1_000)}`);
    };
    proc.stdout?.on("data", pipe);
    proc.stderr?.on("data", pipe);
    proc.on("exit", (code) => {
      if (code === 0) {
        logger.info("[MaxCoreLocal] Self-restore finished successfully.");
      } else {
        logger.error(
          `[MaxCoreLocal] Self-restore exited with code ${code ?? "?"} — external/maxcore may still be missing or incomplete.`,
        );
      }
      resolve();
    });
    proc.on("error", (err) => {
      logger.error({ err }, "[MaxCoreLocal] Self-restore failed to spawn:");
      resolve();
    });
  });
}

const FROZEN_CHECK_EVERY_MS = 30_000;
/** Longer than any start-up; the front layer answers /healthz without the model. */
const FROZEN_AFTER_MS = 10 * 60_000;

/** A child can be alive and answer nothing. No exit event ever reports that. */
function watchFrozenChild(watched: ChildProcess): void {
  let lastAnswerAt = Date.now();
  let asking = false;
  const timer = setInterval(() => {
    if (child !== watched || shuttingDown) { clearInterval(timer); return; }
    if (asking) return;
    asking = true;
    void fetch(`http://127.0.0.1:${config.maxcoreLocal.port}/healthz`, { signal: AbortSignal.timeout(20_000) })
      .then((answer) => { void answer.body?.cancel(); lastAnswerAt = Date.now(); }, () => {
        if (Date.now() - lastAnswerAt < FROZEN_AFTER_MS || child !== watched || !watched.pid) return;
        logger.error("[MaxCoreLocal] MaxCore is running but has answered nothing for 10 minutes — restarting it");
        lastAnswerAt = Date.now();
        try { process.kill(-watched.pid, "SIGKILL"); } catch { /* its exit event is on the way */ }
      })
      .finally(() => { asking = false; });
  }, FROZEN_CHECK_EVERY_MS);
  timer.unref();
}

async function spawnChild(): Promise<void> {
  if (shuttingDown || child) return;

  // Imported Node pg and Python psycopg2 retain their native session and
  // transaction semantics while Neon traffic uses verified TLS WebSockets.
  // This also works on hosts where outbound PostgreSQL TCP is unavailable.
  if (config.dbUrl && new URL(config.dbUrl).hostname.endsWith(".neon.tech") && !databaseBridge) {
    databaseBridge = await startNeonPostgresBridge(config.dbUrl);
    if (shuttingDown) {
      databaseBridge.close();
      databaseBridge = null;
      return;
    }
  }
  const childDbUrl = databaseBridge?.databaseUrl ?? config.dbUrl;

  // Non-fatal on failure: the child will crash, and the backoff loop retries
  // the bootstrap on the next spawn (e.g. DB briefly unreachable at boot).
  await ensureMaxcoreSchema(childDbUrl);
  if (shuttingDown || child) return;

  // Legacy checkpoint mode consumes a pinned numerical-inference checkpoint.
  // Restore it from App Storage and verify against model.release.json before
  // any serving process starts. Live-awareness mode does not download weights.
  const checkpointPath = await resolveMaxcoreCheckpointForStartup({
    weightsDir: path.join(
      MAXCORE_ROOT,
      "artifacts",
      "ai-training-server",
      "ai_model",
      "weights",
    ),
  });
  if (shuttingDown || child) return;
  if (checkpointPath) {
    logger.info(
      "[MaxCoreLocal] Pinned checkpoint restored and verified from App Storage.",
    );
  }

  const { port, modelApiPort } = config.maxcoreLocal;
  lastStartAt = Date.now();

  logger.info(
    `[MaxCoreLocal] Starting MaxCore api-server (port ${port}, model port ${modelApiPort})…`,
  );

  // Derived from the same shared compute-sizing source as server/cluster.ts
  // (server/computeSizing.ts) so this process's own Node cluster and
  // MaxCore's Python HyperGPU engine reason about host capacity the same
  // way the main app does. Node uses only its assigned worker pool; Python
  // and native child pools stay within their separately reserved concurrency.
  const nodeSizing = computeWorkerSizing({
    reserveCore: false,
    envOverrideVar: "MAXCORE_LOCAL_CLUSTER_WORKERS",
  });
  // HyperGPU's modeled lanes/tensor_cores use the Python allocation, not the
  // Node worker pool or a second full-host allocation, instead of the 6
  // previously-hardcoded `lanes=512, tensor_cores=8` call sites in
  // server.py. Forwarded to the Python child automatically: this Node
  // process's env is inherited by the api-server child, which in turn
  // spreads `...process.env` into the Python child it spawns.
  const hyperGpuSizing = computeHyperGpuSizing(nodeSizing.pythonThreads);
  const resourceEnv = maxcoreResourceEnv(nodeSizing, process.env.NODE_OPTIONS);

  const production = process.env.NODE_ENV === "production";
  const productionEntry = path.join(API_SERVER_DIR, "dist", "index.mjs");
  const packagedPython = path.resolve(process.cwd(), "python_runtime", "bin", "python3");
  // MaxCore's Python renderer shells out to `ffmpeg` by name. The host image
  // does not guarantee one, and a deployment started without the bundled
  // binary directory on PATH failed every audio render with ENOENT. Append the
  // resolved ffmpeg-static directory to the child PATH so the subsystem owns
  // its media dependency instead of inheriting an operator's shell setup.
  const mediaBinPaths: string[] = [];
  const requireFromSupervisor = createRequire(import.meta.url);
  try {
    const resolved = requireFromSupervisor("ffmpeg-static");
    const ffmpegPath = typeof resolved === "string" ? resolved : resolved?.default;
    if (ffmpegPath && fs.existsSync(ffmpegPath)) {
      mediaBinPaths.push(path.dirname(ffmpegPath));
    }
  } catch {
    /* ffmpeg may still come from PATH */
  }
  try {
    const resolved = requireFromSupervisor("ffprobe-static");
    const ffprobePath =
      typeof resolved === "string" ? resolved : resolved?.path;
    if (ffprobePath && fs.existsSync(ffprobePath)) {
      mediaBinPaths.push(path.dirname(ffprobePath));
    }
  } catch {
    /* ffprobe may still come from PATH */
  }
  if (production && !fs.existsSync(productionEntry)) {
    throw new Error("MaxCore production bundle is missing; run npm run build before starting");
  }
  const tsxBin = production ? null : resolveTsxBin();
  if (!production && !tsxBin) {
    throw new Error("MaxCore workspace is installed without a runnable tsx binary");
  }
  child = spawn(
    production ? process.execPath : tsxBin!,
    [production ? productionEntry : "src/index.ts"],
    {
      cwd: API_SERVER_DIR,
      env: {
        ...withMaxcoreCheckpointPath(process.env, checkpointPath),
        ...resourceEnv,
        NODE_ENV: production ? "production" : "development",
        MAXBOOSTER_EMBEDDED: "1",
        MAXCORE_MODEL_STATE_DIR: process.env.MAXCORE_MODEL_STATE_DIR || path.join(
          process.env.MAXCORE_PRIVATE_STATE_DIR || path.join(os.homedir(), ".local", "state", "maxcore"), "models"),
        // The child runs in artifacts/api-server; its cwd is not the directory
        // containing the parent application's packaged interpreter, so its own
        // lookup would fall through to an unvalidated `python3` on PATH (which
        // lacks MaxCore's dependencies, e.g. psycopg2). Production always pins
        // the packaged runtime; development pins it whenever it is present.
        // The creative model runs on the same Node.js as this server.
        MAXCORE_NODE_BIN: process.env.MAXCORE_NODE_BIN || process.execPath,
        ...(production || fs.existsSync(packagedPython) ? {
          MAXBOOSTER_PYTHON: process.env.MAXBOOSTER_PYTHON || packagedPython,
        } : {}),
        // Resolved at spawn time: a runtime restored after boot still gets its
        // CA bundle (no-op when SSL_CERT_FILE is already set).
        ...pythonTrustStoreEnv(),
        ...(mediaBinPaths.length > 0
          ? {
              PATH: `${mediaBinPaths.join(path.delimiter)}${path.delimiter}${
                process.env.PATH ?? ""
              }`,
            }
          : {}),
        PORT: String(port),
        // MODEL_API_PORT set ⇒ this instance is the Python owner (see the
        // imported python-server.ts PYTHON_SPAWN_DISABLED logic).
        MODEL_API_PORT: String(modelApiPort),
        // Enable MaxCore's 1st-party search engine by default (supersedes external Tavily).
        MAXCORE_SEARCH_FIRST_PARTY: process.env.MAXCORE_SEARCH_FIRST_PARTY ?? "1",
        NODE_CLUSTER_WORKERS: String(nodeSizing.workerCount),
        HYPER_GPU_LANES: String(hyperGpuSizing.lanes),
        HYPER_GPU_TENSOR_CORES: String(hyperGpuSizing.tensorCores),
        SESSION_SECRET: process.env.SESSION_SECRET ?? "",
        // Keep the restricted channel out of legacy service-key bypasses.
        // Python grants it loopback generation/read/write only, never admin/train.
        PDIM_LOCAL_CHANNEL_TOKEN: process.env.PDIM_LOCAL_CHANNEL_TOKEN,
        MAXBOOSTER_ARTIFACT_COMMIT_URL: `${loopbackUrl(runtimePorts.app)}/api/internal/generated-artifacts/commit`,
        ADMIN_KEY: config.maxcoreAdminKey,
        AI_SERVER_KEY: process.env.AI_SERVER_KEY ?? "",
        // The Python service persists API keys / training state in Postgres.
        // It shares the app database but is confined to its own `maxcore`
        // schema via search_path — its DDL (e.g. api_keys with varchar ids)
        // collides with Max Booster's own tables in `public` otherwise.
        DATABASE_URL: withMaxcoreSchema(childDbUrl),
      },
      stdio: ["ignore", "pipe", "pipe"],
      // Own process group so cluster workers / the Python child can be swept
      // as a tree if the primary dies uncleanly (SIGKILL leaves orphans).
      detached: true,
    },
  );
  startupError = null;

  const prefixPipe = (data: Buffer) => {
    const text = data.toString().trimEnd();
    if (text) logger.info(`[MaxCoreLocal] ${text.slice(0, 2_000)}`);
  };
  child.stdout?.on("data", prefixPipe);
  child.stderr?.on("data", prefixPipe);

  const childPid = child.pid;
  let childFinalized = false;
  const finalizeChild = (code: number | null, signal: NodeJS.Signals | null) => {
    if (childFinalized) return;
    childFinalized = true;
    child = null;
    // The subsystem is gone — drop the cached readiness right away rather
    // than serving a stale `ready:true` for up to READY_TTL_MS.
    lastReady = false;
    lastReadyCheck = 0;
    // Sweep the process group — a SIGKILL'd cluster primary strands its
    // worker (which still holds the port) and the Python model server.
    if (childPid) {
      try {
        process.kill(-childPid, "SIGKILL");
      } catch { /* group already gone */ }
    }
    lastExit = { code, signal, at: new Date().toISOString() };
    if (shuttingDown) {
      logger.info("[MaxCoreLocal] Child exited during shutdown (intentional).");
      return;
    }
    const uptime = Date.now() - lastStartAt;
    if (uptime >= HEALTHY_RUN_MS) consecutiveCrashes = 0;
    consecutiveCrashes++;
    restarts++;
    const delay = backoffMs();
    logger.warn(
      `[MaxCoreLocal] Child exited (code=${code ?? "?"}, signal=${signal ?? "none"}) after ${Math.round(uptime / 1000)}s — restart #${restarts} in ${delay}ms`,
    );
    restartTimer = setTimeout(() => {
      restartTimer = null;
      void spawnChild();
    }, delay);
    restartTimer.unref();
  };

  child.on("error", (err) => {
    const code = (err as NodeJS.ErrnoException).code;
    const safeCode = code && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "SPAWN_ERROR";
    startupError = `MaxCore child failed to spawn (${safeCode})`;
    logger.error(`[MaxCoreLocal] ${startupError}`);
  });
  watchFrozenChild(child);
  // `exit` handles normal termination promptly. `close` also handles spawn
  // failures, which emit `error` and may never emit `exit`; the guard prevents
  // both events from scheduling duplicate restarts.
  child.once("exit", finalizeChild);
  child.once("close", finalizeChild);
}

/** Install the nested MaxCore workspace on a clean checkout so the normal
 *  application workflow is self-contained (no manual nested setup). */
async function bootstrapMaxcoreWorkspace(): Promise<boolean> {
  const script = path.resolve(process.cwd(), "scripts", "bootstrap-maxcore.sh");
  if (!fs.existsSync(script)) return false;
  logger.info("[MaxCoreLocal] Nested workspace not installed — bootstrapping…");
  return await new Promise<boolean>((resolve) => {
    const proc = spawn("bash", [script], {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pipe = (d: Buffer) => {
      const t = d.toString().trimEnd();
      if (t) logger.info(`[MaxCoreLocal] [bootstrap] ${t.slice(0, 1_000)}`);
    };
    proc.stdout?.on("data", pipe);
    proc.stderr?.on("data", pipe);
    const timer = setTimeout(() => proc.kill("SIGKILL"), 10 * 60_000);
    proc.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
    proc.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

/** Start the local MaxCore subsystem. No-op when local mode is disabled.
 *
 *  Retryable and re-entrancy-safe. On a deploy-style boot, external/maxcore
 *  is deliberately stripped from the image (see script/build.ts) and lands
 *  moments later via a detached background capsule restore kicked off by
 *  start.sh — racing this call, which fires at module load. Previously,
 *  finding the workspace missing at that instant was treated as a permanent
 *  "clean checkout" bootstrap failure: bootstrapMaxcoreWorkspace() would run
 *  scripts/bootstrap-maxcore.sh, which fails immediately when the directory
 *  doesn't exist yet, latch a fatal startupError, and — because nothing ever
 *  called this function again — leave the app reporting the MaxCore probe
 *  degraded forever, even after the background restore finished seconds
 *  later. This function now distinguishes that transient case (wait, don't
 *  bootstrap) from a genuine bootstrap failure (retry with backoff), and
 *  never gives up permanently in either case. */
export async function startMaxcoreLocal(): Promise<void> {
  if (!config.maxcoreLocal.enabled) {
    logger.info("[MaxCoreLocal] Local mode disabled (MAXCORE_LOCAL=0) — MaxCore features are unavailable.");
    return;
  }
  if (config.maxcoreLocal.analyticsFixtureOnly) {
    logger.info("[MaxCoreLocal] Isolated analytics fixture owns the loopback API port; full MaxCore supervision is disabled.");
    return;
  }
  if (isClusterWorker) {
    installAuthorityListener();
    // Trigger an initial authority snapshot without allowing a worker to own
    // or probe an arbitrary process already listening on the loopback port.
    void requestAuthorityReady();
    return;
  }
  // Re-entrancy guard: a scheduled retry can fire while an earlier call is
  // still mid-bootstrap (that subprocess alone can take up to 10 minutes).
  // Without this, two overlapping calls could both pass the workspace
  // binary check and both invoke spawnChild(), racing two children for one port.
  if (shuttingDown || child || startInFlight) return;
  startInFlight = true;
  try {
    // Production consumes the build artifact, not the development tsx install.
    // Never attempt network installation while the deployed app is starting.
    if (process.env.NODE_ENV === "production") {
      const entry = path.join(API_SERVER_DIR, "dist", "index.mjs");
      if (!fs.existsSync(entry)) {
        startupError = "MaxCore production bundle is missing; run npm run build before starting";
        logger.error(`[MaxCoreLocal] ${startupError}`);
        provisionAttempts++;
        scheduleProvisionRetry(provisionBackoffMs());
        return;
      }
      workspaceWaitStartedAt = 0;
      provisionAttempts = 0;
      startupError = null;
      await spawnChild();
      return;
    }
    if (resolveTsxBin()) {
      workspaceWaitStartedAt = 0;
      provisionAttempts = 0;
      startupError = null;
      await spawnChild();
      return;
    }

    if (backgroundRestorePending()) {
      // In production this is expected and self-resolving: start.sh's own
      // background restore is already landing it independently. In dev
      // mode nothing else will ever restore it, so trigger the same restore
      // ourselves (once) instead of only polling — see attemptDevSelfRestore.
      void attemptDevSelfRestore();
      if (!workspaceWaitStartedAt) workspaceWaitStartedAt = Date.now();
      const waitedMs = Date.now() - workspaceWaitStartedAt;
      startupError = `external/maxcore background capsule restore still in progress (waited ${Math.round(waitedMs / 1000)}s)`;
      const now = Date.now();
      if (now - lastWorkspaceWaitLogAt >= WORKSPACE_RESTORE_LOG_INTERVAL_MS) {
        lastWorkspaceWaitLogAt = now;
        if (waitedMs >= WORKSPACE_RESTORE_STALL_MS) {
          logger.warn(
            `[MaxCoreLocal] Still waiting for external/maxcore background capsule restore after ${Math.round(waitedMs / 1000)}s — check /tmp/pdim-background-restore.log for a stuck or failed extraction (production), or the [self-restore] log lines above (dev).`,
          );
        } else {
          logger.info(
            `[MaxCoreLocal] Waiting for external/maxcore background capsule restore to land (${Math.round(waitedMs / 1000)}s)…`,
          );
        }
      }
      scheduleProvisionRetry(WORKSPACE_RESTORE_POLL_MS);
      return;
    }

    // Not a pending background restore: either a genuine clean checkout
    // (source present via git, nested deps never installed) or nothing will
    // ever populate the directory. Either way the one-shot bootstrap script
    // is idempotent and safe to retry with backoff — never latch a
    // permanent failure with no path back to a spawn attempt.
    workspaceWaitStartedAt = 0;
    const ok = await bootstrapMaxcoreWorkspace();
    if (shuttingDown) return;
    if (!ok || !resolveTsxBin()) {
      provisionAttempts++;
      const delay = provisionBackoffMs();
      startupError =
        "external/maxcore workspace bootstrap failed (see logs; manual fallback: bash scripts/bootstrap-maxcore.sh)";
      logger.error(`[MaxCoreLocal] ${startupError} — retrying in ${delay}ms`);
      scheduleProvisionRetry(delay);
      return;
    }

    provisionAttempts = 0;
    startupError = null;
    await spawnChild();
  } catch (err) {
    if (shuttingDown) return;
    const errorCode = err && typeof err === "object" && "code" in err
      && typeof (err as NodeJS.ErrnoException).code === "string"
      && /^[A-Z0-9_]{1,32}$/.test((err as NodeJS.ErrnoException).code!)
      ? (err as NodeJS.ErrnoException).code!
      : err instanceof Error ? err.name : "STARTUP_ERROR";
    provisionAttempts++;
    const delay = provisionBackoffMs();
    const safeDetail = err instanceof MaxcoreCheckpointStorageError
      ? `: ${err.message}`
      : "";
    startupError = `MaxCore startup attempt failed (${errorCode})${safeDetail}`;
    logger.error(`[MaxCoreLocal] ${startupError} — retrying in ${delay}ms`);
    scheduleProvisionRetry(delay);
  } finally {
    startInFlight = false;
  }
}

/** Ready = the Python-backed serving contract is healthy. The Node layer's
 *  /healthz answers even while Python is crash-looping, so require Python
 *  health plus either a loaded certified checkpoint or an explicit
 *  live-awareness generation release. A current trend snapshot is optional, and
 *  liveness alone is not generation readiness. */
export function isMaxcoreModelHealth(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const health = body as Record<string, unknown>;
  const python = health.python && typeof health.python === "object"
    ? health.python as Record<string, unknown> : health;
  const node = health.node && typeof health.node === "object"
    ? health.node as Record<string, unknown> : null;
  const status = python.status ?? health.status;
  const modelLoaded = python.model_loaded === true || health.model_loaded === true;
  const generationReady = python.generation_ready === true || health.generation_ready === true;
  const generationMode = python.generation_mode ?? health.generation_mode;
  const liveAwareness = (python.live_awareness ?? health.live_awareness) as
    | Record<string, unknown> | undefined;
  const capabilityReady = modelLoaded || (
    generationReady &&
    (generationMode === "live_awareness" || generationMode === "operational_awareness_model") &&
    liveAwareness?.live_awareness_serving === true
  );
  const aggregateReady = health.ready === true &&
    python.reachable === true &&
    node?.python_restarting === false &&
    node?.circuit_breaker === "closed";

  if (health.ready === true) {
    return aggregateReady && generationReady && capabilityReady;
  }
  return status === "healthy" && generationReady && capabilityReady;
}

export async function checkMaxcoreLocalReady(): Promise<boolean> {
  if (!config.maxcoreLocal.enabled) return false;
  if (isClusterWorker) return await requestAuthorityReady();
  // Readiness belongs to the child this supervisor owns. A stale/orphaned
  // process answering on the configured port must not make `running:false`
  // and `ready:true` simultaneously.
  if (!child) {
    lastReady = false;
    lastReadyCheck = 0;
    return false;
  }
  if (readyInFlight) return await readyInFlight;
  const now = Date.now();
  if (now - lastReadyCheck < READY_TTL_MS) return lastReady;
  lastReadyCheck = now;
  readyInFlight = (async () => {
    try {
      // Probe the API server's full serving contract rather than its
      // liveness-only Python health route. Reuse the normal generation
      // authorization; do not weaken proxy authentication to satisfy readiness.
      const { getMaxcoreGenerationHeaders } = await import("./maxcoreConnector.js");
      const headers = getMaxcoreGenerationHeaders();
      if (!headers.Authorization) {
        lastReady = false;
        return lastReady;
      }
      const r = await fetch(
        `http://127.0.0.1:${config.maxcoreLocal.port}/api/system/readiness`,
        {
          headers,
          signal: AbortSignal.timeout(3_000),
        },
      );
      if (!r.ok) {
        lastReady = false;
      } else {
        const body = await r.json();
        lastReady = isMaxcoreModelHealth(body);
      }
    } catch {
      lastReady = false;
    }
    return lastReady;
  })();
  try {
    return await readyInFlight;
  } finally {
    readyInFlight = null;
  }
}

export function getMaxcoreLocalStatus(): MaxcoreLocalStatus {
  if (isClusterWorker) return { ...authorityStatus };
  return {
    enabled: config.maxcoreLocal.enabled,
    running: child !== null,
    ready: lastReady,
    pid: child?.pid ?? null,
    restarts,
    lastExit,
    error: startupError,
  };
}

/** Stop the child cleanly. The imported api-server's own SIGTERM handler
 *  stops its Python child and cluster workers. */
export function stopMaxcoreLocal(): void {
  if (isClusterWorker) {
    authorityDisconnected = true;
    authorityStatus = {
      ...authorityStatus,
      running: false,
      ready: false,
      pid: null,
      error: "cluster worker stopped; shared MaxCore authority remains primary-owned",
    };
    return;
  }
  shuttingDown = true;
  databaseBridge?.close();
  databaseBridge = null;
  // Invalidate the readiness cache immediately — nothing is ready once we
  // begin stopping, and a later re-start must not inherit a stale `true`.
  lastReady = false;
  lastReadyCheck = 0;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (provisionRetryTimer) {
    clearTimeout(provisionRetryTimer);
    provisionRetryTimer = null;
  }
  if (child) {
    logger.info("[MaxCoreLocal] Stopping MaxCore api-server…");
    // Signal the owned detached group immediately. The app can exit before an
    // unref'ed escalation timer or child exit callback runs; signalling only
    // the Node parent strands Python's model/health listeners.
    const pid = child.pid;
    if (pid) {
      try {
        process.kill(-pid, "SIGTERM");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          logger.error({ err: error }, "[MaxCoreLocal] Failed to signal owned process group");
        }
      }
    }
    // Escalate if it ignores SIGTERM (the imported primary self-exits in 3s).
    const killTimer = setTimeout(() => {
      try {
        if (pid) process.kill(-pid, "SIGKILL");
      } catch { /* already gone */ }
    }, 8_000);
    killTimer.unref();
    child = null;
  }
}
