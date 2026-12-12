/**
 * Internal Proxy Routes
 *
 * Exposes internal sidecar services (Python AI, etc.) through the main
 * application port (PORT) so the entire stack is reachable on one port.
 *
 * Security: requests must carry the BOOSTERSTATE_SECRET as a Bearer token.
 * This stops external callers from using the proxy — only in-process server
 * code (which reads the same env var) can call these routes.
 */
import { Router, Request, Response } from "express";
import { timingSafeEqual } from "node:crypto";
import { logger } from "../logger.js";
import { loopbackUrl, runtimePorts } from "../config/ports.js";

const AI_SERVICE_TARGET = loopbackUrl(runtimePorts.legacyPythonAi);
const INTERNAL_SECRET = process.env.BOOSTERSTATE_SECRET || "";

function checkInternalSecret(req: Request, res: Response): boolean {
  const auth = req.headers["authorization"];
  const provided = auth?.startsWith("Bearer ") ? auth?.slice(7) : "";
  if (!INTERNAL_SECRET || provided !== INTERNAL_SECRET) {
    res.status(401).json({ error: "Unauthorized" });
    return false;
  }
  return true;
}

// Short timeout for health/probe requests — avoids 15 s stall on every health poll.
const HEALTH_PROBE_TIMEOUT_MS = 2_000;
// Full timeout for normal inference/data requests.
const PROXY_TIMEOUT_MS = 15_000;

async function proxyTo(
  target: string,
  req: Request,
  res: Response,
  label: string,
): Promise<void> {
  const isHealthProbe =
    req.path === "/health" || req.path === "/ping" || req.path === "/ready";
  const timeoutMs = isHealthProbe ? HEALTH_PROBE_TIMEOUT_MS : PROXY_TIMEOUT_MS;

  const qs = Object.keys(req.query).length
    ? "?" + new URLSearchParams(req.query as Record<string, string>).toString()
    : "";
  const url = `${target}${req.path}${qs}`;
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const opts: RequestInit = {
      method: req.method,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (req.method !== "GET" && req.method !== "HEAD") {
      opts.body = JSON.stringify(req.body);
    }
    const upstream = await fetch(url, opts);
    const ct = upstream?.headers.get("content-type") || "application/json";
    res.status(upstream?.status).setHeader("Content-Type", ct);
    if (ct?.includes("application/json")) {
      res.json(await upstream?.json());
    } else {
      res.send(await upstream?.text());
    }
  } catch (err) {
    // Health probes must report their real status. A 200 here would tell any
    // status-code-only consumer (load balancer, uptime monitor) that the
    // sidecar is fine when it is actually unreachable. The JSON body still
    // carries the descriptive "degraded" detail for consumers that inspect it.
    if (isHealthProbe) {
      logger.debug(
        `[${label}] sidecar unreachable on health probe — reporting unavailable`,
      );
      res
        .status(503)
        .json({ status: "degraded", available: false, service: label });
      return;
    }
    logger.debug(`[${label}] proxy → ${url} failed: ${(err as Error).message}`);
    res.status(503).json({ error: `${label} unavailable` });
  }
}

export const aiServiceProxyRouter = Router();

aiServiceProxyRouter?.use((req: Request, res: Response) => {
  if (!checkInternalSecret(req, res)) return;
  proxyTo(AI_SERVICE_TARGET, req, res, "PythonAI");
});

const BOOSTERSTATE_TARGET = loopbackUrl(runtimePorts.boosterState);

export const boosterstateProxyRouter = Router();

boosterstateProxyRouter?.use((req: Request, res: Response) => {
  if (!checkInternalSecret(req, res)) return;
  proxyTo(BOOSTERSTATE_TARGET, req, res, "Boosterstate");
});

// ── Public bodies for the loopback-only MaxCore and PDIM services ────────────
// These routes make the services reachable on the application's own URL. They
// are authenticated with the private channel token, and every target path is
// fixed: these are not open proxies. In-process callers still use loopback.

type ProxyValidation = { status: number; error: string } | null;

