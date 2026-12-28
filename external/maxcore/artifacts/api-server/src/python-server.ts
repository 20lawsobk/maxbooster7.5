import { spawn, ChildProcess } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import net from "net";
import { Agent, request as undiciRequest } from "undici";
import { setPythonRestarting } from "./server-state.js";
import { ownedSingleFlight } from "./owned-single-flight.js";

const PYTHON_PORT = parseInt(process.env.MODEL_API_PORT || "9878", 10);

// Dedicated liveness-probe port for the background healthz thread in Python.
// This server runs in its own daemon thread, completely independent of
// uvicorn's event loop.  GC pauses, model inference, and asyncio blocking
// inside the main server can never stall it — so we probe this port for
// hung-detection instead of the main API port, eliminating false-positives
// from GC-paused-but-healthy servers.
const HEALTHZ_PORT = PYTHON_PORT + 1; // 9879 by default

// Proxy-only mode: this instance must NEVER try to own (spawn or restart) the
// Python server.  Two conditions each independently set this flag:
//
//  1. DISABLE_PYTHON_SPAWN=1   — explicit override; can be set on any workflow.
//  2. MODEL_API_PORT not set   — only the intended owners set MODEL_API_PORT:
//     the "Start application" workflow (dev) and the production "serve"
//     script (deployment).  The artifact-managed dev workflow
//     (artifacts/api-server: API Server) runs `dev` without it, so it falls
//     into proxy-only mode automatically.  This prevents the startup race
//     where two api-server instances compete for the Python lock.  Without
//     MODEL_API_PORT in the serve script, PRODUCTION has no Python owner at
//     all and the whole API 503s — do not remove it from `serve`.
const PYTHON_SPAWN_DISABLED =
  process.env.DISABLE_PYTHON_SPAWN === "1" ||
  process.env.MODEL_API_PORT === undefined;

const PYTHON_SCRIPT = (() => {
  const metaUrl = import.meta?.url;
  if (metaUrl) {
    return path.resolve(
      path.dirname(fileURLToPath(metaUrl)),
      "../../../artifacts/ai-training-server/server.py",
    );
  }
  return path.resolve(process.cwd(), "artifacts/ai-training-server/server.py");
})();

/**
 * The API-server child runs with cwd=external/maxcore/artifacts/api-server,
 * while the packaged Python environment is rooted at the workspace. Derive
 * that root from the resolved AI-server script instead of inheriting the
 * child's nested working directory.
 */
export function resolvePythonProjectRoot(
  pythonScript = PYTHON_SCRIPT,
): string {
  return path.resolve(path.dirname(pythonScript), "../../../../");
}

const PYTHON_PROJECT_ROOT = resolvePythonProjectRoot();

/** Resolve the interpreter that production startup restored and validated.
 * Always resolve the packaged runtime from the workspace root; production must
 * never depend on uv or silently use a different PATH interpreter. */
export function resolvePythonExecutable(
  env: NodeJS.ProcessEnv = process.env,
  cwd = PYTHON_PROJECT_ROOT,
  exists: (candidate: string) => boolean = fs.existsSync,
): string {
  const explicit = env.MAXBOOSTER_PYTHON;
  if (explicit) {
    if (exists(explicit)) return explicit;
    throw new Error(
      `MAXBOOSTER_PYTHON points to a missing interpreter: ${explicit}`,
    );
  }

  const portable = path.resolve(cwd, "python_runtime", "bin", "python3");
  if (exists(portable)) return portable;

  const virtualEnv = env.VIRTUAL_ENV
    ? path.resolve(env.VIRTUAL_ENV, "bin", "python")
    : path.resolve(cwd, ".venv", "bin", "python");
  if (exists(virtualEnv)) return virtualEnv;

  if (env.NODE_ENV === "production") {
    throw new Error(
      `packaged Python interpreter is unavailable (expected ${portable})`,
    );
  }
  return "python3";
}

export function pythonSpawnSpec(
  env: NodeJS.ProcessEnv = process.env,
  cwd = PYTHON_PROJECT_ROOT,
  exists: (candidate: string) => boolean = fs.existsSync,
): { command: string; args: string[] } {
  return {
    command: resolvePythonExecutable(env, cwd, exists),
    args: [PYTHON_SCRIPT],
  };
}

