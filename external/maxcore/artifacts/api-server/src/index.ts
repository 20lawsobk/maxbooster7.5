import cluster from "cluster";
import os from "os";
import app from "./app";
import { ensurePythonServer, stopPythonServer } from "./python-server";
import { startKeepalive, stopKeepalive } from "./keepalive";
import { startWarmService } from "./services/keepalive.js";

// ─── Required secrets / env-var gate ─────────────────────────────────────────
// Fail fast on startup rather than serving broken requests or exposing an
// unauthenticated surface.  SESSION_SECRET must be a Replit Secret (never a
// plain env var in source control) so it is available in both development and
// the production VM without being committed to the repo.
const REQUIRED_ENV: string[] = ["SESSION_SECRET"];
const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
if (missing.length > 0) {
  console.error(
    `[Startup] Missing required secrets: ${missing.join(", ")}. ` +
      "Set them as Replit Secrets and restart.",
  );
  process.exit(1);
}

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

// NODE_CLUSTER_WORKERS is always set by the process that spawns this server
// (server/services/maxcoreLocalSupervisor.ts when run as MaxCore's local
// subsystem — see server/computeSizing.ts, the single shared compute-sizing
// source also used by the main app's own Node cluster). Read it directly
// rather than re-deriving a count from os.cpus() here, which would give this
// vendored entrypoint its own independent opinion about host capacity.
// Fall back to min(cpus, 4) only for the case of running this server
// directly (outside the supervisor) without that env var set.
const _envWorkers = parseInt(process.env["NODE_CLUSTER_WORKERS"] ?? "", 10);
const NUM_WORKERS =
  Number.isFinite(_envWorkers) && _envWorkers > 0
    ? _envWorkers
    : Math.min(os.cpus().length, 4);

if (cluster.isPrimary) {
  // Resource contract supplied by Max Booster's shared allocation supervisor.
  // Workers must not inherit the smaller coordinator heap, nor independently
  // calculate a second host-sized memory pool.
  const workerHeap = process.env["MAXCORE_NODE_WORKER_HEAP_MB"];
  if (workerHeap !== undefined) {
    const heapMB = Number(workerHeap);
    if (!Number.isInteger(heapMB) || heapMB < 1) {
      throw new Error("MAXCORE_NODE_WORKER_HEAP_MB must be a positive integer");
    }
    cluster.setupPrimary({
      execArgv: [
        ...process.execArgv.filter((arg) => !/^--max[-_]old[-_]space[-_]size=/.test(arg)),
        `--max-old-space-size=${heapMB}`,
      ],
    });
  }
  console.log(
    `[Cluster] Primary ${process.pid} — forking ${NUM_WORKERS} workers on port ${port}`,
  );

  // Only the primary process owns the Python lifecycle
  ensurePythonServer().catch((err) => {
    console.error("[Python] Failed to start AI server:", err);
  });

  // MaxCore runs as a local in-process subsystem — it cannot "idle out" like a
  // remote Repl, so the perpetual warm-sweep loop is opt-in only (it adds
  // constant load on the Python event loop for no benefit locally).
  if (process.env.MAXCORE_KEEPALIVE === "1") {
    startKeepalive();
  }

  // Warm-status observer: reports deep-warm completion or settles immediately
  // when live-awareness serving is ready and checkpoint warm-up is deferred.
  startWarmService();

  let shutdownRequested = false;
  cluster.on("exit", (worker, code, signal) => {
    if (shutdownRequested) return;
    console.log(
      `[Cluster] Worker ${worker.process.pid} died (code=${code ?? "?"}, signal=${signal ?? "none"}) — respawning…`,
    );
    // A short pause, so a worker that dies at once cannot spin the machine.
    setTimeout(() => { if (!shutdownRequested) cluster.fork(); }, 1_000);
  });

  for (let i = 0; i < NUM_WORKERS; i++) {
    cluster.fork();
  }

  const shutdown = () => {
    if (shutdownRequested) return;
    shutdownRequested = true;
    console.log("[Cluster] Primary shutting down…");
    stopKeepalive();
    stopPythonServer();
    for (const id in cluster.workers) {
      cluster.workers[id]?.kill("SIGTERM");
    }
    setTimeout(() => process.exit(0), 3_000);
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else {
  // Worker — just runs Express; Python lifecycle managed by primary
  // This imported subsystem is private; only the parent app exposes HTTP.
  const server = app.listen(port, "127.0.0.1", () => {
    console.log(`[Cluster] Worker ${process.pid} listening on port ${port}`);
  });

  // Self-contained environment — no external clients, no slowloris risk.
  // All timeouts disabled so long-running model generations are never aborted.
  server.requestTimeout = 0;
  server.timeout = 0;
  server.headersTimeout = 0;
  server.keepAliveTimeout = 0;

  const shutdown = () => {
    server.close(() => process.exit(0));
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
