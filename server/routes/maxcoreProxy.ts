/*
 * MaxCore Proxy Routes
 * --------------------
 * Exposes the internal MaxCore (Python AI subsystem) endpoint surface through the
 * Node/Express `/api/*` layer so the frontend never has to talk to MaxCore
 * directly (avoids CORS, hides the MaxCore key, and lets us inject the
 * authenticated user id).
 *
 * Every route here forwards method + path + query + body to
 * the supervised local MaxCore origin using generation Bearer auth by default
 * and X-Admin-Key only on explicitly administrative paths.
 * validates X-API-Key / X-Admin-Key schemes first and 401s the whole request
 * if either is present (see replit.md + .agents/memory/maxcore-auth-header.md).
 *
 * Response handling is content-type aware: JSON is parsed and re-sent, binary
 * media (image/video/audio/octet-stream) is streamed straight through so
 * downloads and previews work.
 */

import {
  Router,
  json,
  type Request,
  type Response as ExpressResponse,
} from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createHash, timingSafeEqual } from "node:crypto";
import { validateGeneratedArtifact } from "../services/generatedArtifactValidation.js";
import { requireAdmin, requireAuthOnly } from "../middleware/auth.js";
import { logger } from "../logger.js";
import {
  prepareGenerationAwareness,
  usesGenerationAwareness,
} from "../services/generationAwareness.js";
import { MaxCoreControlError } from "../services/maxcoreControlTransport.js";
import { sendThroughRestart } from "../lib/maxcoreRestart.js";
import { applyMaxcoreGenerationLimits } from "../services/maxcoreGenerationLimits.js";
import { plannedGenerationDeadlineMs } from "../../external/maxcore/artifacts/api-server/src/config/planned-generation-policy.js";
import {
  absolutizeMaxcoreMediaUrls,
  getMaxcoreAdminHeaders,
  getMaxcoreGenerationHeaders,
  getMaxcoreOrigin,
  isAllowedMaxcoreMediaPath,
} from "../services/maxcoreConnector.js";
import type { GenerationIntake } from "../services/generationLearningCapture.js";

const router = Router();

// Existing application authorization and transport credentials remain unchanged.
router.get("/api/awareness/unified/status", requireAuthOnly, proxyToMaxCore);
router.get("/api/awareness/unified/ready", requireAuthOnly, proxyToMaxCore);
router.get("/api/generation/capabilities", requireAuthOnly, proxyToMaxCore);
router.get("/api/admin/maxcore/health", requireAdmin, proxyToMaxCore);
router.get("/api/admin/maxcore/readiness", requireAdmin, proxyToMaxCore);
router.get("/api/admin/maxcore/warm/status", requireAdmin, proxyToMaxCore);
router.get(
  "/api/awareness/unified/admin/source-status",
  requireAdmin,
  proxyToMaxCore,
);
router.post(
  "/api/awareness/unified/admin/source-review",
  requireAdmin,
  proxyToMaxCore,
);
// Operator recovery for a failed or stale scan. This performs bounded network
// I/O, so it must not inherit the 4 s control-plane deadline.
router.post(
  "/api/awareness/unified/admin/refresh",
  requireAdmin,
  proxyToMaxCore,
);
router.post("/api/awareness/unified/context", requireAuthOnly, proxyToMaxCore);
router.post("/api/awareness/unified/profile-discover", requireAuthOnly, proxyToMaxCore);

export function isPrivateArtifactPeer(req: Request): boolean {
  const secret = process.env.PDIM_LOCAL_CHANNEL_TOKEN;
  const supplied = req.get("authorization") || "";
  const expected = secret ? `Bearer ${secret}` : "";
  return !!expected && Buffer.byteLength(supplied) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

// Only the inherited private peer credential can assert an originating owner.
// Session authentication and public generation/admin keys are NOT accepted.
export async function commitGeneratedArtifactHandler(req: Request, res: ExpressResponse) {
  if (!isPrivateArtifactPeer(req)) {
    res.status(401).json({ error: "Private peer authentication required" });
    return;
  }
  try {
    const { owner_id, job_id, filename, content_type, kind, data_base64, metadata = {} } = req.body;
    if (![owner_id, job_id, filename, content_type, data_base64].every(v => typeof v === "string" && v) ||
        !/^[a-zA-Z0-9._-]+$/.test(filename) || filename === "." || filename === ".." ||
        !/^[a-zA-Z0-9_-]+$/.test(owner_id) ||
        data_base64.length > 140 * 1024 * 1024 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(data_base64) ||
        !metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
        !content_type.startsWith(`${kind}/`)) {
      res.status(400).json({ error: "Invalid generated artifact payload" });
      return;
    }
    const bytes = Buffer.from(data_base64, "base64");
    if (bytes.length > 100 * 1024 * 1024) {
      res.status(413).json({ error: "Generated artifact exceeds 100 MB" });
      return;
    }
    const actual = await validateGeneratedArtifact(bytes, kind);
    const { storageService } = await import("../services/storageService.js");
    const result = await storageService.commitGeneratedArtifact(
      bytes, owner_id, job_id, filename, content_type, { ...metadata, ...actual, kind });
    res.json(result);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : "Artifact commit failed" });
  }
}
router.post("/api/internal/generated-artifacts/commit", commitGeneratedArtifactHandler);

// Mount BEFORE the global 1 MB JSON parser and browser-session CSRF middleware.
// Peer authentication runs before accepting a large body; this is not a session
// auth exemption and cannot be authorized by any public user/admin credential.
export const generatedArtifactRouter = Router();
generatedArtifactRouter.post("/api/internal/generated-artifacts/commit",
  (req, res, next) => {
    if (!isPrivateArtifactPeer(req)) {
      res.status(401).json({ error: "Private peer authentication required" });
      return;
    }
    next();
  }, json({ limit: "140mb" }), commitGeneratedArtifactHandler);