export function attachOwnedPythonProcessLifecycle(
  processHandle: ChildProcess,
  onTermination: (
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnError?: Error,
  ) => void | Promise<void>,
): void {
  let handled = false;
  const handle = (
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnError?: Error,
  ) => {
    if (handled) return;
    handled = true;
    void onTermination(code, signal, spawnError);
  };
  processHandle.on("error", (err) => handle(null, null, err));
  processHandle.on("exit", (code, signal) => handle(code, signal));
}

// Backoff: starts at 2 s, doubles each crash, caps at 30 s
const INITIAL_RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;

// If the server ran at least this long without crashing, treat the next
// crash as a fresh start (reset backoff).
const MIN_HEALTHY_RUN_MS = 60_000;

// Poll interval for the health monitor (detects silent crashes)
const HEALTH_POLL_INTERVAL_MS = 8_000;

// Consecutive hung-probe threshold before we force-kill an unowned process.
// Each probe waits up to 25 s, so 3 probes ≈ 75 s of confirmed hang before
// we resort to pkill.  After the kill the next "down" poll spawns a fresh one.
const MAX_HUNG_PROBES_UNOWNED = 3;

// The healthz thread answers even when the request loop of the model server is
// stuck for good, or was never reached because start-up hangs. Generation can
// keep that loop busy for minutes, so only a very long silence counts.
export const REQUEST_LOOP_STUCK_MS = 15 * 60_000;
export const STARTUP_STUCK_MS = 10 * 60_000;

/** Tracks how long something has been silent; true once that is too long. */
export function silenceTracker(limitMs: number, now: () => number = Date.now) {
  let since: number | null = null;
  return (answered: boolean): boolean => {
    if (answered) { since = null; return false; }
    since ??= now();
    if (now() - since < limitMs) return false;
    since = null;
    return true;
  };
}
const requestLoopStuck = silenceTracker(REQUEST_LOOP_STUCK_MS);

// ─── Internal HTTP pool (warm-pass calls only) ────────────────────────────────
// Dedicated undici agent so post-startup warm-up requests never share
// the keepalive pool and can't stall real proxy traffic.
const _warmPool = new Agent({
  keepAliveTimeout: 30_000,
  keepAliveMaxTimeout: 60_000,
  connections: 2,
  pipelining: 1,
});

const ADMIN_KEY = process.env.ADMIN_KEY ?? "";

let pythonProcess: ChildProcess | null = null;
let consecutiveCrashes = 0;
let lastStartTime = 0;
let restartScheduled = false;
let healthTimer: ReturnType<typeof setInterval> | null = null;
let shuttingDown = false;
let consecutiveHungProbes = 0;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function backoffMs(): number {
  const delay = INITIAL_RETRY_MS * Math.pow(2, consecutiveCrashes - 1);
  return Math.min(Math.round(delay), MAX_RETRY_MS);
}

function isPortOpen(port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    sock.setTimeout(timeoutMs);
    sock.on("connect", () => { sock.destroy(); resolve(true); });
    sock.on("error",   () => { sock.destroy(); resolve(false); });
    sock.on("timeout", () => { sock.destroy(); resolve(false); });
    sock.connect(port, "127.0.0.1");
  });
}

function waitForPort(port: number, timeoutMs = 45_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      const sock = new net.Socket();
      sock.setTimeout(1000);
      sock.on("connect", () => { sock.destroy(); resolve(); });
      sock.on("error",   () => { sock.destroy(); if (Date.now() < deadline) setTimeout(poll, 500); else reject(new Error(`Timeout waiting for port ${port}`)); });
      sock.on("timeout", () => { sock.destroy(); if (Date.now() < deadline) setTimeout(poll, 500); else reject(new Error(`Timeout waiting for port ${port}`)); });
      sock.connect(port, "127.0.0.1");
    };
    poll();
  });
}

