// ── Self-Confinement: initialise unified config before anything else ─────────
// Validates all env vars and builds the typed config object. Must be first.
import "./config/index.js";
import { ensureDnsSyncSecret } from "./lib/dnsSyncAuth.js";
ensureDnsSyncSecret();

// Reconcile stale PDIM_* credentials against the working STORAGE_* token
// BEFORE any other module reads PDIM-related environment settings — must stay first.
import "./lib/pdimEnvFix.js";
// Give the packaged Python runtime a CA bundle before anything spawns Python.
import "./lib/pythonTrustStore.js";
// The internal PDIM subsystem (:5556) starts as soon as the web health socket
// is bound. Route and worker initialization waits for the resulting promise.
import { keepLocalPdimRunning, stopLocalPdimServer } from "./lib/localPdimServer.js";
// Import console error filter FIRST to suppress non-critical localhost Redis errors
import "./lib/consoleErrorFilter.js";
// Mandatory observability — must load before anything else can throw
import "./instrument.js";
// Typed env — validates critical vars at startup, throws if DATABASE_URL/SESSION_SECRET missing
import { env } from "./config/env.js";
import { runtimePorts } from "./config/ports.js";
import { platformDomain, platformZone, securityTxt } from "./config/appAddress.js";
import { STORE_ADDRESS_CHECK_PATH, storeAddressCheckAnswer } from "./services/storeAddress.js";
import { storeHostHandoff } from "./middleware/storeHostHandoff.js";
const recoveryTestMode = process.env.MAXBOOSTER_RECOVERY_TEST_MODE === "1";
if (
  recoveryTestMode &&
  (process.env.NODE_ENV === "production" ||
    !process.env.NEON_DATABASE_URL ||
    process.env.NEON_PRIMARY_URL !== process.env.NEON_DATABASE_URL)
) {
  throw new Error("Recovery test mode requires development and the confirmed test database");
}
if (recoveryTestMode) {
  console.warn("[RecoveryTest] Scheduled automation is suppressed for this test-only startup");
}

import express, { type Request, Response, NextFunction } from "express";
import cookieParser from "cookie-parser";
import { createServer } from "http";
import compression from "compression";
import { brotliMiddleware } from "./middleware/brotliCompression.js";
import { logger } from "./logger.js";
import { isAuthRoutesReady } from "./lib/bootState.js";
import { assertWorkerSchema, databaseSourceName, scheduleDrainingWork } from "./lib/readinessWorkerLifecycle.js";
const readinessWorkerStops: Array<() => void | Promise<void>> = [];
import { serializeResponseForLog } from "./lib/responseLogSerialization.js";
import { setupStartupEndpoints, startupProbes } from "./startup-probes.js";
import { metricsMiddleware } from "./monitoring.js";
import {
  cloudflareMiddleware,
  buildTrustProxyValue,
} from "./middleware/cloudflare.js";
import fs from "node:fs";
import path from "path";
import { assetMemory, onlyFiles } from "./lib/assetMemory.js";
import { admissionControl } from "./middleware/admissionControl.js";
import { pdimMapStorage, sharedMapsMiddleware, startSharedMaps } from "./lib/sharedMap.js";
import { onlyOneCopy } from "./lib/onlyOneCopy.js";
import { isProductionEnv } from "./lib/envHelpers.js";
import type { ViteRuntime } from "./vite.js";
import {
  developmentVerificationFilePath,
  isConfiguredDevHost,
  verificationTextForHost,
} from "./services/tiktokSiteVerification.js";

// MANDATORY safety imports - these MUST load successfully
import { initializeSafetySystems, applyMandatoryMiddleware, globalErrorHandler as safetyErrorHandler, sanitizationMiddleware, killSwitch } from "./safety/index.js";

import { startScratchSweeper } from "./lib/scratchSweeper.js";
import { announceWorkerClosing, announceWorkerReady, listensWhenReady, requestReplacement, startWorkerVitals } from "./lib/workerVitals.js";
import { securityMiddleware } from "./middleware/security.js";

// Dynamic imports for monitoring services (optional)
let metricsCollector: { collect?: () => void; [k: string]: unknown } | null =
  null;
let alertingService: { check?: () => void; [k: string]: unknown } | null = null;
let capacityMonitor: { monitor?: () => void; [k: string]: unknown } | null =
  null;
let initializeRealtimeServer: ((server: import("http").Server) => void) | null =
  null;
let initializeWorkers: (() => void) | null = null;

// Load optional monitoring modules (NOT security-critical)
async function loadOptionalModules() {
  // Import all optional modules concurrently instead of 5 sequential awaits.
  const [metrics, alerting, capacity, realtime, workers] =
    await Promise.allSettled([
      import("./monitoring/metricsCollector.js"),
      import("./monitoring/alertingService.js"),
      import("./monitoring/capacityMonitor.js"),
      import("./realtime/index.js"),
      import("./workers/index.js"),
    ]);
  if (metrics?.status === "fulfilled")
    metricsCollector = (metrics?.value as any).metricsCollector;
  if (alerting?.status === "fulfilled")
    alertingService = (alerting?.value as any).alertingService;
  if (capacity?.status === "fulfilled")
    capacityMonitor = (capacity?.value as any).CapacityMonitor;
  if (realtime?.status === "fulfilled")
    initializeRealtimeServer = realtime?.value.initializeRealtimeServer;
  if (workers?.status === "fulfilled")
    initializeWorkers = workers?.value.initializeWorkers;
}

const app = express();
// A store's name handed over by the DNS system's own front door, in a signed
// note. First of all, so everything after it reads the host the visitor used.
app.use(storeHostHandoff);

// securityMiddleware (server/middleware/security?.ts) applies the canonical
// helmet instance with a production-aware CSP (no unsafe-inline/-eval in prod).
// Do NOT register a second bare helmet() call here — duplicate middleware runs
// in registration order and the LAST write wins, so a weaker second call would
// silently override the stricter headers set by securityMiddleware.
app.use(securityMiddleware as import("express").RequestHandler);

// The pages' own files come first: they cost next to nothing, and a page whose
// script was refused would stay empty. Everything after this line may be asked
// to come back in a moment when the worker is overloaded.
if (isProductionEnv() && fs.existsSync(path.resolve("dist/public"))) app.use(assetMemory(path.resolve("dist/public")));
app.use(admissionControl());

setupStartupEndpoints(app);

// Optionally start an internal-only dns-node instance (backend testing of the
// DNS zone pipeline only — never publicly reachable). No-op unless
// DNS_NODE_LOCAL=1. See server/services/dnsNodeLocalSupervisor.ts for why.
// Started after route registration below: its initial zone sync depends on
// /api/dns/zone/:domain being mounted.

import("./lib/configValidator.js")
  .then(({ validateScaleConfig }) => {
    validateScaleConfig();
  })
  .catch(() => {});

// Brotli compression — intercepts `Accept-Encoding: br` (all modern browsers) BEFORE gzip.
// Brotli quality-4 gives gzip-level speed but 15-25 % smaller payload.
// The downstream gzip middleware skips responses that already carry Content-Encoding: br.
app.use(brotliMiddleware());

// VM Reserve: use compression level 6 — better ratio, extra CPU cores absorb the cost.
// Below 1 KB an answer fits into one network packet either way; compressing it only costs time.
app.use(compression({ level: 6, threshold: 1024 }));
app.use(cookieParser());

// Global + per-endpoint response-time tracking. Feeds responseTimeTracker
// and endpointLatencyRegistry (surfaced in /api/ready's `latency` block).
// Was defined but never mounted, so those stats were always all-zero.
app.use(metricsMiddleware);

// Fast-path health endpoint: must be registered BEFORE session/PDIM middleware so
// Replit's health checker always gets an instant response regardless of PDIM load.
app.use((req, res, next) => {
  if (req.path === "/api/health") {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
    return;
  }
  // Which host name did this request arrive on? The app asks this through a
  // store's own address before it hands that address out (services/storeAddress.ts).
  if (req.path === STORE_ADDRESS_CHECK_PATH && req.method === "GET") {
    res.setHeader("Cache-Control", "no-store");
    res.json(storeAddressCheckAnswer(req.hostname));
    return;
  }
  next();
});

const httpServer = createServer(app);

// keepAliveTimeout MUST exceed the upstream load-balancer idle timeout (~60 s on Replit Autoscale).
// If Node closes a keep-alive socket before the LB does, the LB sends a request on a dead socket
// and returns a 502. 65 s keeps us safely above the LB window.
// headersTimeout must be strictly greater than keepAliveTimeout.
httpServer.keepAliveTimeout = 65_000;
httpServer.headersTimeout = 66_000;

// VM Reserve: disable Nagle's algorithm on every accepted TCP socket.
// setNoDelay(true) flushes each write immediately — eliminates up to 200 ms of
// artificial latency on small API responses.  setKeepAlive with a 30 s probe
// interval reclaims idle sockets before they silently go half-open, which
// prevents ghost connections from consuming file descriptors.
httpServer?.on("connection", (socket) => {
  socket?.setNoDelay(true);
  socket?.setKeepAlive(true, 30_000);
});

// START LISTENING IMMEDIATELY so deployment health checks succeed.
// /health (registered above by setupStartupEndpoints) responds with 200 at once.
// Session middleware and API routes are wired up after local PDIM recovery in
// the async IIFE below. Health and boot-status endpoints stay available while
// durable state is being restored.
startWorkerVitals();
const openPort = (onOpen: () => void, reject: (error: Error) => void) => {
  const _earlyPort = runtimePorts.app;
  const onListenError = (error: Error) => reject(error);
  httpServer.once("error", onListenError);
  httpServer.listen(
    // A longer queue for new connections: when it is full, visitors wait whole
    // seconds until their browser tries again. The machine's own limit still applies.
    { port: _earlyPort, host: "0.0.0.0", reusePort: true, backlog: 4_096 },
    () => {
      httpServer.off("error", onListenError);
      log(`serving on port ${_earlyPort} (early listen — full init in progress)`);
      // Notify the cluster primary explicitly: Node.js does not emit cluster
      // "listening" events for SO_REUSEPORT ({ reusePort: true }) worker sockets.
      if (typeof process.send === "function") {
        try {
          process.send({ type: "worker:listening", port: _earlyPort });
        } catch {
          /* IPC channel may already be closed during shutdown */
        }
      }
      onOpen();
    },
  );
};
const localPdimReady = new Promise<void>((resolve, reject) => {
  // Other workers are serving: join them only once every page works (below).
  if (listensWhenReady()) { resolve(); return; }
  openPort(() => {
    // In clustered deployments the primary owns PDIM before forking; a
    // worker must use that authority rather than start a second owner.
    if (process.env.CLUSTER_WORKER_ID !== undefined) resolve();
    else void Promise.resolve().then(() => keepLocalPdimRunning()).then(() => resolve(), reject);
  }, reject);
});

// Trust proxy — configured for Cloudflare + Replit's reverse proxy.
// Using an IP allowlist (Cloudflare ranges + private/loopback) is more secure than a hop
// count: Express only trusts X-Forwarded-For when the socket connection itself comes from
// a listed IP, preventing clients from spoofing their IP by injecting header values.
app.set("trust proxy", buildTrustProxyValue());