// Imported MaxCore source documents this as an administrative API-key scope.
// It is routed separately below so application-level admin authorization is
// required before Max Booster supplies that trusted credential upstream.
const ADMIN_PATH_SUFFIXES = [
  "/awareness/unified/admin/source-status",
  "/awareness/unified/admin/source-review",
  "/awareness/unified/admin/refresh",
  "/training/live/status",
  "/training/fast/start",
  "/training/fast/stop",
  "/training/candidates/internal",
  "/platform/model/reload",
  "/training/start",
  "/training/stop",
  "/training/schedule",
  "/training/continuous/start",
  "/training/continuous/stop",
  "/training/puller/pull",
  "/training/puller/start",
  "/training/puller/stop",
  "/training/start-from-storage",
  // Leading what the film stock fetches, and registering trained studio models.
  "/awareness/stock/admin/lead",
  "/studio/models/admin/register",
  "/studio/models/admin/",
];

const ADMIN_MAXCORE_ENDPOINT_ALIASES: Record<string, string> = {
  "/api/admin/maxcore/health": "/healthz",
  "/api/admin/maxcore/readiness": "/api/system/readiness",
  "/api/admin/maxcore/warm/status": "/api/warm/status",
};

const DEFAULT_PROXY_TIMEOUT_MS = 120_000;
const CONTROL_TIMEOUT_MS = 4_000;
// The capability document enumerates every renderer and its limits; MaxCore
// rebuilds it from live runtime state and can take tens of seconds on a cold
// subsystem. A 4 s control-plane deadline made every first read return 504.
const CAPABILITIES_TIMEOUT_MS = 30_000;
const ADMIN_REFRESH_PATH = "/api/awareness/unified/admin/refresh";
const ADMIN_REFRESH_TIMEOUT_MS = 60_000;
const ACCOUNT_ANALYTICS_TIMEOUT_MS = 10_000;
const MEDIA_HEADERS_TIMEOUT_MS = 30_000;
const MEDIA_BODY_TIMEOUT_MS = 600_000;
const BINARY_PREFIXES = ["image/", "video/", "audio/", "application/octet-stream"];
const CONTROL_PATHS = new Set([
  "/api/awareness/unified/status",
  "/api/awareness/unified/ready",
  "/api/awareness/unified/context",
  "/api/awareness/unified/profile-discover",
  "/api/awareness/unified/admin/source-status",
  "/api/awareness/unified/admin/source-review",
  "/api/awareness/unified/admin/refresh",
  "/api/generation/capabilities",
  "/api/admin/maxcore/health",
  "/api/admin/maxcore/readiness",
  "/api/admin/maxcore/warm/status",
  "/api/models/social/state",
  "/api/models/advertising/state",
  "/api/models/content/state",
  "/api/models/engagement/state",
]);
const ACCOUNT_ANALYTICS_PATHS = new Set([
  "/api/analytics/capability",
  "/api/analytics/predict",
  "/api/analytics/insights",
]);
const GENERATION_PATH_ALIASES: Record<string, string> = {
  "/api/generate/video": "/api/video/generate-ai",
};

type MaxcoreProxyTimeouts = {
  headersTimeoutMs: number;
  totalTimeoutMs: number;
};

export function maxcoreProxyTimeouts(
  path: string,
  body?: unknown,
): MaxcoreProxyTimeouts {
  if (path === ADMIN_REFRESH_PATH) {
    return {
      headersTimeoutMs: ADMIN_REFRESH_TIMEOUT_MS,
      totalTimeoutMs: ADMIN_REFRESH_TIMEOUT_MS,
    };
  }
  if (path === "/api/generation/capabilities") {
    return {
      headersTimeoutMs: CAPABILITIES_TIMEOUT_MS,
      totalTimeoutMs: CAPABILITIES_TIMEOUT_MS,
    };
  }
  if (CONTROL_PATHS.has(path)) {
    return {
      headersTimeoutMs: CONTROL_TIMEOUT_MS,
      totalTimeoutMs: CONTROL_TIMEOUT_MS,
    };
  }
  if (ACCOUNT_ANALYTICS_PATHS.has(path)) {
    return {
      headersTimeoutMs: ACCOUNT_ANALYTICS_TIMEOUT_MS,
      totalTimeoutMs: ACCOUNT_ANALYTICS_TIMEOUT_MS,
    };
  }
  if (path === "/api/audio/upload") {
    return {
      headersTimeoutMs: DEFAULT_PROXY_TIMEOUT_MS,
      totalTimeoutMs: DEFAULT_PROXY_TIMEOUT_MS,
    };
  }
  if (
    path.startsWith("/api/maxcore-media/") ||
    /^\/api\/video-job\/[^/]+\/(?:preview\/[^/]+|download|file|video)$/.test(path) ||
    /^\/api\/audio\/[^/]+\/(?:stems|midi)$/.test(path) ||
    /^\/api\/files\/stems\/[^/]+\/[^/]+$/.test(path)
  ) {
    return {
      headersTimeoutMs: MEDIA_HEADERS_TIMEOUT_MS,
      totalTimeoutMs: MEDIA_BODY_TIMEOUT_MS,
    };
  }

  const policyPath = GENERATION_PATH_ALIASES[path] ?? path;
  const plannedTimeout =
    plannedGenerationDeadlineMs(policyPath, body) ??
    plannedGenerationDeadlineMs(policyPath.replace(/^\/api(?=\/)/, ""), body);
  const timeoutMs = plannedTimeout ?? DEFAULT_PROXY_TIMEOUT_MS;
  return { headersTimeoutMs: timeoutMs, totalTimeoutMs: timeoutMs };
}

function isBinary(contentType: string | null): boolean {
  if (!contentType) return false;
  const ct = contentType.toLowerCase();
  return BINARY_PREFIXES.some((p) => ct.startsWith(p));
}

/**
 * Bound an upstream request to both its deadline and the downstream client.
 * Fetch resolving its headers does not mean its body has finished: the signal
 * must remain active while pipeline consumes the body, and a disconnected
 * browser must cancel the upstream transfer.
 */