async function pollUntilOpen(port: number, maxMs = 6_000): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (await isPortOpen(port)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

// ─── HTTP hang probe ─────────────────────────────────────────────────────────
// Distinguishes three states:
//   'down'    — Main API port (9878) not open: Python crashed or not started.
//   'hung'    — Main API port open but the dedicated healthz port (9879) does
//               not respond within 10 s.  The healthz server runs in its own
//               daemon thread inside Python, completely independent of uvicorn's
//               event loop.  It can never be blocked by GC, model inference, or
//               any asyncio operation — so a timeout here means the OS process
//               itself is truly frozen (deadlock, OOM-kill stall, etc.), not
//               just uvicorn's event loop paused during GC.
//   'healthy' — Healthz port responded within the timeout.
//
// Why two ports?
//   GC runs in production block the uvicorn event loop for 10–25 s, which
//   makes /health on the main port time out and look like a hang even when the
//   process is perfectly fine.  Probing the healthz thread instead eliminates
//   that entire class of false-positive kills.

async function probeHttpHealth(): Promise<"healthy" | "hung" | "down"> {
  // Step 1: is the main API port alive? (process down check)
  const portOpen = await isPortOpen(PYTHON_PORT, 2_000);
  if (!portOpen) return "down";

  // Step 2: is the healthz thread (independent of uvicorn event loop) alive?
  // 10 s timeout — the healthz handler does nothing but write a static JSON
  // byte string, so any response at all means the process is alive.
  const healthzOpen = await isPortOpen(HEALTHZ_PORT, 1_000);
  if (!healthzOpen) {
    // Healthz port not yet bound: Python just started and hasn't called
    // _start_healthz_server() yet, or this is an older deployment without the
    // healthz thread.  Fall back to probing the main port so we don't
    // misclassify a fresh startup as a hang.
    const controller = new AbortController();
    const hangTimer = setTimeout(() => controller.abort(), 25_000);
    try {
      const { statusCode, body } = await undiciRequest(
        `http://localhost:${PYTHON_PORT}/health`,
        { method: "GET", dispatcher: _warmPool, signal: controller.signal,
          headersTimeout: 0, bodyTimeout: 0 },
      );
      await body.dump();
      clearTimeout(hangTimer);
      return statusCode < 500 ? "healthy" : "hung";
    } catch {
      clearTimeout(hangTimer);
      return "hung";
    }
  }

  // Healthz port is bound — probe it with a tight timeout.
  const controller = new AbortController();
  const hangTimer = setTimeout(() => controller.abort(), 10_000);
  try {
    const { statusCode, body } = await undiciRequest(
      `http://localhost:${HEALTHZ_PORT}/healthz`,
      { method: "GET", dispatcher: _warmPool, signal: controller.signal,
        headersTimeout: 0, bodyTimeout: 0 },
    );
    await body.dump();
    clearTimeout(hangTimer);
    return statusCode < 500 ? "healthy" : "hung";
  } catch {
    clearTimeout(hangTimer);
    // Healthz thread stopped responding — process is genuinely frozen.
    return "hung";
  }
}

/** Any answer from the request loop itself, whatever it says. */
async function requestLoopAnswers(): Promise<boolean> {
  try {
    const { body } = await undiciRequest(`http://localhost:${PYTHON_PORT}/health`, {
      method: "GET", dispatcher: _warmPool, signal: AbortSignal.timeout(20_000),
    });
    await body.dump();
    return true;
  } catch {
    return false;
  }
}

// ─── Post-startup readiness and optional checkpoint warm-up ──────────────────
// A certified checkpoint gets the Digital GPU warm pass. Before one exists,
// the explicit live-awareness serving release is a valid generation mode and
// must not remain parked behind a model_loaded-only wait.

async function waitForServingReady(
  maxMs = 180_000,
): Promise<"trained_checkpoint" | "live_awareness" | null> {
  const owner = pythonProcess;
  const deadline = Date.now() + maxMs;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (ADMIN_KEY) headers["X-Admin-Key"] = ADMIN_KEY;

  while (Date.now() < deadline) {
    if (shuttingDown || owner !== pythonProcess) return null;
    try {
      const { classifyPythonServingReadiness } = await import("./routes/health.js");
      const { statusCode, body } = await undiciRequest(
        `http://localhost:${PYTHON_PORT}/api/ready`,
        { method: "GET", dispatcher: _warmPool, headers,
          signal: AbortSignal.timeout(Math.max(1, Math.min(10_000, deadline - Date.now()))),
          headersTimeout: 0, bodyTimeout: 0 },
      );
      const raw = await body.text();
      if (statusCode === 200 && owner === pythonProcess && !shuttingDown) {
        const mode = classifyPythonServingReadiness(JSON.parse(raw) as unknown);
        if (mode) return mode;
      }
    } catch {
      // server still starting — keep polling
    }
    await new Promise((r) => setTimeout(r, 3_000));
  }
  return null;
}

const fireWarmPass = ownedSingleFlight(() => pythonProcess, async (owner): Promise<void> => {
  const releaseCurrent = () => {
    if (owner === pythonProcess && !shuttingDown) setPythonRestarting(false);
  };
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (ADMIN_KEY) headers["X-Admin-Key"] = ADMIN_KEY;

  try {
    console.log("[Python] Firing production warm-up pass (POST /api/warm)…");
    const { statusCode, body } = await undiciRequest(
      `http://localhost:${PYTHON_PORT}/api/warm`,
      {
        method: "POST",
        dispatcher: _warmPool,
        headers,
        body: "{}",
        signal: AbortSignal.timeout(180_000),
        headersTimeout: 0,
        bodyTimeout: 0,
      },
    );
    const raw = await body.text();
    if (statusCode === 200) {
      let summary = "";
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const subs = parsed["subsystems"] as Record<string, { ok: boolean; ms: number }> | undefined;
        if (subs) {
          summary = Object.entries(subs)
            .map(([k, v]) => `${k}:${v.ok ? "✓" : "✗"}(${v.ms}ms)`)
            .join(" ");
        }
      } catch { /* ignore parse errors */ }
      console.log(`[Python] Warm-up pass complete — ${summary || "ok"}`);
      // Signal the proxy that Python is fully ready — held requests will drain
      releaseCurrent();
    } else {
      console.warn(`[Python] Warm-up pass returned ${statusCode}: ${raw.slice(0, 300)}`);
      // Still mark ready so requests aren't held indefinitely; keepalive re-warms
      releaseCurrent();
    }
  } catch (err) {
    // Never fatal — keepalive will re-warm on next deep-warm cycle
    console.warn(`[Python] Warm-up pass failed (non-fatal): ${err}`);
    releaseCurrent();
  }
});