// Cloudflare integration — extracts real client IP from CF-Connecting-IP (validated against
// Cloudflare's published IP ranges), adds no-store headers on /api routes, and annotates
// req.isBehindCloudflare / req.realClientIp for downstream middleware (rate limiter, audit log).
app.use(cloudflareMiddleware);

// An answer leaves only when every copy of the app knows what the visit changed.
app.use(sharedMapsMiddleware());

// ========================================
// MANDATORY SAFETY MIDDLEWARE (MUST LOAD)
// ========================================
// These are production-critical and will throw if they fail
try {
  applyMandatoryMiddleware(app);
  logger.info("✅ Mandatory safety middleware applied");
} catch (error) {
  logger.warn("❌ CRITICAL: Failed to apply mandatory safety middleware");
  logger.warn(`   └─ Error: ${(error as any)?.message}`);
  process.exit(1);
}

// Apply input sanitization
app.use(sanitizationMiddleware);

// TikTok Developers Site Verification
app.get("/tiktok-developers-site-verification.txt", (req, res) => {
  const verification = verificationTextForHost(
    req.get("host"),
    process.env.REPLIT_DEV_DOMAIN,
  );
  res.type("text/plain").send(verification);
});
app.get(developmentVerificationFilePath, (req, res, next) => {
  if (!isConfiguredDevHost(req.get("host"), process.env.REPLIT_DEV_DOMAIN)) {
    next();
    return;
  }
  res.type("text/plain").send(
    verificationTextForHost(req.get("host"), process.env.REPLIT_DEV_DOMAIN),
  );
});
app.get(
  "/tiktok-developers-site-hnfUpA9zyoJspWMdAIdZWXJzIvyo9MBx",
  (_req, res) => {
    res
      .type("text/plain")
      .send(
        "tiktok-developers-site-verification=hnfUpA9zyoJspWMdAIdZWXJzIvyo9MBx",
      );
  },
);
app.get("/tiktokhnfUpA9zyoJspWMdAIdZWXJzIvyo9MBx.txt", (_req, res) => {
  res
    .type("text/plain")
    .send(
      "tiktok-developers-site-verification=hnfUpA9zyoJspWMdAIdZWXJzIvyo9MBx",
    );
});
app.get("/tiktokShgx3KxJb3b1mCeV8AHEsINRNKf2pmH5.txt", (_req, res) => {
  res
    .type("text/plain")
    .send(
      "tiktok-developers-site-verification=Shgx3KxJb3b1mCeV8AHEsINRNKf2pmH5",
    );
});

// Responsible-disclosure endpoint — industry standard for 90M-user platforms.
// https://securitytxt.org/
app.get("/.well-known/security.txt", (_req, res) => {
  res.type("text/plain").send(securityTxt());
});

// Session middleware is configured in the async initialization block below
// to support Redis session store for production

// Global JSON body limit: 1 MB is generous for API payloads and prevents
// memory-exhaustion DoS from crafted large request bodies.  Routes that
// genuinely need larger bodies (studio project auto-save, AI file ingest)
// register their own express?.json({ limit: '10mb' }) middleware inline.
// Dedicated peer-authenticated artifact ingress must authenticate BEFORE its
// larger parser. Browser sessions/public generation keys cannot authorize it.
app.use((await import("./routes/maxcoreProxy.js")).generatedArtifactRouter);
const defaultJsonParser = express.json({
    limit: "1mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  });
app.use((req, res, next) => {
  // These routes authenticate the session before their bounded media parser.
  if (req.method === "POST" && ["/api/generate-video", "/api/video/generate-ai"].includes(req.path)) return next();
  return defaultJsonParser(req, res, next);
});
// URL-encoded forms (contact pages, simple forms) — keep the same 1 MB cap.
app.use(express?.urlencoded({ extended: true, limit: "1mb" }));

// Serve client/public static files (sw?.js, manifest?.json, etc.) early — before
// session/PDIM middleware so the service worker and PWA assets are always available.
app.use(onlyFiles(
  express?.static(path?.join(process.cwd(), "client", "public"), {
    maxAge: 0,
    setHeaders: (res, filePath) => {
      if (filePath?.endsWith("sw.js")) {
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.setHeader("Service-Worker-Allowed", "/");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      }
    },
  }),
));

// NOTE: generated audio/images and uploaded audio/images are no longer served
// from local disk. Every writer now uploads to PDIM-backed storage and returns
// an authenticated app URL (/api/storage/file/... or the PDIM-backed
// marketplace proxy routes); serving ./uploads or ./public/generated-content
// directly would let anyone read whatever residual scratch files happen to be
// on disk, and those directories hold no durable content to serve. See
// pdim-disk-scope-boundary in project memory for the storage-source-of-truth
// rule this enforces.

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  logger.info(`${formattedTime} [${source}] ${message}`);
}

// In production the mandatory request log (server/safety) already has one line per request.
if (!isProductionEnv()) app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson?.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path?.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        const responseStr = serializeResponseForLog(capturedJsonResponse);
        if (responseStr !== undefined) {
          logLine += ` :: ${responseStr.length > 500 ? responseStr.substring(0, 500) + "...[truncated]" : responseStr}`;
        }
      }

      log(logLine);
    }
  });

  next();
});

// ── Boot-time SPA fallback ────────────────────────────────────────────────────
// The server starts accepting connections immediately (early listen) for health
// checks, but Vite / serveStatic is registered after local PDIM recovery and
// route imports. During that window, any browser request to GET / (or any non-API
// route) falls through with no handler and returns 404.
//
// This middleware fires BEFORE all API routes. During the startup window it
// serves only a small boot page that waits for the live SPA handler. Serving a
// previous dist/index.html here can load stale client code while auth/routes
// still return boot-phase responses. Once Vite or serveStatic registers its
// catch-all (_spaHandlerReady = true), this middleware becomes transparent.
//
// Why not call setupVite earlier?  setupVite awaits createViteServer() which
// itself performs heavy I/O; calling it before route registration would stall
// all API route setup.  This shim is the minimal-footprint alternative.
// ─────────────────────────────────────────────────────────────────────────────
let _spaHandlerReady = false;
// Set to true when registerRoutes() completes and the real API handlers are active.
// The early-boot stubs check this flag and call next() once routes are loaded,
// handing off to the real handlers in routes?.ts.
let _routesReady = false;
// Lightweight boot-status endpoint — always available, no proxy/header issues.
// The boot loading page polls this instead of sniffing response headers.
app.get("/api/boot-status", (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ ready: _spaHandlerReady });
});

// Early client-error collector — registered here so it is reachable immediately
// after the server starts listening (before registerRoutes completes). The full
// route at routes.ts also registers this path; Express always matches the FIRST
// registered handler, so once _routesReady flips this stub calls next() and
// hands off to the real handler. Without that handoff this stub would
// permanently shadow the real one instead of merely covering the boot window.
app.post("/api/errors", (_req: Request, res: Response, next: NextFunction) => {
  if (_routesReady) return next();
  res.json({ received: true });
});

// ── Early-boot stubs ──────────────────────────────────────────────────────────
// These handlers fire during the ~10 s window between server listen() and the
// moment registerRoutes() finishes loading all lazy route modules.  Without them
// the React app receives 404s for critical first-paint API calls, which can
// cause routing errors or login-loop flashes.
//
// Once _routesReady is true the stub calls next() so the real handler registered
// by registerRoutes() (which sits later in the stack) takes over.  This avoids
// the "bootPhase: true forever" regression where the first-registered stub
// permanently shadows the real handler.
app.get("/api/version", async (_req: Request, res: Response) => {
  const { BUILD_ID, BUILD_TIMESTAMP } = await import("./buildIdentity.js");
  res.set("Cache-Control", "no-cache, no-store, must-revalidate");
  res.json({ buildId: BUILD_ID, buildTimestamp: BUILD_TIMESTAMP });
});

app.get("/api/auth/me", (_req: Request, res: Response, next: NextFunction) => {
  // Hand off as soon as the real handler exists, not when every route module
  // has loaded: register/login are live from that point, so answering
  // "unauthenticated" here would contradict a session they just created.
  if (_routesReady || isAuthRoutesReady()) return next();
  // During the boot window we cannot check the session store (PDIM may be cold).
  // Return unauthenticated so the React app shows the login screen rather than
  // hanging or routing to a broken state.
  res.status(200).json({ authenticated: false, bootPhase: true });
});