export function createUpstreamAbort(
  req: Request,
  res: ExpressResponse,
  timeouts: MaxcoreProxyTimeouts,
) {
  const controller = new AbortController();
  const startedAt = performance.now();
  let timeout: ReturnType<typeof setTimeout>;
  const abortForTimeout = () => {
    if (!controller.signal.aborted) {
      controller.abort(
        new DOMException("The upstream request timed out", "TimeoutError"),
      );
    }
  };
  const armTimeout = (timeoutMs: number) => {
    timeout = setTimeout(abortForTimeout, timeoutMs);
    timeout.unref?.();
  };
  armTimeout(timeouts.headersTimeoutMs);

  const abortForClient = () => {
    if (!controller.signal.aborted && !res.writableEnded) {
      controller.abort(
        new DOMException("The downstream client disconnected", "AbortError"),
      );
    }
  };
  req.once?.("aborted", abortForClient);
  res.once?.("close", abortForClient);

  return {
    signal: controller.signal,
    headersReceived() {
      if (controller.signal.aborted) return;
      const elapsed = performance.now() - startedAt;
      if (elapsed >= timeouts.headersTimeoutMs) {
        abortForTimeout();
        return;
      }
      if (timeouts.headersTimeoutMs === timeouts.totalTimeoutMs) return;
      clearTimeout(timeout);
      const remaining = timeouts.totalTimeoutMs - elapsed;
      if (remaining <= 0) {
        abortForTimeout();
        return;
      }
      armTimeout(remaining);
    },
    cleanup() {
      clearTimeout(timeout);
      req.off?.("aborted", abortForClient);
      res.off?.("close", abortForClient);
    },
  };
}

async function pipeUpstreamBody(
  upstream: Response,
  res: ExpressResponse,
): Promise<void> {
  if (!upstream.body) {
    res.end();
    return;
  }
  // Readable.pipe() does not forward source errors to the destination. pipeline
  // observes errors from the Web stream adapter and tears down both sides.
  await pipeline(
    Readable.fromWeb(
      upstream.body as Parameters<typeof Readable.fromWeb>[0],
    ),
    res,
  );
}

async function failProxyGeneration(
  ownerId: string | undefined,
  intake: GenerationIntake | undefined,
  failure: "capacity_unavailable" | "maxcore_rejected_request" | "maxcore_generation_unavailable",
): Promise<void> {
  if (!ownerId || !intake) return;
  try {
    const { failGenerationRequest } = await import(
      "../services/generationLearningCapture.js"
    );
    await failGenerationRequest(ownerId, intake.generationId, failure);
  } catch (error) {
    logger.warn(
      { errorType: error instanceof Error ? error.name : "NonError" },
      "Could not update the account-owned generation failure status",
    );
  }
}

/**
 * Generic forwarder. Relays the incoming request to MaxCore at the same path.
 */