interface PrivateProxyOptions {
  target: string;
  timeoutMs: number;
  label: string;
  validate: (req: Request) => ProxyValidation;
}

function privateChannelToken(): string {
  return process.env.PDIM_LOCAL_CHANNEL_TOKEN || "";
}

function hasPrivateChannel(req: Request): boolean {
  const expected = privateChannelToken();
  const header = req.headers.authorization;
  if (!expected || !header || !header.startsWith("Bearer ")) return false;
  const provided = header.slice("Bearer ".length);
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function requestPath(req: Request): string {
  try {
    return new URL(req.url, "http://internal.invalid").pathname;
  } catch {
    return "";
  }
}

function upstreamHeaders(req: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  const allowed = [
    "authorization",
    "content-type",
    "accept",
    "x-maxcore-user-id",
    "x-request-id",
    "x-correlation-id",
  ];
  for (const name of allowed) {
    const value = req.headers[name];
    if (typeof value === "string" && value) headers[name] = value;
  }
  if (!headers["content-type"]) headers["content-type"] = "application/json";
  return headers;
}

function requestBody(req: Request): string | undefined {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  if (Buffer.isBuffer(req.body)) return req.body.toString("utf8");
  if (typeof req.body === "string") return req.body;
  return JSON.stringify(req.body ?? {});
}

async function proxyPrivate(
  opts: PrivateProxyOptions,
  req: Request,
  res: Response,
): Promise<void> {
  if (!hasPrivateChannel(req)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const invalid = opts.validate(req);
  if (invalid) {
    res.status(invalid.status).json({ error: invalid.error });
    return;
  }

  const target = opts.target.replace(/\/+$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    const upstream = await fetch(`${target}${req.url}`, {
      method: req.method,
      headers: upstreamHeaders(req),
      body: requestBody(req),
      signal: controller.signal,
      redirect: "manual",
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    res.status(upstream.status);
    for (const name of [
      "content-type",
      "content-disposition",
      "cache-control",
      "etag",
      "last-modified",
      "x-request-id",
    ]) {
      const value = upstream.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    res.end(body);
  } catch (error) {
    const timedOut = controller.signal.aborted;
    logger.debug(
      `[${opts.label}] public proxy failed: ${(error as Error).message}`,
    );
    res
      .status(timedOut ? 504 : 502)
      .json({ error: timedOut ? `${opts.label} timed out` : `${opts.label} unavailable` });
  } finally {
    clearTimeout(timer);
  }
}

export function createPrivateProxyRouter(opts: PrivateProxyOptions): Router {
  const router = Router();
  router.use((req: Request, res: Response) => {
    void proxyPrivate(opts, req, res);
  });
  return router;
}

export function validateMaxcoreProxyRequest(req: Request): ProxyValidation {
  let path: string;
  try {
    path = decodeURIComponent(requestPath(req));
  } catch {
    return { status: 400, error: "Invalid path" };
  }
  if (
    !path.startsWith("/api/") ||
    path.includes("..") ||
    path.includes("\0")
  ) {
    return { status: 404, error: "Not found" };
  }
  return null;
}

export function validatePdimProxyRequest(req: Request): ProxyValidation {
  if (req.method !== "POST") {
    return { status: 405, error: "Method not allowed" };
  }
  if (requestPath(req) !== "/api/redis/instances/local/exec") {
    return { status: 404, error: "Not found" };
  }
  if (req.url.includes("?")) {
    return { status: 400, error: "Query parameters are not supported" };
  }
  return null;
}

export const maxcoreInternalProxyRouter = createPrivateProxyRouter({
  target: loopbackUrl(runtimePorts.maxcoreApi),
  timeoutMs: 120_000,
  label: "MaxCore",
  validate: validateMaxcoreProxyRequest,
});

export const pdimInternalProxyRouter = createPrivateProxyRouter({
  target: loopbackUrl(runtimePorts.localPdim),
  timeoutMs: 120_000,
  label: "PDIM",
  validate: validatePdimProxyRequest,
});