// Dev-only beat trigger — available from early listen, no auth/CSRF needed.
// Lets the operator fire beat cycles when PDIM congestion blocks normal login.
// No-ops in production (route never registered).
if (process.env.NODE_ENV !== "production") {
  app.post("/api/dev/trigger-beat", async (req: Request, res: Response) => {
    try {
      const { genre, mood, key } = (req.body ?? {}) as Record<string, string>;
      const { beatMoneyLoopService } = await import("./services/beatMoneyLoopService.js");
      const overrides = (genre || mood || key) ? { genre, mood, key } : undefined;
      beatMoneyLoopService.runCycle("manual", overrides)
        .then((r: { status: string; cycleId?: string }) =>
          logger.info(`[DevTrigger] cycle done: ${JSON.stringify(r).slice(0, 200)}`))
        .catch((e: Error) => logger.warn(`[DevTrigger] cycle failed: ${e.message}`));
      res.status(202).json({ ok: true, overrides, message: "Cycle started in background" });
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });
}

// Boot-window readiness stub — before registerRoutes finishes, /api/ready
// would otherwise 404 (the real handler lives in routes.ts). Answering 503
// "degraded: boot in progress" makes the multi-minute route-registration
// window observable to probes/operators without log access.
const bootReadinessStub = (
  _req: Request,
  res: Response,
  next: NextFunction,
) => {
  if (_routesReady) return next();
  res.status(503).json({
    status: "degraded",
    timestamp: new Date().toISOString(),
    subsystems: [
      {
        name: "routes",
        status: "degraded",
        detail: "boot in progress — route registration incomplete",
        lastChecked: Date.now(),
      },
    ],
  });
};
app.get("/api/ready", bootReadinessStub);
app.get("/api/health/ready", bootReadinessStub);

app.post(
  "/api/metrics/web-vitals",
  (_req: Request, res: Response, next: NextFunction) => {
    // Silently accept browser web-vitals payloads during the boot window so the
    // browser doesn't log 404 errors on first paint. Metrics from this window
    // are lost; that's acceptable — the real handler registers within seconds.
    // Once _routesReady flips, hand off to that real handler instead of
    // permanently swallowing every future submission.
    if (_routesReady) return next();
    res.status(204).end();
  },
);

app.use((req: Request, res: Response, next: NextFunction) => {
  // Once the real SPA handler is wired, this middleware is a no-op.
  if (_spaHandlerReady) return next();
  // API routes must never receive an HTML shell — let them fall through to
  // the registered handler (or the /api 404 guard that comes later).
  if (req.originalUrl.startsWith("/api/") || req.method !== "GET")
    return next();
  // Static assets (JS chunks, CSS, images, fonts) must not receive an HTML
  // shell during the boot window — they must reach the express?.static handler.
  const assetExt =
    /\.(js|css|png|jpg|jpeg|gif|webp|svg|ico|woff2?|ttf|eot|map|json)$/i;
  if (req.path.startsWith("/assets/") || assetExt?.test(req.path)) return next();
  // Never serve an old SPA bundle before the live handler is ready. This
  // minimal page polls boot-status and reloads into the current runtime once
  // the API routes and SPA handler are both registered.
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("X-Boot-Fallback", "1");
  res.status(200).send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>Max Booster — Starting Up…</title>
  <link rel="icon" href="/favicon.svg" type="image/svg+xml"/>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    html,body{background:#0f0f1a}
    body{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100dvh;
         color:#fff;font-family:system-ui,-apple-system,sans-serif;text-align:center;padding:24px;
         transition:opacity 180ms ease}
    body.is-ready{opacity:0;pointer-events:none}
    @media(prefers-reduced-motion:reduce){body{transition:none}}
    .logo{width:80px;height:80px;border-radius:20px;margin-bottom:24px;
          box-shadow:0 0 40px rgba(124,58,237,0.4);display:block}
    h1{font-size:1.5rem;font-weight:700;margin-bottom:8px}
    p{color:#a0a0b8;font-size:.95rem;margin-bottom:32px}
    .bar{width:220px;height:4px;background:#1e1e35;border-radius:4px;overflow:hidden}
    .bar-fill{height:100%;background:linear-gradient(90deg,#7c3aed,#4f46e5);border-radius:4px;
              animation:slide 1.6s ease-in-out infinite}
    @keyframes slide{0%{width:0%;margin-left:0}50%{width:70%;margin-left:0}100%{width:0%;margin-left:100%}}
    .note{margin-top:24px;font-size:.75rem;color:#555}
  </style>
</head>
<body>
  <img class="logo" src="/logo.png" alt="Max Booster"/>
  <h1>Max Booster</h1>
  <p>Preparing your workspace…</p>
  <div class="bar"><div class="bar-fill"></div></div>
  <p class="note">This page will transition automatically when Max Booster is ready.</p>
  <script>
    (function(){
      function handoff(){
        var reducedMotion = window.matchMedia &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (!reducedMotion) {
          document.body.classList.add("is-ready");
          setTimeout(function(){ window.location.replace("/"); }, 180);
        } else {
          window.location.replace("/");
        }
      }
      function tryReload(){
        fetch('/api/boot-status', {cache:'no-store'}).then(function(r){
          if (!r.ok) throw new Error("Boot status is unavailable");
          return r.json();
        }).then(function(data){
          if(data?.ready){
            handoff();
          } else {
            setTimeout(tryReload, 2000);
          }
        }).catch(function(){ setTimeout(tryReload, 2000); });
      }
      setTimeout(tryReload, 2000);
    })();
  </script>
</body>
</html>`);
});

(async () => {
  // Keep the early health/boot listener responsive while durable PDIM state is
  // recovered. Do not initialize routes or workers until the local owner is ready.
  await localPdimReady;

  // Initialize this process's MaxCore role after PDIM is ready. Standalone mode
  // owns the supervised child; clustered workers use the cluster-primary owner.
  // No remote MaxCore fallback exists when local mode is disabled.
  import("./services/maxcoreLocalSupervisor.js")
    .then(({ startMaxcoreLocal }) => startMaxcoreLocal())
    .catch((err) => logger.error({ err }, "[MaxCoreLocal] failed to start supervisor"));

  const developmentMode = !isProductionEnv();
  let viteRuntime: ViteRuntime | null = null;
  // ── Option 2: Parallel deferred imports ──────────────────────────────────
  // All modules that were previously static top-level imports are loaded here
  // in one parallel Promise.all.  Removing them from the module's static
  // import graph means the synchronous code above (express setup + listen())
  // now completes in < 50 ms instead of waiting 30–60 s for the route tree /
  // TF.js / distributedCache / DB pool to initialise before listen() is called.
  const [
    { registerRoutes },
    { serveStatic, serveStaticFiles },
    { default: session },
    { verifyReadReplica },
    { createSessionStore, getSessionConfig },
    { ensureStripeProductsAndPrices },
    { originValidation },
    { distributedCache },
    prometheusModule,
  ] = await Promise.all([
    import("./routes.js"),
    import("./static.js"),
    import("express-session"),
    import("./db.js"),
    import("./middleware/sessionConfig.js"),
    import("./services/stripeSetup.js"),
    import("./middleware/requestValidation.js"),
    import("./infrastructure/distributedCache.js"),
    import("./routes/prometheus.js"),
  ]);
  const prometheusRouter = (prometheusModule as { default?: unknown }).default;
  const { httpRequestDuration, httpRequestTotal } = prometheusModule as {
    httpRequestDuration: unknown;
    httpRequestTotal: unknown;
  };

  // ── Early static file serving ─────────────────────────────────────────────
  // Register express.static for dist/public BEFORE session middleware is wired.
  // Static asset requests (favicon, /assets/*.js, /assets/*.css, images) must
  // never pay the cost of a PDIM session lookup.  During PDIM 429 bursts at
  // startup, session lookups can block for hundreds of milliseconds, inflating
  // asset latency to 1-5 s.  Serving files directly from disk here drops that
  // to single-digit milliseconds regardless of PDIM health.
  // The SPA catch-all (serveStatic) remains registered after API routes so
  // it can do OG meta injection and subdomain routing for page navigations.
  // Always register static file serving — not just in production.
  // In dev mode the pre-built dist/public/assets/ files (hashed JS/CSS chunks)
  // need to be served during the ~10 s boot window before Vite middleware loads.
  // express.static() calls next() for unknown paths so Vite's own module graph
  // (/@vite/client, /src/...) is unaffected.
  serveStaticFiles(app);
  if (developmentMode) {
    const { createViteRuntime } = await import("./vite.js");
    viteRuntime = await createViteRuntime(httpServer);
    viteRuntime.registerVerificationRoot(app);
    // Vite's dev modules are static code, not user requests. Serve them before
    // express-session so a cold PDIM/session store cannot stall the mobile
    // preview's initial JavaScript graph. The SPA fallback stays after API
    // registration below, preserving API and page-route precedence.
    app.use(viteRuntime.middleware);
  }
  logger.info(
    "✅ [Static] Pre-session asset serving registered (assets bypass session/PDIM)",
  );

  // Determine once whether this process is the designated background worker.
  // In cluster mode CLUSTER_WORKER_ID is injected by cluster.ts for each forked
  // worker (0, 1, 2, …).  In single-process mode (dev / DISABLE_CLUSTER) it is
  // undefined — treat that as the BG worker so everything still runs.
  const clusterId = process.env.CLUSTER_WORKER_ID;
  const isBgWorker = clusterId === undefined || clusterId === "0";

  // DatabaseLogTransport is disabled: even a single-worker process can exhaust
  // Neon's connection limit when the regular query pool is busy, triggering
  // PG_CODE 53100 retry storms that pollute the logs.  Stdout captures all log
  // output already (pino JSON transport), so DB persistence is redundant.

  // Load permanent overrides — restores improvements accumulated across prior sessions.
  // Must run after PDIM is connected (fixers start PDIM lazily on first use, so a
  // short delay lets the connection settle before we try to read saved override keys).
  setTimeout(async () => {
    try {
      const { permanentFixRegistry } = await import(
        "./services/permanentFixRegistry.js"
      );
      await permanentFixRegistry?.loadPermanentOverrides();
    } catch (e) {
      logger.warn(`[PermanentFixer] Failed to load overrides: ${(e as any)?.message}`);
    }
  }, 8_000);

  // ========================================
  // SESSION STORE INITIALIZATION (PRODUCTION-READY)
  // ========================================
  const isProduction = isProductionEnv();

  // Validate SESSION_SECRET in production - abort if missing or weak
  if (isProduction) {
    const sessionSecret = env?.SESSION_SECRET;
    if (!sessionSecret) {
      logger.warn(
        "❌ CRITICAL: SESSION_SECRET environment variable is required in production",
      );
      logger.warn(
        "❌ Cannot start server without secure session configuration",
      );
      process.exit(1);
    }
    if (sessionSecret?.length < 32) {
      logger.warn("❌ CRITICAL: SESSION_SECRET must be at least 32 characters");
      process.exit(1);
    }
  }

  // Store reference to session store for WebSocket authentication
  let activeSessionStore: import("express-session").Store | null = null;

  activeSessionStore = await createSessionStore();
  const sessionConfig = getSessionConfig(activeSessionStore);
  app.use(session(sessionConfig));
  const { validateSessionAuthority } = await import("./middleware/sessionAuthority.js");
  app.use(validateSessionAuthority);
  logger.info("✅ Authoritative PostgreSQL session store initialized");

  // Establish the shared blacklist policy before database-heavy readiness and
  // diagnostic loops begin. Until it resolves, non-operational requests remain
  // fail-closed in selfHealingSecurityMiddleware.
  const { selfHealingEngine } = await import(
    "./services/selfHealingSecurityEngine.js"
  );
  await selfHealingEngine.start();

  // The first readiness pass and diagnostic loops can open several database
  // connections. Start them only after the authoritative session schema and
  // security policy have established the primary connection successfully.
  startupProbes?.runAllProbes().catch((err) => {
    logger.warn({ err }, "[startup-probes] runAllProbes failed");
  });

  // Optional monitoring and background diagnostics are deliberately deferred
  // until required authentication storage is online, avoiding a Neon cold-start
  // connection burst during the critical session-store handshake.
  const _optionalModulesReady = loadOptionalModules().catch((e) =>
    logger.warn("[boot] Optional module load error (non-blocking)", e.message),
  );

  if (!recoveryTestMode) try {
    const { systemIntelligence } = await import(
      "./services/systemIntelligence.js"
    );
    systemIntelligence?.initialize();
  } catch (e) {
    logger.warn(
      `[SystemIntelligence] Failed to initialize: ${(e as Error).message}`,
    );
  }

  if (!recoveryTestMode) try {
    const { chainErrorAutoFixer } = await import(
      "./services/chainErrorAutoFixer.js"
    );
    chainErrorAutoFixer?.start();
  } catch (e) {
    logger.warn(`[ChainFixer] Failed to start: ${(e as Error)?.message}`);
  }

  try {
    const { platformAutoFixer, platformFixerMiddleware } = await import(
      "./services/platformAutoFixer.js"
    );
    if (isBgWorker && !recoveryTestMode) {
      platformAutoFixer?.start();
    } else {
      logger.info(
        recoveryTestMode
          ? "[RecoveryTest] Platform auto-fixer loop suppressed"
          : `[PlatformAutoFixer] Worker ${clusterId} — middleware active, probe loop handled by worker 0`,
      );
    }
    app.use(
      platformFixerMiddleware as unknown as import("express").RequestHandler,
    );
  } catch (e) {
    logger.warn(`[PlatformAutoFixer] Failed to start: ${(e as Error)?.message}`);
  }

  if (isBgWorker) startScratchSweeper();

  if (isBgWorker && !recoveryTestMode) {
    try {
      const { directiveExecutor } = await import(
        "./services/directiveExecutor.js"
      );
      directiveExecutor.start();
    } catch (e) {
      logger.warn(`[Directive] Failed to start: ${(e as Error)?.message}`);
    }
  }

  // LabelGrid is historical data only. Never load its SDK or start its sync.

  if (isBgWorker && !recoveryTestMode) {
    try {
      const { postDeploySelfTest } = await import("./post-deploy-selftest.js");
      postDeploySelfTest.runAllTests().catch((e: unknown) => {
        logger.warn(
          `[SelfTest] Deployment-time self-test error: ${(e as Error)?.message}`,
        );
      });
      const selfTestTimer = postDeploySelfTest.startPeriodicTests();
      selfTestTimer.unref?.();
    } catch (e) {
      logger.warn(`[SelfTest] Failed to start: ${(e as Error)?.message}`);
    }
  }

  // distributedCache?.connect() is deferred to the setImmediate block below.
  // Keeping it here would stall route registration for up to ~20 s if PDIM is
  // rate-limiting at startup (3 retries × 5 s connectTimeout + back-off delays).
  // The cache falls back to in-memory until the deferred connect succeeds.

  // Export session store for WebSocket authentication
  (
    global as typeof globalThis & { __activeSessionStore?: unknown }
  ).__activeSessionStore = activeSessionStore;

  // ========================================
  // REQUEST ORIGIN VALIDATION
  // ========================================
  app.use(originValidation);
  logger.info(
    "✅ Origin validation enabled (SameSite=Lax + Origin header check)",
  );

  // ========================================
  // CSRF PROTECTION (defence-in-depth)
  // ========================================
  // origin validation + SameSite=Lax already block cross-site POST; CSRF
  // double-submit-cookie adds explicit token verification on every state-
  // changing route. Webhooks, login/register, and idempotent reads are exempt
  // (see CSRF_EXEMPT_PATHS in server/middleware/csrf.ts).
  // This is a required security boundary. Import/initialization failure must
  // abort startup before authenticated mutation routes can be registered.
  const { csrfProtectionWithExemptions, generateCsrfToken } = await import(
    "./middleware/csrf.js"
  );
  app.use(generateCsrfToken);
  app.use(csrfProtectionWithExemptions);
  logger.info(
    "✅ CSRF protection enabled (double-submit cookie, with safe exemptions)",
  );

  // Verify read replica once at startup. On failure dbRead is permanently
  // re-pointed to the primary with a loud error — no per-query try/catch needed.
  try {
    await verifyReadReplica();
  } catch (e) {
    logger.warn(`[db] Failed to run replica verification: ${(e as any)?.message}`);
  }

  // ========================================
  // INITIALIZE PRODUCTION SAFETY SYSTEMS
  // ========================================
  try {
    const safetyResult = await initializeSafetySystems();
    if (!safetyResult?.success) {
      logger.warn(
        `⚠️ Safety systems initialized with warnings: ${safetyResult?.errors.join(", ")}`,
      );
    }
  } catch (error) {
    logger.warn("⚠️ Safety systems initialization error:", (error as any)?.message);
  }

  // Ensure optional modules finished loading (they ran concurrently with the
  // PDIM + safety system init above, so this await is usually instant).
  await _optionalModulesReady;

  // Initialize monitoring services
  try {
    if (!recoveryTestMode && (metricsCollector as any)?.start) {
      (metricsCollector as any)?.start();
      logger.info("Metrics collector started");
    }
  } catch (e) {
    logger.warn("Metrics collector not available");
  }

  try {
    if (!recoveryTestMode && (alertingService as any)?.start) {
      (alertingService as any)?.start();
      logger.info("Alerting service started");
    }
  } catch (e) {
    logger.warn("Alerting service not available");
  }

  try {
    if (!recoveryTestMode && (capacityMonitor as any)?.start) {
      (capacityMonitor as any)?.start();
      logger.info("Capacity monitor started");
    }
  } catch (e) {
    logger.warn("Capacity monitor not available");
  }

  // Initialize realtime WebSocket server for studio collaboration
  try {
    if (typeof initializeRealtimeServer === "function") {
      // Pass the already-initialized session store to WebSocket for secure authentication
      const { setSessionStore } = await import("./realtime/index.js");
      if (typeof setSessionStore === "function" && activeSessionStore) {
        setSessionStore(activeSessionStore, sessionConfig.secret);
      }
      (initializeRealtimeServer as (server: import("http").Server) => void)(httpServer);
      logger.info("Realtime collaboration server initialized");
    }
  } catch (e) {
    logger.warn("Realtime server not available");
  }

  // Initialize background workers on one cluster worker only.
  // Running BullMQ processors on every worker multiplies PDIM queue-poll
  // traffic by N and causes 429 floods.  Worker 0 (or the sole process when
  // not clustered) handles all background jobs; the others serve HTTP only.
  // isBgWorker / clusterId are already defined above (DatabaseLogTransport section).
  try {
    if (!recoveryTestMode && isBgWorker && typeof initializeWorkers === "function") {
      await (initializeWorkers as () => void | Promise<void>)();
      logger.info("Background workers initialized");
    } else if (recoveryTestMode) {
      logger.info("[RecoveryTest] BullMQ workers suppressed");
    } else if (!isBgWorker) {
      logger.info(
        `[Cluster] Worker ${clusterId} — HTTP only, background jobs handled by worker 0`,
      );
    }
  } catch (e) {
    logger.warn("Workers not available");
  }

  // Domain verification worker — polls storefront_domains for pending custom domains
  // and checks TXT propagation. Runs on every process (lightweight interval, not BullMQ).
  if (recoveryTestMode) {
    logger.info("[RecoveryTest] Domain verification worker suppressed");
  } else {
    try {
      const { startDomainVerificationWorker } = await import(
        "./workers/domainVerificationWorker.js"
      );
      startDomainVerificationWorker();
      logger.info("Domain verification worker started");
    } catch (e) {
      logger.warn(`Domain verification worker unavailable: ${(e as any)?.message}`);
    }
  }

  // Domain lifecycle job — manages expiry states, auto-renewal, and grace periods.
  // Runs every 6 hours; first run is deferred 2 minutes post-startup.
  if (recoveryTestMode) {
    logger.info("[RecoveryTest] Domain lifecycle job suppressed");
  } else {
    try {
      const { startDomainLifecycleJob } = await import(
        "./services/domainLifecycleJob.js"
      );
      startDomainLifecycleJob();
      logger.info("[domainVerify] Domain lifecycle job started");
    } catch (e) {
      logger.warn(`Domain lifecycle job unavailable: ${(e as any)?.message}`);
    }
  }

  // ── Backfill: mark existing Max Booster-registered domain zones as verified ──
  // Domains registered through Max Booster are pre-authorized by subscription payment;
  // they should never require a TXT ownership verification step.
  if (!recoveryTestMode) try {
    const { pool: bPool } = await import("./db.js");
    const queryResult = await bPool?.query(`
      UPDATE dns_zones z
         SET is_verified = true,
             status      = 'active',
             updated_at  = NOW()
        FROM claimed_domains cd
       WHERE cd.domain          = z.domain
         AND cd.registrar_name  = 'maxbooster'
         AND (z.is_verified = false OR z.status = 'pending')
    `);
    const rowCount = (queryResult as unknown as { rowCount?: number })?.rowCount;
    if (rowCount && rowCount > 0) {
      logger.info(
        `[domainVerify] Backfilled ${rowCount} Max Booster-owned zone(s) to verified/active`,
      );
    }
  } catch (e) {
    logger.warn(`[domainVerify] Backfill skipped: ${(e as any)?.message}`);
  }

  // Autonomous systems initialization is deferred to after server starts
  // to ensure fast cold start times for landing page loading

  // Import the two /api middleware modules concurrently — their initialization is
  // independent so there is no reason to await them one at a time (~1s saved).
  // NOTE: blockDemoWrite is intentionally NOT loaded/mounted here. It must run
  // after attachUser populates req.user, and attachUser is only mounted inside
  // registerRoutes() (called later, below). It is now statically imported and
  // mounted directly in server/routes.ts, immediately after attachUser.
  const [rateLimiterResult, apiCacheResult] =
    await Promise.allSettled([
      import("./middleware/scalableRateLimiter.js"),
      import("./middleware/apiCache.js"),
    ]);

  // Apply each in the correct precedence order (import order above matches use order)
  if (rateLimiterResult?.status === "fulfilled") {
    app.use("/api", rateLimiterResult?.value.globalScalableRateLimiter);
    logger.info("✅ Scalable rate limiter applied");
  } else {
    logger.warn(
      `⚠️ Rate limiter not available: ${((rateLimiterResult as PromiseRejectedResult).reason as Error)?.message}`,
    );
  }

  if (apiCacheResult?.status === "fulfilled") {
    const { invalidateCacheOnMutation, cacheMiddleware } = apiCacheResult?.value ?? {};
    app.use("/api", invalidateCacheOnMutation());
    const cachedRoutes: Record<string, number> = {
      "/api/auth/me": 15,
      "/api/projects": 20,
      "/api/studio/projects": 20,
      "/api/analytics/dashboard": 60,
      "/api/marketplace/beats": 30,
      "/api/notifications": 10,
      "/api/notifications/unread-count": 10,
      "/api/royalties/summary": 60,
      "/api/achievements": 120,
    };
    const routeCacheMiddleware: import("express").RequestHandler = (
      req,
      res,
      next,
    ) => {
      if (req.method !== "GET") return next();
      const basePath = req.path.replace(/\/$/, "") || req.path;
      const ttl = cachedRoutes[basePath];
      if (ttl)
        return cacheMiddleware({ ttlSeconds: ttl, varyByUser: true })(
          req,
          res,
          next,
        );
      next();
    };
    app.use(routeCacheMiddleware);

    // Add stale-while-revalidate headers so browsers can serve cached API
    // responses immediately and refresh in background on repeat visits.
    const SWR_ROUTES: Record<string, string> = {
      "/api/auth/me": "private, max-age=15, stale-while-revalidate=120",
      "/api/projects": "private, max-age=20, stale-while-revalidate=180",
      "/api/notifications": "private, max-age=10, stale-while-revalidate=60",
      "/api/notifications/unread-count":
        "private, max-age=10, stale-while-revalidate=60",
      "/api/royalties/summary":
        "private, max-age=60, stale-while-revalidate=600",
      "/api/analytics/dashboard":
        "private, max-age=60, stale-while-revalidate=600",
      "/api/achievements": "private, max-age=120, stale-while-revalidate=900",
    };
    app.use("/api", (req, res, next) => {
      if (req.method !== "GET") return next();
      const directive = SWR_ROUTES[req.path.replace(/\/$/, "") || req.path];
      if (directive && !res.getHeader("Cache-Control")) {
        res.setHeader("Cache-Control", directive);
      }
      next();
    });

    logger.info(
      `✅ API response cache initialized (${Object.keys(cachedRoutes).length} cached routes)`,
    );
  } else {
    logger.warn(
      `⚠️ API cache middleware: ${((apiCacheResult as PromiseRejectedResult).reason as Error)?.message}`,
    );
  }

  // Prometheus metrics endpoint (before routes so it's always reachable)
  if (prometheusRouter) app.use(prometheusRouter as import("express").RequestHandler);

  // HTTP request duration instrumentation for Prometheus
  app.use((req: Request, res: Response, next: NextFunction) => {
    const start = Date.now();
    res.on("finish", () => {
      // Never the address itself: everybody can make one up, and each would be kept for good.
      const route = typeof req.route?.path === "string" ? req.route.path : "(page or file)";
      const durationSecs = (Date.now() - start) / 1000;
      const labels = {
        method: req.method,
        route,
        status_code: String(res.statusCode),
      };
      (httpRequestDuration as any).observe(labels, durationSecs);
      (httpRequestTotal as any).inc(labels);
    });
    next();
  });

  const { multiTenantRouter } = await import(
    "./middleware/multiTenantRouter.js"
  );
  app.use(multiTenantRouter);

  // Web Vitals ingestion endpoint — receives Core Web Vitals from the SPA.
  // Lightweight: log structured metric, no auth (any browser can post their own
  // perf numbers). Rate-limited via the global API limiter.
  app.post(
    "/api/metrics/web-vitals",
    express.json({ limit: "8kb" }),
    (req, res) => {
      try {
        const { name, value, rating, page } = req.body || {};
        if (typeof name !== "string" || typeof value !== "number") {
          return res.status(400).json({ ok: false });
        }
        logger.info(
          { metric: name, value, rating, page, ua: req.get("user-agent") },
          "[web-vitals]",
        );
        return res.status(204).end();
      } catch {
        return res.status(204).end();
      }
    },
  );

  // Compose before routes hydrate principals and mount the containment guard.
  const { configureApplicationContainment } = await import("./services/securityContainment.js");
  const { revokeUserSessions } = await import("./middleware/sessionConfig.js");
  configureApplicationContainment(selfHealingEngine, revokeUserSessions);

  // All dependent schemas must exist before any new worker can perform work.
  // Deployment tooling owns migration approval/application; boot performs no DDL.
  const backupsEnabled = process.env.NODE_ENV === "production" ||
    !!process.env.REPLIT_DEPLOYMENT || process.env.ENABLE_BACKUPS === "true";
  const fanMailEnabled = process.env.ENABLE_FAN_DELIVERY_WORKER === "true";
  if (fanMailEnabled) {
    const origin = new URL(process.env.APP_URL || process.env.PUBLIC_APP_URL || "");
    if (origin.protocol !== "https:" || !process.env.RESEND_API_KEY ||
      !(process.env.RESEND_FROM_EMAIL || process.env.SENDGRID_FROM_EMAIL)) {
      throw new Error("Fan delivery worker requires HTTPS APP_URL, Resend credentials and verified sender configuration");
    }
  }
  const { pool: readinessPool } = await import("./db.js");
  const databaseSource = databaseSourceName();
  logger.info({ databaseSource }, "[Boot] Verifying worker schema on the selected application database");
  // Checks every durable consumer before starting any readiness background work.
  await assertWorkerSchema(
    sql => readinessPool.query(sql),
    backupsEnabled,
    fanMailEnabled,
    databaseSource,
  );
  app.use((await import("./lib/maxcoreOwnerContext.js")).maxcoreOwnerContext);
  await registerRoutes(httpServer, app);
  // From here on this copy knows what the others know, and what the last version left.
  await startSharedMaps(pdimMapStorage((await import("./lib/pdimClient.js")).getPdimClient() as any));
  if (recoveryTestMode) {
    logger.info("[RecoveryTest] Scheduled post recovery, backups, and batch jobs suppressed");
  } else {
    // Resume persisted scheduled posts after every process start. Route-triggered
    // lazy initialization alone leaves already-queued work idle after a restart.
    const { autoPostingServiceV2 } = await import(
      "./services/autoPostingServiceV2.js"
    );
    readinessWorkerStops.push(() => autoPostingServiceV2.shutdown());
    await autoPostingServiceV2.initialize();
    if (backupsEnabled) {
      const { databaseBackupService } = await import("./services/backup/databaseBackupService.js");
      await databaseBackupService.initialize();
      readinessWorkerStops.push(() => databaseBackupService.stop());
    }
    const { runCatalogDiscoveryJobs } = await import("./services/catalogDiscoveryJobs.js");
    readinessWorkerStops.push(scheduleDrainingWork(runCatalogDiscoveryJobs, 30_000,
      error => logger.error({ err: error }, "Catalog discovery worker failed")));
    const { runNotificationDigestBatch } = await import("./services/notificationDigestService.js");
    // One bounded batch at a time; stop hook prevents new work and drains in-flight work.
    readinessWorkerStops.push(scheduleDrainingWork(runNotificationDigestBatch, 60_000,
      error => logger.error({ err: error }, "Notification digest worker failed")));
    if (fanMailEnabled) {
      const { drainPendingFanDeliveries } = await import("./services/fanDeliveryService.js");
      readinessWorkerStops.push(scheduleDrainingWork(() => drainPendingFanDeliveries(10), 60_000,
        error => logger.error({ err: error }, "Fan delivery worker failed")));
    } else {
      logger.info("Fan delivery scheduler disabled; enable only after consent schema and mail configuration approval");
    }
  }
  _routesReady = true;
  const { setRoutesReady: _setRoutesReady } = await import(
    "./lib/bootState.js"
  );
  _setRoutesReady();
  logger.info(
    "[Boot] Routes registered — boot stubs deactivated, real handlers active",
  );
  // Find out now whether store addresses on the store domain reach this app,
  // so the first store link handed out is already the right one.
  if (!recoveryTestMode) {
    void import("./services/storeAddress.js")
      .then(({ storeAddresses }) => storeAddresses.status())
      .catch((error) => logger.warn({ err: error }, "[StoreAddress] first check could not start"));
    // And whether Max Booster's own DNS system is answering, so the first
    // artist to open the DNS tab is offered only what really works.
    void import("./services/dnsSystem.js")
      .then(({ dnsSystem }) => dnsSystem.state())
      .catch((error) => logger.warn({ err: error }, "[DnsSystem] first check could not start"));
  }
  if (isBgWorker && !recoveryTestMode) {
    void import("./services/dnsNodeLocalSupervisor.js")
      .then(({ startDnsNodeLocal }) => startDnsNodeLocal())
      .catch((err) => logger.error({ err }, "[DnsNodeLocal] failed to start supervisor"));
    void import("./services/dnsApiSupervisor.js")
      .then(({ startDnsApi }) => startDnsApi())
      .catch((err) => logger.error({ err }, "[DnsApi] failed to start supervisor"));
  }

  // Register Swagger/OpenAPI docs (/api-docs, /api-docs.json) now that the real
  // routes are live, but before setupVite()/serveStatic() mount their catch-all
  // middleware below — otherwise these two paths fall through to Vite's dev
  // middleware (which fails trying to parse them as a JSON asset) or the SPA's
  // index.html fallback in production, neither serving real API docs.
  const { setupSwagger } = await import("./swagger.js");
  setupSwagger(app);

  // Eagerly initialize push services so credentials are validated and status
  // is logged at startup rather than on first route hit.
  try {
    const { mobilePushService } = await import(
      "./services/mobilePushService.js"
    );
    logger.info(`📱 Mobile Push Service mode: ${mobilePushService.getMode()}`);
  } catch (e) {
    logger.warn(
      { err: (e as Error).message },
      "[MobilePush] Failed to initialize at startup:",
    );
  }
  try {
    const { desktopPushService } = await import(
      "./services/desktopPushService.js"
    );
    logger.info(
      `🖥️  Desktop Push Service ready: ${desktopPushService.isReady()}`,
    );
  } catch (e) {
    logger.warn(
      { err: (e as Error).message },
      "[DesktopPush] Failed to initialize at startup:",
    );
  }

  // Register subsystem health probes (DB, Redis, audit, automation) so
  // /api/ready can report on every dependency uniformly.
  try {
    const { registerCoreProbes } = await import("./lib/healthRegistry.js");
    registerCoreProbes();
  } catch (err) {
    logger.warn({ err }, "[Health] Failed to register core probes");
  }

  // Watch for Sentry going silent (DSN revoked, egress blocked, Sentry-side
  // outage) — pages operators via AlertingService independent of Sentry.
  if (!recoveryTestMode) try {
    const { startSentryHeartbeatMonitor } = await import("./instrument.js");
    startSentryHeartbeatMonitor();
  } catch (err) {
    logger.warn({ err }, "[Observability] Failed to start Sentry heartbeat monitor");
  }

  if (recoveryTestMode) {
    logger.info("[RecoveryTest] Retention, delivery, and dunning workers suppressed");
  } else {
  // Start retention background services
  try {
    const { reEngagementService } = await import(
      "./services/reEngagementService.js"
    );
    reEngagementService.startDailyCron();
    logger.info("[Retention] Re-engagement cron started");

    // ACME / Let's Encrypt renewal cron — no-ops cleanly when ACME_ENABLED!=true
    const { startAcmeRenewalCron } = await import("./services/acmeClient.js");
    startAcmeRenewalCron();

    // GeoIP database — fetched when missing or older than 30 days, checked every hour
    const { startGeoDbRefreshCron } = await import("./services/geoDbRefresh.js");
    startGeoDbRefreshCron();

    const { recoverStaleProcessingBatches } = await import(
      "./services/featureEventBuffer.js"
    );
    recoverStaleProcessingBatches().catch((e) =>
      logger.warn(
        "[Retention] Stale batch recovery failed (non-blocking):",
        e?.message,
      ),
    );

    const { getRetentionQueue, startRetentionWorker } = await import(
      "./lib/scaleJobQueue.js"
    );
    const retentionQueue = getRetentionQueue();
    startRetentionWorker();

    setInterval(
      async () => {
        try {
          await onlyOneCopy("dunning", 6 * 60 * 60 * 1000, () => retentionQueue?.add("dunning-process", { limit: 50 }));
        } catch (e) {
          /* non-critical */
        }
      },
      6 * 60 * 60 * 1000,
    );
    logger.info("[Retention] Dunning processor enqueued (6h interval)");

    setInterval(
      async () => {
        try {
          await onlyOneCopy("health-scores", 24 * 60 * 60 * 1000, () => retentionQueue?.add("health-score-batch", {
            cursor: 0,
            batchSize: 100,
          }));
        } catch (e) {
          /* non-critical */
        }
      },
      24 * 60 * 60 * 1000,
    );
    logger.info(
      "[Retention] Health score batch processor enqueued (24h interval)",
    );

    setInterval(async () => {
      try {
        await retentionQueue?.add("feature-event-flush", {});
      } catch (e) {
        /* non-critical */
      }
    }, 60 * 1000);
    logger.info(
      "[Retention] Feature event buffer flush enqueued (60s interval)",
    );

    // Engagement analytics refresh: collect real engagement data from platform APIs
    // for all active campaigns every 8 hours (platform API rate-limit friendly)
    setInterval(
      async () => {
        try {
          const { advertisingDispatchService } = await import(
            "./services/advertisingDispatchService.js"
          );
          await onlyOneCopy("engagement", 8 * 60 * 60 * 1000, () => advertisingDispatchService?.collectAllActiveEngagement());
        } catch (e) {
          logger.warn("[Engagement] Refresh failed (non-fatal):", (e as any)?.message);
        }
      },
      8 * 60 * 60 * 1000,
    );
    logger.info(
      "[Engagement] Social engagement refresh cron started (8h interval)",
    );
  } catch (retentionErr) {
    const errMsg =
      retentionErr instanceof Error
        ? `${retentionErr?.message}\n${retentionErr?.stack}`
        : String(retentionErr);
    logger.warn("[Retention] Background services failed to start:\n" + errMsg);
  }
  }

  // JSON 404 handler for unmatched API routes (must be after all API routes)
  // This prevents the SPA fallback from returning HTML for missing API endpoints
  // Uses path-agnostic approach to respect multi-handler pipelines
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!res.headersSent && req.originalUrl.startsWith("/api/")) {
      return res.status(404).json({
        error: "Not found",
        message: `API endpoint ${req.originalUrl} does not exist`,
        status: 404,
      });
    }
    return next();
  });

  // SEO routes must be registered before global error handler so their errors are caught
  try {
    const seoRoutes = (await import("./routes/seo.js")).default;
    app.use(seoRoutes);
  } catch (e) {
    logger.warn(`⚠️ SEO routes not available: ${(e as any)?.message}`);
  }

  // ── Platform Subdomain Router ────────────────────────────────────────────────
  // Handles requests to {label}.<BASE_DOMAIN> — Max Booster's built-in
  // storefront subdomain system.  Each artist can claim e.g. beatsby.<BASE_DOMAIN>
  // and this middleware resolves the label → storefront slug and serves the SPA.
  //
  // Requires a wildcard DNS record at the registrar:
  //   *.<BASE_DOMAIN>  →  A/CNAME  →  this app's IP / deployed hostname
  //
  // API + asset paths are passed through so the full app still works on the subdomain.
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    try {
      const BASE = platformDomain();
      if (!BASE) return next();
      const host = req.hostname ?? "";

      // Only intercept true subdomains of the platform domain (not the root itself)
      if (host === BASE || !host?.endsWith(`.${BASE}`)) return next();

      // Let API calls, assets, and Vite HMR pass through unchanged
      const p = req.path;
      if (
        p?.startsWith("/api/") ||
        p?.startsWith("/assets/") ||
        p?.startsWith("/@") ||
        p?.startsWith("/node_modules/")
      )
        return next();

      const label = host
        .slice(0, -`.${BASE}`.length)
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, "");
      if (!label) return next();

      // Already on the /storefront/ path — SPA will render it, nothing to do
      if (p?.startsWith("/storefront/")) return next();

      const { db: sDb } = await import("./db.js");
      const { storefrontDomains: sDoms, storefronts: sStores } = await import(
        "@shared/schema"
      );
      const { eq, and } = await import("drizzle-orm");
      const fqdn = `${label}.${BASE}`;

      // 1. storefront_domains registry — any type (managed_subdomain, custom_domain, platform_subdomain)
      const { inArray } = await import("drizzle-orm");
      const [domRow] = await sDb
        .select({ slug: sStores.slug })
        .from(sDoms)
        .innerJoin(sStores, eq(sDoms?.storefrontId, sStores?.id))
        .where(
          and(
            eq(sDoms?.domain, fqdn),
            inArray(sDoms?.type, [
              "managed_subdomain",
              "custom_domain",
              "platform_subdomain",
            ]),
          ),
        )
        .limit(1);

      if (domRow?.slug) {
        return res.redirect(302, `/storefront/${domRow?.slug}`);
      }

      // 2. Claimed domains registry — try by domain name even without storefrontId,
      //    falling back to slug derived from subdomain label
      const { claimedDomains: cDoms } = await import("@shared/schema");
      const [claimRow] = await sDb
        .select({ slug: sStores.slug, storefrontId: cDoms.storefrontId })
        .from(cDoms)
        .leftJoin(sStores, eq(cDoms?.storefrontId, sStores?.id))
        .where(eq(cDoms?.domain, fqdn))
        .limit(1);

      if (claimRow?.slug) {
        return res.redirect(302, `/storefront/${claimRow?.slug}`);
      }

      // 3. Direct slug match (artist's slug == subdomain label)
      const [slugRow] = await sDb
        .select({ slug: sStores.slug })
        .from(sStores)
        .where(eq(sStores.slug, label))
        .limit(1);

      if (slugRow?.slug) {
        return res.redirect(302, `/storefront/${slugRow.slug}`);
      }

      // No match — fall through to SPA (will show not-found)
      return next();
    } catch (err) {
      logger.warn({ err }, "[subdomain] routing error");
      return next();
    }
  });

  // Storefront short-link: /s/:label → /storefront/:slug (backward compat)
  app.get(
    "/s/:label",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { db: sDb } = await import("./db.js");
        const { storefrontDomains: sDomains, storefronts: sStorefronts } =
          await import("@shared/schema");
        const { eq, and } = await import("drizzle-orm");
        const BASE = platformZone();
        const label = String(req.params.label)
          .toLowerCase()
          .replace(/[^a-z0-9-]/g, "");

        // 1. Check managed subdomain registry (e.g. b-lawz-music reserved via UI)
        const fqdn = `${label}.${BASE}`;
        const [domRow] = await sDb
          .select({ slug: sStorefronts.slug })
          .from(sDomains)
          .innerJoin(sStorefronts, eq(sDomains.storefrontId, sStorefronts.id))
          .where(
            and(
              eq(sDomains.domain, fqdn),
              eq(sDomains.type, "managed_subdomain"),
            ),
          )
          .limit(1);
        if (domRow?.slug) {
          return res.redirect(302, `/storefront/${domRow.slug}`);
        }

        // 2. Fall back to direct slug match (label == storefront slug)
        const [slugRow] = await sDb
          .select({ slug: sStorefronts.slug })
          .from(sStorefronts)
          .where(eq(sStorefronts.slug, label))
          .limit(1);
        if (slugRow?.slug) {
          return res.redirect(302, `/storefront/${slugRow.slug}`);
        }

        return next();
      } catch (err) {
        logger.warn({ err: err }, "[/s/:label] lookup error:");
        return next();
      }
    },
  );

  // MANDATORY global error handler (from safety module) - must be LAST middleware
  app.use(safetyErrorHandler);

  if (!developmentMode) {
    serveStatic(app);
  } else {
    if (!viteRuntime) {
      throw new Error("Vite runtime was not initialized in development mode.");
    }
    viteRuntime.registerSpaFallback(app);
  }
  // Real SPA handler is now registered — disable the boot-time fallback shim.
  _spaHandlerReady = true;
  logger.info("✅ [SPA] Vite/static handler ready — boot fallback deactivated");
  if (listensWhenReady()) await new Promise<void>((resolve, reject) => openPort(resolve, reject));
  announceWorkerReady();

  // Python AI microservice replaced by MaxCore (https://maxbooster.replit.app)

  // Server is already listening (early listen above). Kick off deferred init now.
  log(`all middleware and routes registered — kicking off autonomous systems`);
  if (recoveryTestMode) {
    logger.info("[RecoveryTest] Deferred automation and external services suppressed");
  } else {
  setImmediate(async () => {
    logger.info("");
    logger.info(
      "🤖 ═══════════════════════════════════════════════════════════",
    );
    logger.info("🤖 INITIALIZING AUTONOMOUS SYSTEMS (background)");
    logger.info(
      "🤖 ═══════════════════════════════════════════════════════════",
    );

    // 0-pre. Distributed cache — deferred so PDIM rate-limit retries don't
    // stall route registration.  Falls back to in-memory until connected.
    // Stagger the connect() across cluster workers so they don't all hammer
    // PDIM simultaneously at startup: worker N waits N × 1 500 ms before
    // connecting.  Worker 0 (BG) connects immediately; workers 1 and 2 wait
    // 1.5 s and 3 s respectively.  Total PDIM connection window ≤ 3 s instead
    // of all workers colliding in the same 200 ms window and triggering 429s.
    const _pdimWorkerDelay =
      parseInt(process.env.CLUSTER_WORKER_ID || "0", 10) * 1500;
    if (_pdimWorkerDelay > 0) {
      logger.info(
        `[DistributedCache] Staggering connect by ${_pdimWorkerDelay}ms (worker ${process.env.CLUSTER_WORKER_ID})`,
      );
      await new Promise((resolve) => setTimeout(resolve, _pdimWorkerDelay));
    }
    try {
      await distributedCache.connect();
      logger.info("✅ [DistributedCache] Connected (deferred)");
      // Start the API cache cross-pod invalidation poller now that PDIM is live.
      // The poller reads PDIM every 100 ms and evicts L1 entries when another pod
      // has signalled an invalidation — equivalent to pub/sub but using PDIM key-polling
      // (PDIM stubs PUBLISH/SUBSCRIBE as no-ops; see pdimClient.ts:1080-1084).
      try {
        const { apiCache: _ac } = await import("./middleware/apiCache.js");
        _ac.startPoller();
      } catch (pollerErr: unknown) {
        logger.warn(
          `⚠️ API cache invalidation poller failed to start: ${(pollerErr as Error).message}`,
        );
      }
    } catch (e) {
      logger.warn(
        `⚠️ Distributed cache connect failed (non-fatal, in-memory fallback active): ${(e as Error).message}`,
      );
    }

    // 0a. Stripe products — network call, not needed before first payment request
    try {
      const priceIds = await ensureStripeProductsAndPrices();
      logger.info("✅ Stripe products and prices initialized");
      logger.info(
        `   Monthly: ${priceIds.monthly} | Yearly: ${priceIds.yearly} | Lifetime: ${priceIds.lifetime}`,
      );
    } catch (e) {
      // The Stripe SDK message may contain credential fragments or request data.
      logger.warn("Stripe price initialization failed; see sanitized provider diagnostics");
    }

    // 0b. Admin account seeding — idempotent, safe to run after listen
    try {
      const { initializeAdmin } = await import("./init-admin.js");
      await initializeAdmin();
      logger.info("✅ Admin account initialized");
    } catch (e) {
      logger.warn(`❌ Failed to initialize admin: ${(e as Error).message}`);
    }

    // 0c. Onboarding task seeding
    try {
      const { onboardingService } = await import(
        "./services/onboardingService.js"
      );
      await onboardingService.seedDefaultTasks();
      await onboardingService.ensureAITasksExist();
    } catch (e) {
      logger.warn(`⚠️ Could not seed onboarding tasks: ${(e as Error).message}`);
    }

    // 0d. Hybrid Storage System (Replit hot + Pocket Dimension cold)
    try {
      const { hybridStorageService } = await import(
        "./services/hybridStorageService.js"
      );
      await hybridStorageService.initialize();
      logger.info(
        "✅ [Storage] Hybrid Storage initialized (Replit Object Storage + Pocket Dimension)",
      );

      // Auto-tiering runs on worker 0 only — it's a maintenance sweep that
      // reads/writes PDIM and does not need to run on every cluster worker.
      if (isBgWorker) {
        const autoTierInterval = 6 * 60 * 60 * 1000;
        setInterval(async () => {
          try {
            const result = await hybridStorageService?.runAutoTiering();
            if (result?.tieredDown > 0 || result?.tieredUp > 0) {
              logger.info(
                `[Storage] Auto-tiering: ${result?.tieredDown} files moved to cold, ${result?.tieredUp} promoted to hot`,
              );
            }
          } catch (e) {
            logger.warn(`[Storage] Auto-tiering error: ${(e as any)?.message}`);
          }
        }, autoTierInterval);
        logger.info(
          "✅ [Storage] Auto-tiering scheduler started (every 6 hours)",
        );
      }
    } catch (e) {
      logger.warn(`⚠️ [Storage] Hybrid Storage init: ${(e as any)?.message}`);
    }

    // 0e. Pocket Dimension Fabric (Distributed storage layer + Auto-cluster)
    try {
      const { initializeFabric, autoClusterManager } = await import(
        "./pocket-dimension/fabric/index.js"
      );
      await initializeFabric();
      logger.info("✅ [PocketFabric] Distributed fabric storage initialized");
      killSwitch?.registerSystem("pocket-fabric-autocluster" as any, {
        kill: () => autoClusterManager?.stop(),
        resume: () => autoClusterManager?.start(),
      });
    } catch (e) {
      logger.warn(`⚠️ [PocketFabric] Fabric init: ${(e as any)?.message}`);
    }

    // 1. Autonomous Service (Core)
    try {
      const mod = await import("./services/autonomousService.js");
      const svc = mod?.autonomousService;
      if (svc && typeof svc?.getStatus === "function") {
        // Only start autonomous operations on the background worker (worker 0).
        // All other workers serve HTTP only — running autonomous ops on every
        // worker multiplies PDIM load and MaxCoreAI calls by the worker count.
        if (isBgWorker) {
          if (typeof svc?.startAutonomousOperations === "function") {
            svc?.startAutonomousOperations();
          }
          logger.info(`✅ [Autonomy] Autonomous Service started on worker 0`);
        } else {
          logger.info(
            `[Autonomy] Worker ${clusterId} — autonomous ops handled by worker 0`,
          );
        }
        const status = svc?.getStatus();
        logger.info(
          `✅ [Autonomy] Autonomous Service initialized - Running: ${status?.isRunning}`,
        );
        killSwitch?.registerSystem("autonomous-service", {
          kill: () => {
            if (typeof svc?.stopAutonomousOperations === "function")
              svc?.stopAutonomousOperations();
          },
          resume: () => {
            if (
              isBgWorker &&
              typeof svc?.startAutonomousOperations === "function"
            )
              svc?.startAutonomousOperations();
          },
        });
      }
    } catch (e) {
      logger.warn(`⚠️ [Autonomy] Autonomous Service: ${(e as any)?.message}`);
    }

    // 2. Automation System
    try {
      const mod = await import("./automation-system.js");
      const AutomationSystemClass = mod?.AutomationSystem ?? mod?.default;
      if (
        AutomationSystemClass &&
        typeof AutomationSystemClass?.getInstance === "function"
      ) {
        const system = AutomationSystemClass?.getInstance();
        // Shutdown stops dispatch and drains in-flight workflow steps.
        readinessWorkerStops.push(() => system.shutdown());
        logger.info("✅ [Autonomy] Automation System initialized");
        killSwitch?.registerSystem("automation-system", {
          kill: () => {
            (system as unknown as Record<string, unknown>)._killSwitchPaused = true;
            logger.warn("[AutomationSystem] Paused by kill switch");
          },
          resume: () => {
            (system as unknown as Record<string, unknown>)._killSwitchPaused = false;
            logger.info("[AutomationSystem] Resumed");
          },
        });
      }
    } catch (e) {
      logger.warn(`⚠️ [Autonomy] Automation System: ${(e as any)?.message}`);
    }

    // 3. Autonomous Updates Orchestrator
    try {
      const mod = await import("./autonomous-updates.js");
      const orchestrator = mod.autonomousUpdates;
      killSwitch?.registerSystem("autonomous-updates", {
        kill: () => {
          orchestrator
            .stop()
            .catch((err) =>
              logger.error({ err }, "[Autonomy] Autonomous updates did not stop"),
            );
        },
        resume: () => {
          if (!isBgWorker) return;
          orchestrator
            .start()
            .catch((err) =>
              logger.error({ err }, "[Autonomy] Autonomous updates did not resume"),
            );
        },
      });
      // One owner: the cycle writes shared state, so only worker 0 runs it.
      if (isBgWorker) {
        const { state, reason } = await orchestrator.start();
        if (state === "running")
          logger.info("✅ [Autonomy] Autonomous updates running every hour");
        else logger.warn(`⚠️ [Autonomy] Autonomous updates ${state}: ${reason}`);
      }
    } catch (e) {
      logger.warn(`⚠️ [Autonomy] Autonomous Updates: ${(e as any)?.message}`);
    }

    // 4-9. Other autonomous modules — load in parallel then register with kill switch
    const parallelMods = await Promise.allSettled([
      import("./autonomous-autopilot.js"),
      import("./autopilot-engine.js"),
      import("./services/autoPostingService.js"),
      import("./services/autoPostingServiceV2.js"),
      import("./services/autoPostGenerator.js"),
      import("./services/autopilotPublisher.js"),
    ]);

    // 4. Autonomous Autopilot
    if (parallelMods[0].status === "fulfilled") {
      const mod = (
        parallelMods[0] as PromiseFulfilledResult<Record<string, unknown>>
      ).value;
      if (mod?.autonomousAutopilot) {
        logger.info("✅ [Autonomy] Autonomous Autopilot loaded");
        killSwitch?.registerSystem("autonomous-autopilot", {
          kill: () => {
            if (
              typeof (mod?.autonomousAutopilot as any)?.stopAutonomousMode === "function"
            )
              (mod?.autonomousAutopilot as any).stopAutonomousMode();
          },
          resume: () => {
            logger.info(
              "[AutonomousAutopilot] Kill switch released — restart per-user as needed",
            );
          },
        });
      }
    } else
      logger.warn(
        `⚠️ [Autonomy] Autonomous Autopilot: ${((parallelMods[0] as PromiseRejectedResult).reason as Error)?.message}`,
      );

    // 5. Autopilot Engine
    if (parallelMods[1].status === "fulfilled") {
      const mod = (
        parallelMods[1] as PromiseFulfilledResult<Record<string, unknown>>
      ).value;
      const engine: { start?: () => void; stop?: () => void } | null =
        (mod?.autopilotEngine as
          | { start?: () => void; stop?: () => void }
          | undefined) ??
        (mod?.AutopilotEngine
          ? new (mod.AutopilotEngine as new () => {
              start?: () => void;
              stop?: () => void;
            })()
          : null);
      if (engine) {
        logger.info("✅ [Autonomy] Autopilot Engine loaded");
        killSwitch?.registerSystem("autopilot-engine", {
          kill: () => {
            if (typeof engine?.stop === "function") engine?.stop();
          },
          resume: () => {
            if (typeof engine?.start === "function") engine?.start();
          },
        });
      }
    } else
      logger.warn(
        `⚠️ [Autonomy] Autopilot Engine: ${((parallelMods[1] as PromiseRejectedResult).reason as Error)?.message}`,
      );

    // 6. Auto-Posting Service V1
    if (parallelMods[2].status === "fulfilled") {
      const mod = (
        parallelMods[2] as PromiseFulfilledResult<Record<string, unknown>>
      ).value;
      if (mod?.autoPostingService) {
        logger.info("✅ [Autonomy] Auto-Posting Service V1 initialized");
        killSwitch?.registerSystem("auto-posting-v1", {
          kill: () => {
            if (typeof (mod?.autoPostingService as any)?.pause === "function")
              (mod?.autoPostingService as any).pause();
          },
          resume: () => {
            if (typeof (mod?.autoPostingService as any)?.resume === "function")
              (mod?.autoPostingService as any).resume();
          },
        });
      }
    } else
      logger.warn(
        `⚠️ [Autonomy] Auto-Posting V1: ${((parallelMods[2] as PromiseRejectedResult).reason as Error)?.message}`,
      );

    // 7. Auto-Posting Service V2
    if (parallelMods[3].status === "fulfilled") {
      const mod = (
        parallelMods[3] as PromiseFulfilledResult<Record<string, unknown>>
      ).value;
      if (mod?.autoPostingServiceV2) {
        logger.info("✅ [Autonomy] Auto-Posting Service V2 initialized");
        killSwitch?.registerSystem("auto-posting-v2", {
          kill: () => {
            if (typeof (mod?.autoPostingServiceV2 as any)?.pause === "function")
              (mod?.autoPostingServiceV2 as any).pause();
          },
          resume: () => {
            if (typeof (mod?.autoPostingServiceV2 as any)?.resume === "function")
              (mod?.autoPostingServiceV2 as any).resume();
          },
        });
      }
    } else
      logger.warn(
        `⚠️ [Autonomy] Auto-Posting V2: ${((parallelMods[3] as PromiseRejectedResult).reason as Error)?.message}`,
      );

    // 8. Auto Post Generator (stateless — no running loop; kill switch flag surfaced via log)
    if (parallelMods[4].status === "fulfilled") {
      const mod = (
        parallelMods[4] as PromiseFulfilledResult<Record<string, unknown>>
      ).value;
      if (mod?.autoPostGenerator) {
        logger.info("✅ [Autonomy] Auto Post Generator initialized");
        killSwitch?.registerSystem("auto-post-generator", {
          kill: () => {
            (mod.autoPostGenerator as Record<string, unknown>)._killed = true;
            logger.warn("[AutoPostGenerator] Paused by kill switch");
          },
          resume: () => {
            (mod.autoPostGenerator as Record<string, unknown>)._killed = false;
            logger.info("[AutoPostGenerator] Resumed");
          },
        });
      }
    } else
      logger.warn(
        `⚠️ [Autonomy] Auto Post Generator: ${((parallelMods[4] as PromiseRejectedResult).reason as Error)?.message}`,
      );

    // 9. Autopilot Publisher
    if (parallelMods[5].status === "fulfilled") {
      const mod = (
        parallelMods[5] as PromiseFulfilledResult<Record<string, unknown>>
      ).value;
      if (mod?.autopilotPublisher) {
        logger.info("✅ [Autonomy] Autopilot Publisher initialized");
        killSwitch?.registerSystem("autopilot-publisher", {
          kill: () => {
            if (typeof (mod?.autopilotPublisher as any)?.stopScheduler === "function")
              (mod?.autopilotPublisher as any).stopScheduler();
          },
          resume: () => {
            if (typeof (mod?.autopilotPublisher as any)?.startScheduler === "function")
              (mod?.autopilotPublisher as any).startScheduler();
          },
        });
      }
    } else
      logger.warn(
        `⚠️ [Autonomy] Autopilot Publisher: ${((parallelMods[5] as PromiseRejectedResult).reason as Error)?.message}`,
      );

    logger.info(
      "🤖 ═══════════════════════════════════════════════════════════",
    );
    logger.info("🤖 AUTONOMOUS SYSTEMS READY");

    // A socket has one owner. The supervised node already serves this zone
    // when configured on the same port; never race a second nameserver for it.
    const supervisedDnsOwnsPort = process.env.DNS_NODE_LOCAL === "1" &&
      runtimePorts.dnsNodeLocal === runtimePorts.dnsAuthority;
    if (supervisedDnsOwnsPort) {
      logger.info("[DNS] Authoritative listener owned by the supervised local DNS node");
    } else if (isBgWorker) {
      void import("./services/dnsServer.js")
        .then(({ startDNSServer }) => startDNSServer())
        .catch((err) => logger.error({ err }, "[DNS] Failed to start authoritative listener"));
    } else {
      logger.info(`[DNS] Listener owned by worker 0 on port ${runtimePorts.dnsAuthority}`);
    }

    // MaxCore feedback/state transport runs on worker 0 only. MaxCore owns its
    // model lifecycle; app startup must not launch model training.
    if (isBgWorker) {
      import("./services/maxcoreSync.js")
        .then(({ initMaxCoreSync }) => {
          initMaxCoreSync().catch((e) =>
            logger.warn("[MaxCoreSync] Init error:", e?.message),
          );
        })
        .catch(() => {});
    } else {
      logger.info(
        `[MaxCoreSync] Worker ${clusterId} — feedback/state transport handled by worker 0`,
      );
    }

    // Neon keepalive: pool idleTimeoutMillis=60s, keepalive pings every 25s so
    // connections are refreshed well before the idle timeout fires.  Without this,
    // the 10s default idleTimeout caused connections to die between 30s pings,
    // producing a 5000+ms reconnect spike on the next background-job query.
    // Both primary and replica pools are kept alive.
    try {
      const { pool: _keepPool, replicaPool: _replicaKeepPool } = await import(
        "./db.js"
      );
      const keepalive = setInterval(() => {
        _keepPool?.query("SELECT 1").catch(() => {});
        if (_replicaKeepPool)
          _replicaKeepPool?.query("SELECT 1").catch(() => {});
      }, 25_000);
      keepalive?.unref();
      logger.info(
        "[DB] Keepalive started — pinging primary + replica every 25s to prevent Neon cold-start latency",
      );
    } catch {
      // Non-fatal — server continues without keepalive
    }

    logger.info(
      "🤖 ═══════════════════════════════════════════════════════════",
    );
  });
  }
})().catch((error) => {
  console.error("FATAL: Server startup failed:", error);
  logger.warn({ err: error }, "FATAL: Server startup failed");
  process.exit(1);
});

// Graceful shutdown — stops accepting new connections, drains in-flight requests,
// then closes the DB pool. Hard-exits after 10 s so autoscale SIGKILL is never needed.
// Guard against concurrent invocations (multiple signal handlers can fire at once).
let _shutdownInProgress = false;

async function gracefulShutdown(signal: string, exitCode = 0): Promise<void> {
  if (_shutdownInProgress) return;
  _shutdownInProgress = true;

  logger.info(`[Shutdown] Received ${signal}, starting graceful shutdown...`);

  // Hard deadline: the platform sends SIGKILL at ~30 s and the cluster primary
  // leaves after 25 s, so a worker must be gone before either of them.
  const hardExit = setTimeout(() => {
    logger.warn("[Shutdown] Hard timeout reached — forcing exit");
    process.exit(exitCode);
  }, process.env.CLUSTER_WORKER_ID === undefined ? 25_000 : 20_000);
  hardExit?.unref(); // do not keep the event loop alive just for this timer

  // Stop scheduling immediately and drain claimed catalog/fan work before DB close.
  const workerDrain = Promise.allSettled(readinessWorkerStops.splice(0).map(stop => Promise.resolve().then(stop)));

  try {
    // 1. Stop accepting new HTTP connections so the load balancer re-routes immediately.
    announceWorkerClosing();
    // Live-update streams and sockets never end by themselves; after 5 s they are
    // cut, so the steps below (queues, store, database) still get their time.
    await Promise.race([
      new Promise<void>((resolve) => httpServer?.close(() => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
    ]);
    httpServer?.closeAllConnections();
    logger.info("[Shutdown] HTTP server closed");
  } catch (err) {
    logger.warn({ err: err }, "[Shutdown] Error closing HTTP server:");
  }
  for (const outcome of await workerDrain) {
    if (outcome.status === "rejected") {
      logger.error({ err: outcome.reason }, "[Shutdown] Readiness worker drain failed");
    }
  }

  try {
    // 2. Close BullMQ workers — waits for the current job to finish then stops.
    //    Import is dynamic so this file compiles even if workers module is absent.
    const { shutdownWorkers } = await import("./workers/index.js");
    await Promise.race([
      shutdownWorkers(),
      new Promise<void>((_, rej) =>
        setTimeout(() => rej(new Error("BullMQ drain timeout")), 10_000),
      ),
    ]);
    logger.info("[Shutdown] BullMQ workers drained");
  } catch (err) {
    logger.warn("[Shutdown] BullMQ drain error (non-fatal):", (err as any)?.message);
  }

  try {
    // 3. Flush any debounced autopilot-coordinator PDIM persists so the last
    //    ≤ debounce-window of queue/insight mutations isn't lost on shutdown.
    const { autopilotCoordinatorService } = await import(
      "./services/autopilotCoordinatorService.js"
    );
    await Promise.race([
      autopilotCoordinatorService.flushPendingPersists(),
      new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
    ]);
    logger.info("[Shutdown] Autopilot coordinator persists flushed");
  } catch {
    /* non-critical */
  }

  try {
    // Stop the local MaxCore subsystem child (its own handler stops Python).
    const { stopMaxcoreLocal } = await import("./services/maxcoreLocalSupervisor.js");
    stopMaxcoreLocal();
    logger.info("[Shutdown] Local MaxCore subsystem stopped");
  } catch {
    /* non-critical */
  }

  try {
    // Stop the internal-only dns-node child, if it was started.
    const { stopDnsNodeLocal } = await import("./services/dnsNodeLocalSupervisor.js");
    stopDnsNodeLocal();
    logger.info("[Shutdown] Local dns-node subsystem stopped");
  } catch {
    /* non-critical */
  }

  try {
    // Stop the authenticated, loopback-only DNS API child.
    const { stopDnsApi } = await import("./services/dnsApiSupervisor.js");
    stopDnsApi();
    logger.info("[Shutdown] DNS API subsystem stopped");
  } catch {
    /* non-critical */
  }

  try {
    // 4. Stop the built-in DNS server.
    const { stopDNSServer } = await import("./services/dnsServer.js");
    await stopDNSServer();
  } catch {
    /* non-critical */
  }

  try {
    // Close the native mediasoup worker before the database pool and process exit.
    const { collaborationMediaPlane } = await import(
      "./services/collaborationMediaPlane.js"
    );
    await collaborationMediaPlane.shutdown();
    logger.info("[Shutdown] Collaboration media worker stopped");
  } catch (err) {
    logger.warn({ err }, "[Shutdown] Collaboration media cleanup failed");
  }

  try {
    // 4. Stop the platform auto-fixer probe loop.
    const { platformAutoFixer } = await import(
      "./services/platformAutoFixer.js"
    );
    (platformAutoFixer as { stop?: () => void }).stop?.();
    logger.info("[Shutdown] PlatformAutoFixer stopped");
  } catch {
    /* non-critical */
  }

  try {
    // All PDIM consumers are drained now. Close its listener and release the
    // bucket lease before the process exits, so the next owner need not wait
    // for lease expiry.
    await stopLocalPdimServer();
    logger.info("[Shutdown] Local PDIM owner stopped");
  } catch (err) {
    logger.error(
      { errorType: err instanceof Error ? err.name : "unknown" },
      "[Shutdown] Local PDIM owner release failed",
    );
    exitCode = 1;
  }

  try {
    // 4. Close the database pool so in-flight queries complete before the process exits.
    const { pool } = await import("./db.js");
    await pool.end();
    logger.info("[Shutdown] Database pool closed");
  } catch (err) {
    logger.warn({ err: err }, "[Shutdown] Error closing DB pool:");
  }

  clearTimeout(hardExit);
  process.exit(exitCode);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM", 0));
process.on("SIGINT", () => gracefulShutdown("SIGINT", 0));

const uncaughtExceptions: number[] = [];
process.on("uncaughtException", (error: Error) => {
  // EPIPE/ECONNRESET/ECONNABORTED are non-fatal stream/pipe errors (e.g. FFmpeg exits mid-render)
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "EPIPE" || code === "ECONNRESET" || code === "ECONNABORTED")
    return;
  const eMsg = error.message ?? "";
  // PDIM 500/502 during cold-start: the circuit breaker slow-lane already
  // handles these — no additional log or shutdown needed.
  if (/PDIM HTTP 5/i.test(eMsg)) return;
  // Truncate to first line so pino-pretty doesn't emit bare multi-line stack
  // traces that appear without timestamp prefixes in the workflow logs.
  const summary = eMsg?.split("\n")[0] ?? eMsg;
  // The state is unknown after this, so this process has to go. In a cluster the
  // primary starts a replacement first and customers notice nothing. A process
  // that keeps throwing cannot wait for that.
  uncaughtExceptions.push(Date.now());
  const recent = uncaughtExceptions.filter((at) => at > Date.now() - 60_000).length;
  if (recent <= 3 && requestReplacement(summary)) {
    logger.error({ errMsg: summary }, "[Process] Uncaught exception — a replacement is being started");
    return;
  }
  logger.error({ errMsg: summary }, "[Process] Uncaught exception — shutting down");
  gracefulShutdown("uncaughtException", 1);
});

process.on("unhandledRejection", (reason: unknown) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  const code = (reason as NodeJS.ErrnoException)?.code;

  // Non-fatal: known transient errors that the ChainFixer / circuit breaker
  // handle automatically.  Suppress them so they do not trigger a restart.
  const isNonFatal =
    (code && ["EPIPE", "ECONNRESET", "ECONNABORTED"].includes(code)) ||
    /EPIPE|ECONNRESET|ECONNABORTED|ECONNREFUSED|AbortError|fetch failed|Failed to fetch|Command timed out|Connection is closed|\[PDIM\] Circuit OPEN|\[LuaExecutor\] script timeout|\[LuaExecutor\] Wait queue saturated|erroredJobIds|PDIM.*Circuit|script timeout exceeded|PDIM HTTP 5/i?.test(
      err?.message,
    );

  if (isNonFatal) return; // instrument?.ts already logs as warn

  // One piece of background work failed and nobody handled it. The rest of the
  // process is intact, so it keeps serving: ending it would log every customer
  // out of their work for one missing catch. It is an error to be fixed, and
  // server/instrument.ts reports it.
  logger.error({ err }, "[Process] Unhandled promise rejection — still serving");
});