const scheduleWarmup = ownedSingleFlight(() => pythonProcess, async (owner) => {
  const mode = await waitForServingReady(180_000);
  if (owner !== pythonProcess || shuttingDown) return;
  if (mode === "trained_checkpoint") {
    await fireWarmPass();
  } else if (mode === "live_awareness") {
    console.log("[Python] Live-awareness serving is ready; checkpoint warm-up deferred until a trained model is loaded");
    if (owner === pythonProcess && !shuttingDown) setPythonRestarting(false);
  }
  else {
    console.warn("[Python] No generation-ready serving mode within 3 min — readiness remains unavailable");
    // Release the hold, not readiness: actual model probes still decide health.
    setPythonRestarting(false);
  }
});

// ─── Core spawn logic ─────────────────────────────────────────────────────────

function spawnPython() {
  if (shuttingDown || pythonProcess) return;

  // Publish startup state before opening the child. Otherwise early probes
  // enter the connection-retry loop while no Python listener exists yet.
  setPythonRestarting(true);
  console.log(`[Python] Starting AI training server (port ${PYTHON_PORT})...`);
  lastStartTime = Date.now();

  let launch: ReturnType<typeof pythonSpawnSpec>;
  try {
    launch = pythonSpawnSpec();
    pythonProcess = spawn(launch.command, launch.args, {
      env: {
        ...process.env,
        MODEL_API_PORT: String(PYTHON_PORT),
        HEALTHZ_PORT:   String(HEALTHZ_PORT),
        PYTHONUNBUFFERED: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    consecutiveCrashes++;
    const delay = backoffMs();
    const detail = err instanceof Error ? err.message : String(err);
    console.error(
      `[Python] Required interpreter launch failed: ${detail}. Restart #${consecutiveCrashes} in ${delay}ms…`,
    );
    setPythonRestarting(true);
    restartScheduled = true;
    setTimeout(() => {
      restartScheduled = false;
      spawnPython();
    }, delay);
    return;
  }

  pythonProcess.stdout?.on("data", (d: Buffer) => process.stdout.write(`[Python] ${d}`));
  pythonProcess.stderr?.on("data", (d: Buffer) => process.stderr.write(`[Python] ${d}`));

  const ownedProcess = pythonProcess;
  const handleTermination = async (
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnError?: Error,
  ) => {
    if (pythonProcess === ownedProcess) pythonProcess = null;
    restartScheduled = false;

    if (shuttingDown) {
      console.log("[Python] Server shut down gracefully (intentional).");
      return;
    }

    if (spawnError) {
      console.error(
        `[Python] Interpreter process failed to spawn (${spawnError.message}); lifecycle remains owned and will retry.`,
      );
    }

    // If Python exited via SIGTERM or SIGINT it may be a system-wide signal
    // (e.g. Replit's process manager stopping the whole workflow) rather than
    // our own stopPythonServer() call.  Give our own SIGTERM handler 500 ms to
    // set shuttingDown=true; if it does, stand down — otherwise restart.
    if (signal === "SIGTERM" || signal === "SIGINT") {
      await new Promise((r) => setTimeout(r, 500));
      if (shuttingDown) {
        console.log("[Python] Server shut down gracefully (system-wide signal).");
        return;
      }
      console.log(`[Python] Received external ${signal} — will restart (not an intentional shutdown).`);
    }

    // If another process grabbed the port (e.g., standalone workflow restarted), don't fight it
    if (await isPortOpen(PYTHON_PORT)) {
      console.log(`[Python] Port ${PYTHON_PORT} is held by another process — standing by.`);
      return;
    }

    const uptime = Date.now() - lastStartTime;
    if (uptime >= MIN_HEALTHY_RUN_MS) {
      console.log(`[Python] Server was healthy for ${Math.round(uptime / 1000)}s — resetting backoff.`);
      consecutiveCrashes = 0;
    }

    consecutiveCrashes++;
    const delay = backoffMs();
    console.log(`[Python] Server exited (code ${code ?? "?"}, signal ${signal ?? "none"}). Restart #${consecutiveCrashes} in ${delay}ms…`);

    // Park incoming requests until the warm pass confirms Python is ready
    setPythonRestarting(true);

    restartScheduled = true;
    setTimeout(() => {
      restartScheduled = false;
      spawnPython();
      // After each crash-restart, re-run the warm-up pass once Python is back.
      // fireWarmPass() calls setPythonRestarting(false) on completion (success or
      // failure) so held requests are always eventually released.
      void scheduleWarmup().catch(err => console.error("[Python] Warm-up scheduling failed", err));
    }, delay);
  };
  // ENOENT and other launcher failures emit `error`, often without `exit`.
  // Handle both through one guarded lifecycle path so the MaxCore Node owner
  // never crashes from an unhandled ChildProcess error or double-schedules.
  attachOwnedPythonProcessLifecycle(ownedProcess, handleTermination);
}

// ─── Health monitor ────────────────────────────────────────────────────────────
// Polls every HEALTH_POLL_INTERVAL_MS.  Handles three states:
//
//   down    — Port closed and no tracked process: spawn a new one.
//             (If our pythonProcess is still tracked, the exit event will fire
//              and handle the restart — avoid double-spawn.)
//
//   hung    — Port open but HTTP /health doesn't respond within 25 s.
//             We own the process → SIGKILL so the exit event fires and triggers
//             the normal backoff-restart path.
//             We don't own it → count consecutive hung probes.  After
//             MAX_HUNG_PROBES_UNOWNED we force-kill via pkill so the next
//             "down" probe can spawn a fresh one.
//
//   healthy — Reset consecutiveHungProbes; nothing else to do.

function startHealthMonitor() {
  if (healthTimer) return;
  const check = ownedSingleFlight(() => pythonProcess, async (owner) => {
    if (shuttingDown || restartScheduled) return;

    const status = await probeHttpHealth();
    if (shuttingDown || restartScheduled || owner !== pythonProcess) return;

    if (status === "healthy") {
      consecutiveHungProbes = 0;
      if (requestLoopStuck(await requestLoopAnswers()) && pythonProcess && owner === pythonProcess) {
        console.warn("[Python] Health monitor: no request answered for 15 minutes — restarting the model server…");
        setPythonRestarting(true);
        pythonProcess.kill("SIGKILL");
      }
      return;
    }
    requestLoopStuck(true); // another problem is being handled; start counting afresh

    if (status === "down") {
      consecutiveHungProbes = 0;
      if (pythonProcess) {
        // Usually still starting, or its exit event is in flight: never double-spawn.
        if (Date.now() - lastStartTime > STARTUP_STUCK_MS) {
          console.warn("[Python] Health monitor: the model server never opened its port — restarting it…");
          setPythonRestarting(true);
          pythonProcess.kill("SIGKILL");
        }
        return;
      }
      console.log("[Python] Health monitor: server is down — restarting...");
      setPythonRestarting(true);
      spawnPython();
      void scheduleWarmup().catch(err => console.error("[Python] Warm-up scheduling failed", err));
      return;
    }

    if (status === "hung") {
      consecutiveHungProbes++;
      if (pythonProcess) {
        // We own the process — SIGKILL so the exit event fires the normal
        // backoff-restart path.  Hold requests while it restarts.
        console.warn("[Python] Health monitor: server is HUNG — force-killing owned process…");
        setPythonRestarting(true);
        pythonProcess.kill("SIGKILL");
        consecutiveHungProbes = 0;
      } else {
        // We don't own the process (api-server restarted and found Python already
        // running — "monitoring only" mode).  We track consecutive hung probes.
        // After MAX_HUNG_PROBES_UNOWNED we resort to pkill so the next "down"
        // poll spawns a clean one.  We do NOT call setPythonRestarting(true)
        // here because there is no restart cycle to release it — that would hold
        // all requests permanently.  Instead pass requests through and let the
        // circuit breaker surface individual 5xx errors during the hang window.
        console.warn(
          `[Python] Hung unowned process — probe ${consecutiveHungProbes}/${MAX_HUNG_PROBES_UNOWNED}; ` +
          `circuit breaker handling per-request errors until Python recovers.`
        );
        if (consecutiveHungProbes >= MAX_HUNG_PROBES_UNOWNED) {
          console.warn("[Python] Hung threshold reached — force-killing unowned process via pkill…");
          consecutiveHungProbes = 0;
          // pkill -9 -f matches against the full command line; targets server.py
          // specifically so we don't hit any other Python processes.
          const { execFile } = await import("child_process");
          execFile("pkill", ["-9", "-f", "server\\.py"], (err) => {
            if (err && !("code" in err && err.code === 1)) {
              // exit code 1 = no matching process (already dead); any other error is real
              console.warn(`[Python] pkill failed: ${err.message}`);
            } else {
              console.log("[Python] Force-killed hung unowned server.py process — health monitor will respawn.");
            }
          });
        }
      }
    }
  });
  healthTimer = setInterval(() => {
    void check().catch(err => console.error("[Python] Health monitor failed", err));
  }, HEALTH_POLL_INTERVAL_MS);
  healthTimer.unref();
}

// ─── Public API ───────────────────────────────────────────────────────────────

export async function ensurePythonServer(): Promise<void> {
  if (PYTHON_SPAWN_DISABLED) {
    console.log(
      `[Python] DISABLE_PYTHON_SPAWN=1 — proxy-only mode, waiting for Python on port ${PYTHON_PORT}…`,
    );
    const alreadyUp = await pollUntilOpen(PYTHON_PORT, 60_000);
    if (!alreadyUp) {
      console.warn(`[Python] Proxy-only: port ${PYTHON_PORT} not yet open — requests will be retried by circuit breaker.`);
    } else {
      console.log(`[Python] AI training server ready on port ${PYTHON_PORT}`);
    }
    // In proxy-only mode the external owner, not this lifecycle manager,
    // controls readiness. Preserve direct proxying after the startup wait.
    setPythonRestarting(false);
    return;
  }

  const alreadyUp = await pollUntilOpen(PYTHON_PORT, 6_000);

  if (alreadyUp) {
    console.log(`[Python] AI training server already running on port ${PYTHON_PORT} — monitoring only.`);
  } else {
    spawnPython();
    try {
      await waitForPort(PYTHON_PORT, 45_000);
      consecutiveCrashes = 0;
      console.log(`[Python] AI training server ready on port ${PYTHON_PORT}`);
    } catch {
      console.error("[Python] Warning: server did not respond in time — requests will be retried by proxy.");
    }
  }

  startHealthMonitor();

  // ── Startup serving readiness ─────────────────────────────────────────────
  // Hold incoming requests until either the live-awareness release or a
  // certified checkpoint is actually generation-ready. Only the latter gets
  // the model-specific warm pass; live awareness is not mislabeled as weights.
  // setPythonRestarting(true) parks requests at the proxy hold-queue;
  // scheduleWarmup() clears it after serving readiness or a bounded wait so
  // requests are never held indefinitely. API readiness remains independently
  // enforced by Python /api/ready and the proxy readiness contract.
  // Runs in background — never blocks startKeepalive() or worker fork.
  setPythonRestarting(true);
  void scheduleWarmup().catch(err => console.error("[Python] Warm-up scheduling failed", err));
}

export function stopPythonServer() {
  shuttingDown = true;
  if (healthTimer) {
    clearInterval(healthTimer);
    healthTimer = null;
  }
  if (pythonProcess) {
    console.log("[Python] Stopping AI training server...");
    pythonProcess.kill("SIGTERM");
    pythonProcess = null;
  }
}