async function proxyToMaxCore(
  req: Request,
  res: ExpressResponse,
): Promise<void> {
  const origin = getMaxcoreOrigin();
  // Enforce identity binding: a caller may only address their own user id in
  // path params (admins may address any). Prevents IDOR on routes like
  // /api/platform/ads/performance/:userId and /api/storage/artist/:profileId.
  const authUser = req.user as { id?: string; role?: string; email?: string } | undefined;
  const paramId = req.params.userId || req.params.profileId;
  if (paramId && authUser?.role !== "admin" && paramId !== authUser?.id) {
    res.status(403).json({
      error: "Forbidden",
      message: "Cannot access another user's resources",
    });
    return;
  }

  const upstreamPath = ADMIN_MAXCORE_ENDPOINT_ALIASES[req.path];
  const requestSuffix = upstreamPath
    ? req.originalUrl.slice(req.path.length)
    : "";
  let targetUrl: string;
  const method = req.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD" && method !== "DELETE";
  let accountRequestBody: Record<string, unknown> | undefined;
  let accountIntake: GenerationIntake | undefined;
  let releaseAdmission: (() => void) | undefined;

  const headers: Record<string, string> = {
    ...getMaxcoreGenerationHeaders(),
    Accept: "application/json, */*",
  };
  if (authUser?.id) {
    // Internal trust-boundary header. MaxCore persists this identity in its
    // durable job record and enforces it for every subsequent job operation.
    headers["X-MaxCore-User-Id"] = authUser.id;
  }

  const isAdminPath = ADMIN_PATH_SUFFIXES.some((s) =>
    req.originalUrl.startsWith(`/api${s}`),
  ) || Object.hasOwn(ADMIN_MAXCORE_ENDPOINT_ALIASES, req.path);
  if (isAdminPath) {
    delete headers.Authorization;
    Object.assign(headers, getMaxcoreAdminHeaders());
  }

  let body: string | undefined;
  if (hasBody) {
    headers["Content-Type"] = "application/json";
    // Remove all reserved caller-supplied identity fields before binding the
    // session owner. Incoming public headers are never copied to upstream.
    const src =
      req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? { ...req.body }
        : {};
    for (const key of ["owner_id", "ownerId", "user_id", "userId", "trusted_owner",
      "trustedOwner", "_owner", "_auth", "auth_context"]) delete src[key];
    // This endpoint's Python model forbids extra fields. Identity travels in
    // X-MaxCore-User-Id instead of the request body.
    if (authUser?.id && !req.path.endsWith("/awareness/unified/profile-discover")) {
      src.user_id = authUser.id;
      src.userId = authUser.id;
    }
    const submittedRequestBody = { ...src };
    accountRequestBody = submittedRequestBody;
    if (method === "POST" && authUser?.id) {
      try {
        const { beginGenerationRequest } = await import(
          "../services/generationLearningCapture.js"
        );
        accountIntake = await beginGenerationRequest(
          authUser.id,
          req.originalUrl,
          submittedRequestBody,
        );
        if (usesGenerationAwareness(req.originalUrl) && !accountIntake) {
          throw new Error("Generation awareness route is missing from the shared metadata contract");
        }
        if (accountIntake) {
          const { MaxCoreAIClient } = await import("../services/maxcoreClient.js");
          releaseAdmission = await MaxCoreAIClient.acquireGenerationAdmission(authUser.id) ??
            undefined;
          if (!releaseAdmission) {
            await failProxyGeneration(
              authUser.id, accountIntake, "capacity_unavailable",
            );
            res.status(503).json({ error: "Generation capacity is temporarily unavailable" });
            return;
          }
          headers["X-MaxBooster-Generation-Metadata"] =
            JSON.stringify(accountIntake.metadata);
        }
      } catch (error) {
        releaseAdmission?.();
        releaseAdmission = undefined;
        await failProxyGeneration(
          authUser.id,
          accountIntake,
          "maxcore_generation_unavailable",
        );
        logger.warn(
          {
            endpoint: req.path,
            errorType: error instanceof Error ? error.name : "NonError",
          },
          "Could not establish account-owned generation intake",
        );
        res.status(503).json({ error: "Generation request could not be admitted" });
        return;
      }
    }
    if (!origin) {
      await failProxyGeneration(
        authUser?.id,
        accountIntake,
        "maxcore_generation_unavailable",
      );
      releaseAdmission?.();
      releaseAdmission = undefined;
      res.status(503).json({
        error: "MaxCore not configured",
        message: "The local MaxCore subsystem is disabled or unavailable",
      });
      return;
    }
    if (req.path.endsWith("/awareness/unified/context")) {
      // Connected-account metrics are admin data. The trusted server-side
      // generation path asks for them explicitly; a public user never does.
      src.include_connected_context = authUser?.role === "admin";
    }
    try {
      let prepared = await prepareGenerationAwareness(req.originalUrl, src);
      if (usesGenerationAwareness(req.originalUrl)) {
        const { prepareCognitiveGenerationRequest } = await import(
          "../services/cognitiveGenerationContext.js"
        );
        prepared = await prepareCognitiveGenerationRequest(prepared, authUser?.id);
      }
      // Read MaxCore's live text/image/video budgets and clamp here, before the
      // renderer can reject an over-budget request with HTTP 422.
      prepared = await applyMaxcoreGenerationLimits(req.originalUrl, prepared);
      body = JSON.stringify(prepared);
    } catch (error) {
      await failProxyGeneration(
        authUser?.id,
        accountIntake,
        error instanceof MaxCoreControlError
          ? "maxcore_generation_unavailable"
          : "maxcore_rejected_request",
      );
      releaseAdmission?.();
      releaseAdmission = undefined;
      res.status(error instanceof MaxCoreControlError ? 503 : 400).json({
        error: error instanceof MaxCoreControlError
          ? "MaxCore could not prepare this request"
          : "Invalid MaxCore request body",
      });
      return;
    }
  }

  if (!origin) {
    res.status(503).json({
      error: "MaxCore not configured",
      message: "The local MaxCore subsystem is disabled or unavailable",
    });
    return;
  }
  targetUrl = upstreamPath
    ? `${origin}${upstreamPath}${requestSuffix}`
    : `${origin}${req.originalUrl}`;

  const abort = createUpstreamAbort(
    req,
    res,
    maxcoreProxyTimeouts(req.path, req.body),
  );
  try {
    const upstream = await sendThroughRestart(() => fetch(targetUrl, {
      method,
      headers,
      body,
      signal: abort.signal,
    }), method === "POST" ? undefined : 0);
    abort.headersReceived();
    if (!upstream.ok) {
      await failProxyGeneration(
        authUser?.id,
        accountIntake,
        upstream.status >= 500
          ? "maxcore_generation_unavailable"
          : "maxcore_rejected_request",
      );
    }

    const contentType = upstream.headers.get("content-type");

    // Stream binary media straight through (downloads, previews, images)
    // without buffering the whole payload in memory.
    if (isBinary(contentType)) {
      res.status(upstream.status);
      if (contentType) res.setHeader("Content-Type", contentType);
      const disp = upstream.headers.get("content-disposition");
      if (disp) res.setHeader("Content-Disposition", disp);
      const len = upstream.headers.get("content-length");
      if (len) res.setHeader("Content-Length", len);
      await pipeUpstreamBody(upstream, res);
      return;
    }

    const text = await upstream.text();
    res.status(upstream.status);
    if (contentType?.includes("application/json")) {
      try {
        let parsed: unknown = absolutizeMaxcoreMediaUrls(JSON.parse(text));
        if (
          upstream.ok &&
          method === "POST" &&
          accountRequestBody &&
          accountIntake
        ) {
          try {
            const {
              captureGenerationResponse,
              pendingGenerationJobId,
            } = await import(
              "../services/generationLearningCapture.js"
            );
            parsed = await captureGenerationResponse(
              authUser?.id,
              req.originalUrl,
              accountRequestBody,
              parsed,
              accountIntake,
            );
            const jobId = pendingGenerationJobId(parsed);
            if (jobId && authUser?.id && releaseAdmission) {
              const { MaxCoreAIClient } = await import(
                "../services/maxcoreClient.js"
              );
              if (
                MaxCoreAIClient.retainGenerationJob(
                  authUser.id,
                  jobId,
                  releaseAdmission,
                )
              ) {
                releaseAdmission = undefined;
              }
            }
          } catch (error) {
            logger.warn(
              { errorType: error instanceof Error ? error.name : "NonError" },
              "Generation learning capture unavailable in MaxCore proxy",
            );
          }
        } else if (
          upstream.ok &&
          method === "GET" &&
          /\/(?:video|audio)-job\/[A-Za-z0-9_-]{1,128}$/.test(req.originalUrl.split("?", 1)[0])
        ) {
          try {
            const { captureGenerationPoll } = await import(
              "../services/generationLearningCapture.js"
            );
            await captureGenerationPoll(authUser?.id, req.originalUrl, parsed);
          } catch (error) {
            logger.warn(
              { errorType: error instanceof Error ? error.name : "NonError" },
              "Generation polling capture unavailable in MaxCore proxy",
            );
          }
        } else if (upstream.ok && method === "DELETE" && authUser?.id) {
          const match = req.originalUrl
            .split("?", 1)[0]
            .match(/\/(video|audio)-job\/([A-Za-z0-9_-]{1,128})$/);
          const data =
            parsed && typeof parsed === "object" && !Array.isArray(parsed)
              ? parsed as Record<string, unknown>
              : undefined;
          if (
            match &&
            (data?.action === "cancelled" || data?.status === "cancelled")
          ) {
            try {
              const { captureGenerationPoll } = await import(
                "../services/generationLearningCapture.js"
              );
              await captureGenerationPoll(authUser.id, req.originalUrl, {
                ...data,
                job_id: match[2],
                status: "cancelled",
              });
            } catch (error) {
              logger.warn(
                { errorType: error instanceof Error ? error.name : "NonError" },
                "Generation cancellation capture unavailable in MaxCore proxy",
              );
            }
          } else if (match && data?.action === "purged") {
            try {
              const { MaxCoreAIClient } = await import(
                "../services/maxcoreClient.js"
              );
              MaxCoreAIClient.releaseGenerationJob(authUser.id, match[2]);
            } catch (error) {
              logger.warn(
                { errorType: error instanceof Error ? error.name : "NonError" },
                "Generation purge lease release unavailable in MaxCore proxy",
              );
            }
          }
        }
        res.json(parsed);
        return;
      } catch {
        // fall through to raw send if body wasn't valid JSON
      }
    }
    if (contentType) res.setHeader("Content-Type", contentType);
    res.send(text);
  } catch (err) {
    await failProxyGeneration(
      authUser?.id,
      accountIntake,
      "maxcore_generation_unavailable",
    );
    const message = err instanceof Error ? err.message : String(err);
    const aborted =
      (err instanceof Error &&
        (err.name === "AbortError" || err.name === "TimeoutError")) ||
      message.includes("aborted") ||
      message.includes("timeout");
    logger.warn(
      `[MaxCoreProxy] ${method} ${req.originalUrl} → ${aborted ? "timeout" : "error"}: ${message}`,
    );
    if (res.headersSent) {
      // A partial binary response cannot be replaced with a JSON error without
      // falsely completing a truncated download. pipeline has already torn down
      // the source; terminate the downstream socket as failed.
      if (!res.destroyed) {
        res.destroy(err instanceof Error ? err : undefined);
      }
      return;
    }
    res.status(aborted ? 504 : 502).json({
      error: aborted ? "MaxCore request timed out" : "MaxCore request failed",
      message,
      path: req.originalUrl,
    });
  } finally {
    abort.cleanup();
    releaseAdmission?.();
    releaseAdmission = undefined;
  }
}

async function proxyAudioUpload(
  req: Request,
  res: ExpressResponse,
): Promise<void> {
  const origin = getMaxcoreOrigin();
  if (!origin) {
    res.status(503).json({ error: "MaxCore not configured" });
    return;
  }
  const userId = (req.user as { id?: string } | undefined)?.id;
  if (!userId) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  const contentType = String(req.headers["content-type"] || "").split(";", 1)[0].toLowerCase();
  if (!contentType.startsWith("audio/")) {
    res.status(415).json({ error: "Content-Type must be a supported audio type" });
    return;
  }
  const declared = Number(req.headers["content-length"] || 0);
  if (Number.isFinite(declared) && declared > 100 * 1024 * 1024) {
    res.status(413).json({ error: "Audio upload exceeds size limit" });
    return;
  }
  const abort = createUpstreamAbort(
    req,
    res,
    maxcoreProxyTimeouts(req.path, req.body),
  );
  try {
    const upstream = await fetch(`${origin}/api/audio/upload`, {
      method: "POST",
      headers: {
        ...getMaxcoreGenerationHeaders(),
        "Content-Type": contentType,
        "X-MaxCore-User-Id": userId,
      },
      body: req as unknown as BodyInit,
      duplex: "half",
      signal: abort.signal,
    } as RequestInit & { duplex: "half" });
    abort.headersReceived();
    const text = await upstream.text();
    res.status(upstream.status);
    try {
      // Preserve the MaxCore-local /uploads URL: callers pass it back to
      // analysis/video APIs; rewriting it to the browser media proxy would
      // destroy the owner-scoped input contract.
      res.json(JSON.parse(text));
    } catch {
      res.send(text);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (res.headersSent) {
      if (!res.destroyed) {
        res.destroy(err instanceof Error ? err : undefined);
      }
      return;
    }
    res.status(502).json({ error: "MaxCore audio upload failed", message });
  } finally {
    abort.cleanup();
  }
}

/** A film clip of the caller's own, streamed to MaxCore for films (`user_clip_paths`). */
async function proxyVideoUpload(
  req: Request,
  res: ExpressResponse,
): Promise<void> {
  const origin = getMaxcoreOrigin();
  if (!origin) {
    res.status(503).json({ error: "MaxCore not configured" });
    return;
  }
  const userId = (req.user as { id?: string } | undefined)?.id;
  if (!userId) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  const contentType = String(req.headers["content-type"] || "").split(";", 1)[0].toLowerCase();
  if (!contentType.startsWith("video/")) {
    res.status(415).json({ error: "Content-Type must be a supported video type" });
    return;
  }
  const declared = Number(req.headers["content-length"] || 0);
  if (Number.isFinite(declared) && declared > 1024 * 1024 * 1024) {
    res.status(413).json({ error: "Video upload exceeds size limit" });
    return;
  }
  const abort = createUpstreamAbort(req, res, {
    headersTimeoutMs: MEDIA_BODY_TIMEOUT_MS,
    totalTimeoutMs: MEDIA_BODY_TIMEOUT_MS,
  });
  try {
    const upstream = await fetch(`${origin}/api/video/upload`, {
      method: "POST",
      headers: {
        ...getMaxcoreGenerationHeaders(),
        "Content-Type": contentType,
        "X-MaxCore-User-Id": userId,
        ...(req.headers["content-length"] ? { "Content-Length": String(req.headers["content-length"]) } : {}),
      },
      body: req as unknown as BodyInit,
      duplex: "half",
      signal: abort.signal,
    } as RequestInit & { duplex: "half" });
    abort.headersReceived();
    const text = await upstream.text();
    res.status(upstream.status);
    try {
      // The MaxCore-local path is what films take back as `user_clip_paths`.
      res.json(JSON.parse(text));
    } catch {
      res.send(text);
    }
  } catch (err) {
    if (res.headersSent) {
      if (!res.destroyed) res.destroy(err instanceof Error ? err : undefined);
      return;
    }
    res.status(502).json({ error: "MaxCore video upload failed",
      message: err instanceof Error ? err.message : String(err) });
  } finally {
    abort.cleanup();
  }
}

const LINK_TOKEN = /^[A-Za-z0-9_-]{8,200}$/;

/**
 * The content security rule for one of MaxCore's link pages: its own inline
 * scripts (and only those, by their hashes) may run; it may talk to this site
 * alone and cannot be framed.
 */
export function maxcoreLinkPagePolicy(html: string): string {
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((match) => `'sha256-${createHash("sha256").update(match[1], "utf8").digest("base64")}'`);
  return [
    "default-src 'self'",
    `script-src ${hashes.length ? hashes.join(" ") : "'none'"}`,
    "style-src 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/**
 * A project's page or a review link. The token in the address is the only
 * permission: nothing of the visitor's session is forwarded, and MaxCore lets a
 * link do only what it was made for (watching, commenting, saying where one is).
 */
async function proxyMaxcoreLink(
  req: Request,
  res: ExpressResponse,
): Promise<void> {
  const origin = getMaxcoreOrigin();
  if (!origin) {
    res.status(503).json({ error: "MaxCore not configured" });
    return;
  }
  const token = String(req.params.token ?? "");
  if (!LINK_TOKEN.test(token)) {
    res.status(404).json({ error: "No such link" });
    return;
  }
  const method = req.method.toUpperCase();
  const at = req.originalUrl.indexOf("?");
  const abort = createUpstreamAbort(req, res, {
    headersTimeoutMs: 60_000,
    totalTimeoutMs: 60_000,
  });
  try {
    const upstream = await fetch(`${origin}${req.path}${at >= 0 ? req.originalUrl.slice(at) : ""}`, {
      method,
      headers: { Accept: "text/html, application/json", "Content-Type": "application/json" },
      body: method === "POST" ? JSON.stringify(req.body && typeof req.body === "object" ? req.body : {}) : undefined,
      redirect: "manual",
      signal: abort.signal,
    });
    abort.headersReceived();
    const text = await upstream.text();
    const contentType = upstream.headers.get("content-type") ?? "application/json";
    res.status(upstream.status >= 300 && upstream.status < 400 ? 502 : upstream.status);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (contentType.startsWith("text/html")) {
      res.setHeader("Content-Security-Policy", maxcoreLinkPagePolicy(text));
      res.type("html").send(text);
      return;
    }
    try {
      res.json(absolutizeMaxcoreMediaUrls(JSON.parse(text)));
    } catch {
      res.type("text/plain").send(text.slice(0, 2000));
    }
  } catch (err) {
    if (res.headersSent) {
      if (!res.destroyed) res.destroy(err instanceof Error ? err : undefined);
      return;
    }
    res.status(502).json({ error: "MaxCore link unavailable",
      message: err instanceof Error ? err.message : String(err) });
  } finally {
    abort.cleanup();
  }
}

/**
 * Streams MaxCore-hosted media (images/audio/video generated by MaxCore) to
 * the browser through this same-origin path. Needed because in local mode
 * MaxCore's real origin is a loopback address the browser can never reach
 * directly (and http:// loopback URLs are CSP-blocked); see
 * absolutizeMaxcoreMediaUrls in maxcoreConnector.ts, which rewrites MaxCore's
 * relative media paths to `/api/maxcore-media${path}` for the browser to hit.
 * Authenticated, owner-forwarding compatibility proxy for scratch previews.
 * Durable completed artifacts use /api/storage/file instead.
 */
async function proxyMaxcoreMedia(
  req: Request,
  res: ExpressResponse,
): Promise<void> {
  const origin = getMaxcoreOrigin();
  if (!origin) {
    res.status(503).json({ error: "MaxCore not configured" });
    return;
  }
  const rawSplat = req.params.mediaPath;
  const splat = Array.isArray(rawSplat) ? rawSplat.join("/") : rawSplat || "";
  const subPath = splat ? `/${splat}` : "";

  // Only ever forward the same media-prefixed, traversal-free paths
  // absolutizeMaxcoreMediaUrls itself rewrites to this proxy — this is a
  // compatibility route, so it must never become an open relay for
  // MaxCore's full GET surface.
  if (!isAllowedMaxcoreMediaPath(subPath)) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const targetUrl = `${origin}${subPath}${req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : ""}`;
  const abort = createUpstreamAbort(
    req,
    res,
    maxcoreProxyTimeouts(req.path),
  );
  try {
    const upstream = await fetch(targetUrl, {
      method: "GET",
      headers: { ...getMaxcoreGenerationHeaders(), Accept: "*/*",
        "X-MaxCore-User-Id": String((req.user as { id?: string })?.id || "") },
      redirect: "manual",
      signal: abort.signal,
    });
    abort.headersReceived();
    // Never follow a redirect blindly — that would let a compromised/misbehaving
    // MaxCore instance turn this public proxy into an open relay to arbitrary
    // hosts. Treat any redirect as an upstream failure instead.
    if (upstream.status >= 300 && upstream.status < 400) {
      res.status(502).json({ error: "MaxCore media redirect rejected" });
      return;
    }
    res.status(upstream.status);
    const contentType = upstream.headers.get("content-type");
    if (contentType) res.setHeader("Content-Type", contentType);
    const len = upstream.headers.get("content-length");
    if (len) res.setHeader("Content-Length", len);
    // Owner-scoped media must not be cached by shared intermediaries.
    res.setHeader("Cache-Control", "private, no-store");
    await pipeUpstreamBody(upstream, res);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(`[MaxCoreProxy] media fetch failed for ${targetUrl}: ${message}`);
    if (res.headersSent) {
      if (!res.destroyed) {
        res.destroy(err instanceof Error ? err : undefined);
      }
      return;
    }
    res.status(502).json({ error: "MaxCore media request failed" });
  } finally {
    abort.cleanup();
  }
}

/**
 * The film behind a project page or a review link, for whoever holds the link.
 * MaxCore serves it by the link itself; the film's stored address answers its
 * owner alone. Range requests pass through, so the page can step by frames.
 */
async function proxyMaxcoreLinkFilm(
  req: Request,
  res: ExpressResponse,
): Promise<void> {
  const origin = getMaxcoreOrigin();
  if (!origin) {
    res.status(503).json({ error: "MaxCore not configured" });
    return;
  }
  const version = req.params.version;
  if (!LINK_TOKEN.test(String(req.params.token ?? "")) ||
      (version !== undefined && !/^[A-Za-z0-9_-]{1,40}$/.test(String(version)))) {
    res.status(404).json({ error: "No such link" });
    return;
  }
  const range = req.headers.range;
  const abort = createUpstreamAbort(req, res, {
    headersTimeoutMs: MEDIA_HEADERS_TIMEOUT_MS,
    totalTimeoutMs: MEDIA_BODY_TIMEOUT_MS,
  });
  try {
    const upstream = await fetch(`${origin}${req.path}`, {
      method: "GET",
      headers: { Accept: "video/*", ...(typeof range === "string" ? { Range: range } : {}) },
      redirect: "manual",
      signal: abort.signal,
    });
    abort.headersReceived();
    if (upstream.status !== 200 && upstream.status !== 206) {
      const text = await upstream.text();
      res.status(upstream.status >= 300 && upstream.status < 400 ? 502 : upstream.status);
      try {
        res.json(JSON.parse(text));
      } catch {
        res.type("text/plain").send(text.slice(0, 2000));
      }
      return;
    }
    res.status(upstream.status);
    for (const name of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      const value = upstream.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    await pipeUpstreamBody(upstream, res);
  } catch (err) {
    if (res.headersSent) {
      if (!res.destroyed) res.destroy(err instanceof Error ? err : undefined);
      return;
    }
    res.status(502).json({ error: "MaxCore link unavailable",
      message: err instanceof Error ? err.message : String(err) });
  } finally {
    abort.cleanup();
  }
}

/* ── Route registration (full paths; router mounted at "/") ───────────────── */

router.get("/api/maxcore-media/*mediaPath", requireAuthOnly, proxyMaxcoreMedia);
router.post("/api/audio/upload", requireAuthOnly, proxyAudioUpload);

// Content & media generation
const POST_PATHS = [
  "/api/content/generate",
  "/api/generate/content",
  "/api/generate/scripts/parallel",
  "/api/generate/text",
  "/api/generate/image",
  "/api/generate/audio",
  "/api/generate-video",
  "/api/generate/video",
  "/api/generate/campaign",
  "/api/campaigns",
  "/api/video/generate-ai",
  "/api/video/extend",
  "/api/platform/video/generate",
  "/api/platform/social/generate",
  "/api/platform/social/autopilot",
  "/api/platform/daw/generate",
  "/api/platform/distribution/plan",
  "/api/platform/ads/generate",
  "/api/platform/ads/autopilot",
  "/api/platform/ads/audience",
  "/api/platform/ads/optimize",
  "/api/platform/ads/record",
  "/api/platform/ads/plan",
  "/api/platform/ads/measure",
  // Analysis / scoring / prediction
  "/api/content/score",
  "/api/analyze",
  "/api/analyze/sentiment",
  "/api/analyze/audio",
  "/api/audio/analyze",
  "/api/safety/screen",
  "/api/infer/viral-score",
  // "/api/optimize/ad" was the paid-ad optimizer; MaxCore retired it (410).
  // Organic ad scoring goes through /api/platform/ads/optimize above.
  "/api/predict/engagement",
  "/api/audio/mastering-recommendation",
  "/api/audio/mixing-recommendation",
  // Artist / brand storage
  "/api/storage/artist/:profileId",
  "/api/storage/artist/:profileId/releases",
  // Training / model management
  "/api/train/feedback",
  "/api/training/start",
  "/api/training/fast/start",
  "/api/training/fast/stop",
  "/api/training/stop",
  "/api/training/schedule",
  "/api/training/continuous/start",
  "/api/training/continuous/stop",
  "/api/training/puller/pull",
  "/api/training/puller/start",
  "/api/training/puller/stop",
  "/api/training/start-from-storage",
  "/api/platform/model/reload",
  // The creative model's studio: recordings of the caller's own (uploaded with
  // /api/audio/upload), their sound profile, voices and personas; finished films
  // changed, checked for the machine's mark, measured and handed to other editors;
  // film projects; the film stock; registering trained models (admin).
  "/api/audio/apart",
  "/api/audio/band",
  "/api/audio/chords",
  "/api/audio/continue",
  "/api/audio/cover",
  "/api/audio/profile",
  "/api/voice/build",
  "/api/voice/like",
  "/api/voice/personas",
  "/api/video/change",
  "/api/video/mark",
  "/api/video/scopes",
  "/api/video/project",
  "/api/video/projects",
  "/api/awareness/stock/admin/lead",
  "/api/studio/models/admin/register",
];

for (const p of POST_PATHS) {
  const isAdminPath = ADMIN_PATH_SUFFIXES.some((suffix) => p === `/api${suffix}`);
  if (p === "/api/generate-video" || p === "/api/video/generate-ai") {
    router.post(p, requireAuthOnly, json({ limit: "12mb" }), proxyToMaxCore);
  } else {
    router.post(p, isAdminPath ? requireAdmin : requireAuthOnly, proxyToMaxCore);
  }
}
// Keep these registrations explicit: besides making the proxied contract easy to
// inspect, this lets route tooling enumerate the protected GET/DELETE endpoints.
router.get("/api/platform/video/generate", requireAuthOnly, proxyToMaxCore);
router.get(
  "/api/platform/ads/performance/:userId",
  requireAuthOnly,
  proxyToMaxCore,
);
router.get("/api/video-jobs", requireAuthOnly, proxyToMaxCore);
router.get("/api/video-job/:jobId", requireAuthOnly, proxyToMaxCore);
router.get(
  "/api/video-job/:jobId/preview/:sceneIdx",
  requireAuthOnly,
  proxyToMaxCore,
);
router.get(
  "/api/video-job/:jobId/download",
  requireAuthOnly,
  proxyToMaxCore,
);
router.get("/api/video-job/:jobId/file", requireAuthOnly, proxyToMaxCore);
router.get("/api/video-job/:jobId/video", requireAuthOnly, proxyToMaxCore);
router.get("/api/audio-job/:jobId", requireAuthOnly, proxyToMaxCore);
router.get("/api/audio/:jobId/stems", requireAuthOnly, proxyToMaxCore);
router.get("/api/audio/:jobId/midi", requireAuthOnly, proxyToMaxCore);
router.get(
  "/api/files/stems/:jobId/:filename",
  requireAuthOnly,
  proxyToMaxCore,
);
router.get(
  "/api/storage/artist/:profileId",
  requireAuthOnly,
  proxyToMaxCore,
);
router.get("/api/platform/model/info", requireAuthOnly, proxyToMaxCore);
router.get("/api/platform/ads/capabilities", requireAuthOnly, proxyToMaxCore);
router.get("/api/models/social/state", requireAuthOnly, proxyToMaxCore);
router.get("/api/models/advertising/state", requireAuthOnly, proxyToMaxCore);
router.get("/api/models/content/state", requireAuthOnly, proxyToMaxCore);
router.get("/api/models/engagement/state", requireAuthOnly, proxyToMaxCore);
router.get("/api/generate/scripts/parallel/status", requireAuthOnly, proxyToMaxCore);
router.get("/api/training/status", requireAdmin, proxyToMaxCore);
router.get("/api/training/live/status", requireAdmin, proxyToMaxCore);
router.get("/api/training/fast/status", requireAdmin, proxyToMaxCore);
router.get("/api/training/candidates/internal", requireAdmin, proxyToMaxCore);
router.get("/api/training/candidates/internal/:runId", requireAdmin, proxyToMaxCore);
router.get("/api/training/logs", requireAdmin, proxyToMaxCore);
router.get("/api/training/datasets", requireAdmin, proxyToMaxCore);
router.get("/api/training/continuous/status", requireAdmin, proxyToMaxCore);
router.get("/api/training/continuous/history", requireAdmin, proxyToMaxCore);
router.get("/api/training/puller/status", requireAdmin, proxyToMaxCore);
router.get("/api/training/puller/sources", requireAdmin, proxyToMaxCore);
router.get("/api/campaigns", requireAuthOnly, proxyToMaxCore);
router.get("/api/campaigns/:campaignId", requireAuthOnly, proxyToMaxCore);

router.delete("/api/video-job/:jobId", requireAuthOnly, proxyToMaxCore);
router.delete("/api/audio-job/:jobId", requireAuthOnly, proxyToMaxCore);
router.delete("/api/campaigns/:campaignId", requireAuthOnly, proxyToMaxCore);

// The creative model's studio (see POST_PATHS). MaxCore keeps each caller's
// voices, personas, sound profile and projects apart by the signed-in owner.
router.get("/api/audio/options", requireAuthOnly, proxyToMaxCore);
router.get("/api/audio/profile", requireAuthOnly, proxyToMaxCore);
router.delete("/api/audio/profile", requireAuthOnly, proxyToMaxCore);
router.get("/api/voice/script", requireAuthOnly, proxyToMaxCore);
router.get("/api/voice/like/script", requireAuthOnly, proxyToMaxCore);
router.get("/api/voice/mine", requireAuthOnly, proxyToMaxCore);
router.delete("/api/voice/mine/:name", requireAuthOnly, proxyToMaxCore);
router.get("/api/voice/personas", requireAuthOnly, proxyToMaxCore);
router.delete("/api/voice/personas/:name", requireAuthOnly, proxyToMaxCore);
router.get("/api/video/options", requireAuthOnly, proxyToMaxCore);
router.get("/api/video/templates", requireAuthOnly, proxyToMaxCore);
router.get("/api/video/projects/:projectId", requireAuthOnly, proxyToMaxCore);
router.get("/api/video/projects/:projectId/compare", requireAuthOnly, proxyToMaxCore);
router.get("/api/video/projects/:projectId/feed", requireAuthOnly, proxyToMaxCore);
router.get("/api/video/projects/:projectId/timeline", requireAuthOnly, proxyToMaxCore);
router.post("/api/video/projects/:projectId/branches", requireAuthOnly, proxyToMaxCore);
router.post("/api/video/projects/:projectId/comments", requireAuthOnly, proxyToMaxCore);
router.post("/api/video/projects/:projectId/here", requireAuthOnly, proxyToMaxCore);
router.post("/api/video/projects/:projectId/page", requireAuthOnly, proxyToMaxCore);
router.post("/api/video/projects/:projectId/share", requireAuthOnly, proxyToMaxCore);
router.post("/api/video/projects/:projectId/versions", requireAuthOnly, proxyToMaxCore);
router.get("/api/awareness/stock", requireAuthOnly, proxyToMaxCore);
router.get("/api/awareness/stock/wanted", requireAuthOnly, proxyToMaxCore);
router.get("/api/studio/models", requireAuthOnly, proxyToMaxCore);
router.delete("/api/studio/models/admin/:name", requireAdmin, proxyToMaxCore);
router.post("/api/video/upload", requireAuthOnly, proxyVideoUpload);

// A project's page and a review link: the link is the permission, for people
// without a Max Booster account too. No credential or identity goes upstream.
router.get("/api/video/page/:token", proxyMaxcoreLink);
router.get("/api/video/page/:token/data", proxyMaxcoreLink);
router.get("/api/video/page/:token/feed", proxyMaxcoreLink);
router.get("/api/video/page/:token/film/:version", proxyMaxcoreLinkFilm);
router.post("/api/video/page/:token/comments", proxyMaxcoreLink);
router.post("/api/video/page/:token/here", proxyMaxcoreLink);
router.post("/api/video/page/:token/left", proxyMaxcoreLink);
router.get("/api/video/review/:token", proxyMaxcoreLink);
router.get("/api/video/review/:token/film", proxyMaxcoreLinkFilm);
router.post("/api/video/review/:token/comments", proxyMaxcoreLink);
router.post("/api/video/review/:token/here", proxyMaxcoreLink);
router.patch(
  "/api/campaigns/:campaignId/posts/:postId",
  requireAuthOnly,
  proxyToMaxCore,
);
router.post(
  "/api/campaigns/:campaignId/schedule",
  requireAuthOnly,
  proxyToMaxCore,
);

export default router;
