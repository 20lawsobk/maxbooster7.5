// @ts-nocheck
/**
 * MaxCore AI HTTP Client — TF-free
 *
 * Standalone module that connects to the LOCAL supervised MaxCore subsystem.
 * The shared connector owns the loopback origin; this client never uses a
 * remote host.
 *
 * Intentionally has ZERO TensorFlow dependencies so it can be imported by any
 * module (e.g. advancedVideoRendererService) without pulling in native bindings.
 *
 * Reliability strategy:
 *   1. Readiness probe — /api/ready must confirm a generation mode. A current
 *      trend report makes results more timely but is not needed to create.
 *   2. 503 retry — MaxCore exposes its own circuit-breaker; when it reports
 *      "retry in ~Ns" we honour that delay and retry once before giving up.
 *   3. Restart wait — a refused connection means the request was never
 *      received, so it waits for the supervised restart and is sent then.
 *   4. Bulkhead and circuit breaker — bound concurrent slow generations and
 *      fail fast when a restart does not bring MaxCore back.
 */

import { logger } from "../logger.js";
import { config } from "../config/index.js";
import { trustedMaxcoreOwner, bindMaxcoreOwner } from "../lib/maxcoreOwnerContext.js";
import { getMaxcoreOrigin } from "./maxcoreConnector.js";
import { MaxCoreControlError } from "./maxcoreControlTransport.js";
import { prepareGenerationAwareness, usesGenerationAwareness } from "./generationAwareness.js";
import { prepareCognitiveGenerationRequest } from "./cognitiveGenerationContext.js";
import { applyMaxcoreGenerationLimits } from "./maxcoreGenerationLimits.js";
import { GenerationAdmission } from "./generationAdmission.js";
import { sendThroughRestart } from "../lib/maxcoreRestart.js";
import type { GenerationIntake } from "./generationLearningCapture.js";
import { effectiveCapacity } from "../computeSizing.js";
import generationMetadataContract from "../../external/maxcore/artifacts/ai-training-server/ai_model/generation/metadata_contract.json";

// Resolved through the shared connector — the single MaxCore contract boundary.
const MC_AI_URL = getMaxcoreOrigin();
const MC_AI_KEY = config.maxcoreGenerationKey;
const TERMINAL_GENERATION_STATUSES = new Set([
  "ok", "success", "done", "completed", "succeeded",
  "error", "failure", "failed", "cancelled", "canceled",
  "timed_out", "timeout", "expired",
]);

function pendingGenerationJobId(response: unknown): string | undefined {
  if (!response || typeof response !== "object" || Array.isArray(response)) return undefined;
  const data = response as Record<string, unknown>;
  const jobId = data.job_id;
  if (typeof jobId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(jobId)) return undefined;
  const status = typeof data.status === "string" ? data.status.toLowerCase() : "";
  return status && TERMINAL_GENERATION_STATUSES.has(status) ? undefined : jobId;
}

async function captureGeneration<T>(
  ownerId: string | undefined,
  endpoint: string,
  request: Record<string, unknown>,
  response: T,
  accountIntake?: GenerationIntake,
): Promise<T> {
  if (!ownerId) return response;
  try {
    const { captureGenerationResponse } = await import("./generationLearningCapture.js");
    return await captureGenerationResponse(
      ownerId,
      endpoint,
      request,
      response,
      accountIntake,
    );
  } catch (error) {
    logger.warn(
      { errorType: error instanceof Error ? error.name : "NonError", endpoint },
      "Generation learning capture unavailable",
    );
    return response;
  }
}

/** Parse MaxCore's "Circuit breaker open — retry in ~Ns." message → ms to wait. */
function parseCbRetryMs(body: string): number {
  const m = body.match(/retry in\s*~?\s*(\d+)\s*s/i);
  if (m) return Math.min(parseInt(m[1], 10) * 1_000 + 500, 20_000);
  return 12_000; // sensible default when format changes
}

/** How many AI requests this copy of the app has under way at once. */
export function activeGenerations(cores = effectiveCapacity().cpus, copies = Number(process.env.PDIM_CLUSTER_WORKERS) || 1): number {
  return Math.max(generationMetadataContract.admission_policy.max_active, Math.ceil(cores * 8 / Math.max(1, copies)));
}

export class MaxCoreAIClient {
  /** Transport reachability only; never use this as model readiness. */
  private static _remoteAvailable: boolean | null = null;
  /** Strict /api/ready result, cached independently from HTTP liveness. */
  private static _modelReady: boolean | null = null;
  private static _lastReadinessCheck = 0;
  /**
   * Optional callback fired once when MaxCore transitions from unreachable
   * back to reachable.  Registered by subsystems (e.g. BeatMoneyLoop) that
   * need to reschedule work when MaxCore recovers.  Single-slot — last
   * registration wins, which is fine since only one loop uses this.
   */
  static onReconnect: (() => void) | null = null;
  private static readonly CHECK_TTL = 30_000;

  // Suppress only stable named endpoints (e.g. /api/generate/content) that
  // return 404 or non-JSON — never unique per-job poll paths.
  private static _endpointSuppressed = new Map<string, number>();
  private static readonly ENDPOINT_SUPPRESS_MS = 2 * 60_000;

  private static isEndpointSuppressed(path: string): boolean {
    const suppressedUntil = MaxCoreAIClient._endpointSuppressed.get(path) ?? 0;
    return Date.now() < suppressedUntil;
  }

  private static suppressEndpoint(path: string): void {
    MaxCoreAIClient._endpointSuppressed.set(
      path,
      Date.now() + MaxCoreAIClient.ENDPOINT_SUPPRESS_MS,
    );
    logger.debug(`[MaxCoreAI] remote ${path} suppressed for 2 min`);
  }

  private static isJson(r: Response): boolean {
    const ct = r?.headers.get("content-type") || "";
    return ct?.includes("application/json") || ct?.includes("text/json");
  }

  private static authHeaders(userId?: unknown): Record<string, string> {
    userId = trustedMaxcoreOwner(typeof userId === "string" ? userId : undefined);
    // MaxCore validates X-API-Key / X-Admin-Key BEFORE Authorization and rejects
    // the generation credential on those header schemes with 401 "Invalid or
    // inactive API key". Sending them alongside the (valid) Bearer token makes
    // MaxCore 401 every generation/inference call. Bearer alone is the only
    // scheme the generation key authenticates under, so send ONLY that.
    return {
      Authorization: `Bearer ${MC_AI_KEY}`,
      ...(typeof userId === "string" && userId.trim()
        ? { "X-MaxCore-User-Id": userId }
        : {}),
    };
  }

  /**
   * A failed probe speaks for its own short window only. It used to be kept
   * until some other call succeeded, which blocked calls long after recovery.
   */
  private static recentlyUnreachable(): boolean {
    return MaxCoreAIClient._remoteAvailable === false &&
      Date.now() - MaxCoreAIClient._lastReadinessCheck < MaxCoreAIClient.CHECK_TTL;
  }

  /** Probe whether MaxCore can create right now; liveness alone is insufficient. */
  static async isAvailable(): Promise<boolean> {
    if (!MC_AI_URL || !MC_AI_KEY) {
      MaxCoreAIClient._modelReady = false;
      MaxCoreAIClient._lastReadinessCheck = Date.now();
      return false;
    }

    const now = Date.now();
    if (
      MaxCoreAIClient._modelReady !== null &&
      now - MaxCoreAIClient._lastReadinessCheck < MaxCoreAIClient.CHECK_TTL
    ) return MaxCoreAIClient._modelReady;

    try {
      const response = await fetch(`${MC_AI_URL}/api/ready`, {
        method: "GET",
        headers: MaxCoreAIClient.authHeaders(),
        signal: AbortSignal.timeout(5_000),
        redirect: "manual",
      });
      const contentType = response.headers.get("content-type") ?? "";
      const data = contentType.includes("json")
        ? await response.json() as Record<string, unknown>
        : null;
      // Any HTTP response proves transport reachability, but generation is
      // ready only when either a certified checkpoint or the explicit
      // live-awareness serving mode is available. Trends are optional.
      MaxCoreAIClient._remoteAvailable = true;
      const python = data?.python as Record<string, unknown> | undefined;
      const liveAwareness = (data?.live_awareness ?? python?.live_awareness) as
        Record<string, unknown> | undefined;
      const generationMode = data?.generation_mode ?? python?.generation_mode;
      const generationReady =
        data?.generation_ready === true || python?.generation_ready === true;
      const trainedReady = data?.model_loaded === true || python?.model_loaded === true;
      const liveGenerationReady =
        generationReady &&
        (generationMode === "live_awareness" || generationMode === "operational_awareness_model") &&
        liveAwareness?.live_awareness_serving === true;
      const ready = response.ok &&
        data?.ready === true &&
        (trainedReady || liveGenerationReady);
      MaxCoreAIClient._modelReady = ready;
      MaxCoreAIClient._lastReadinessCheck = now;
      if (ready && liveGenerationReady && !trainedReady) {
        logger.info(
          { trendsAvailable: liveAwareness?.available === true },
          "[MaxCoreAI] Live-awareness generation readiness confirmed",
        );
      } else if (ready) logger.info("[MaxCoreAI] Certified model readiness confirmed");
      else if (liveAwareness?.available === true) {
        logger.info("[MaxCoreAI] Live awareness is available; generation readiness is not confirmed");
      }
      else logger.warn("[MaxCoreAI] Liveness responded, but generation readiness is unavailable");
      return ready;
    } catch {
      MaxCoreAIClient._remoteAvailable = false;
      MaxCoreAIClient._modelReady = false;
      MaxCoreAIClient._lastReadinessCheck = now;
      logger.warn("[MaxCoreAI] Readiness probe failed");
      return false;
    }
  }

  // ── Resilience: bulkhead + circuit breaker ────────────────────────────────
  // Fair admission caps generation work; async jobs retain a permit until
  // terminal polling rather than freeing capacity when MaxCore returns a job ID.
  // The contract's numbers are for a small machine. MaxCore has a limit of its own
  // that follows the cores (adaptive_concurrency.py), so this one only has to
  // keep it busy; all copies of the app together send 8 per core.
  private static readonly admission = new GenerationAdmission({
    maxActive: activeGenerations(),
    maxActivePerOwner: generationMetadataContract.admission_policy.max_active_per_owner,
    maxQueued: Math.max(generationMetadataContract.admission_policy.max_queued, activeGenerations() * 32),
    maxQueuedPerOwner: generationMetadataContract.admission_policy.max_queued_per_owner,
    waitMs: generationMetadataContract.admission_policy.wait_ms,
  });

  private static acquireSlot(ownerId?: string) {
    return MaxCoreAIClient.admission.acquire(ownerId);
  }

  static acquireGenerationAdmission(ownerId?: string) {
    return MaxCoreAIClient.acquireSlot(ownerId);
  }

  static retainGenerationJob(
    ownerId: string | undefined,
    jobId: string,
    release: () => void,
  ): boolean {
    return MaxCoreAIClient.admission.retainForJob(
      ownerId,
      jobId,
      release,
      generationMetadataContract.admission_policy.job_lease_ttl_ms,
    );
  }

  static releaseGenerationJob(ownerId: string | undefined, jobId: string): boolean {
    return MaxCoreAIClient.admission.releaseJob(ownerId, jobId);
  }

  private static async beginAccountGeneration(
    ownerId: string | undefined,
    endpoint: string,
    request: Record<string, unknown>,
  ): Promise<GenerationIntake | undefined> {
    try {
      const { beginGenerationRequest } =
        await import("./generationLearningCapture.js");
      return await beginGenerationRequest(ownerId, endpoint, request);
    } catch (error) {
      MaxCoreAIClient.cbAbortProbe();
      logger.warn(
        { errorType: error instanceof Error ? error.name : "NonError", endpoint },
        "Could not persist the generation request in the owner's account",
      );
      throw new MaxCoreControlError(
        "Generation request could not be stored in the owner account",
        503,
      );
    }
  }

  private static async failAccountGeneration(
    ownerId: string | undefined,
    generationId: string | undefined,
    failure: "capacity_unavailable" | "maxcore_rejected_request" | "maxcore_generation_unavailable",
  ): Promise<void> {
    if (!generationId) return;
    try {
      const { failGenerationRequest } =
        await import("./generationLearningCapture.js");
      await failGenerationRequest(ownerId, generationId, failure);
    } catch (error) {
      logger.warn(
        { errorType: error instanceof Error ? error.name : "NonError" },
        "Could not update the owner's generation request status",
      );
    }
  }

  // Circuit breaker: after CB_THRESHOLD consecutive network failures/timeouts,
  // open for CB_COOLDOWN_MS and fail fast (null → 503 upstream) instead of
  // stacking 10-min hung sockets. One half-open probe closes it on success.
  private static readonly CB_THRESHOLD = 3;
  private static readonly CB_COOLDOWN_MS = 60_000;
  private static _cbFailures = 0;
  private static _cbOpenUntil = 0;
  private static _cbProbing = false;

  private static cbBlocked(): boolean {
    if (Date.now() < MaxCoreAIClient._cbOpenUntil) return true;
    if (MaxCoreAIClient._cbOpenUntil > 0) {
      // Cooldown elapsed → half-open. Allow exactly one probe at a time.
      if (MaxCoreAIClient._cbProbing) return true;
      MaxCoreAIClient._cbProbing = true;
      return false;
    }
    return false;
  }

  /** Call when the probe (or any call) could not complete an HTTP round-trip
   *  for a reason that is NOT a MaxCore network failure (e.g. bulkhead full).
   *  Frees the half-open probe slot without changing breaker state. */
  private static cbAbortProbe(): void {
    MaxCoreAIClient._cbProbing = false;
  }

  /** Any completed upstream HTTP response (regardless of status code) means
   *  MaxCore is reachable — close the breaker and reset the failure streak. */
  private static cbRecordSuccess(): void {
    MaxCoreAIClient._cbFailures = 0;
    MaxCoreAIClient._cbOpenUntil = 0;
    MaxCoreAIClient._cbProbing = false;
  }

  /**
   * A model-info response is a valid recovery signal only after the local
   * model service has actually finished loading. The API server can answer
   * during its boot window, so a bare 200 (or generic JSON stub) is not enough
   * to close the circuit.
   */
  static recordHealthyModelInfo(): void {
    MaxCoreAIClient.cbRecordSuccess();
  }

  private static cbRecordFailure(path: string): void {
    MaxCoreAIClient._cbFailures++;
    MaxCoreAIClient._cbProbing = false;
    if (MaxCoreAIClient._cbFailures >= MaxCoreAIClient.CB_THRESHOLD) {
      MaxCoreAIClient._cbOpenUntil = Date.now() + MaxCoreAIClient.CB_COOLDOWN_MS;
      logger.warn(
        `[MaxCoreAI] Circuit breaker OPEN after ${MaxCoreAIClient._cbFailures} consecutive failures (last: ${path}) — failing fast for ${MaxCoreAIClient.CB_COOLDOWN_MS / 1000}s`,
      );
      // MaxCore is designed to stay up — a circuit-open is a genuinely unexpected
      // condition.  Report as "warning" (not error) since self-healing is automatic.
      import("../instrument.js")
        .then(({ captureSentryMessage }) => {
          captureSentryMessage(
            "MaxCore circuit breaker opened — unexpected connectivity loss",
            "warning",
            {
              failures: MaxCoreAIClient._cbFailures,
              cooldownMs: MaxCoreAIClient.CB_COOLDOWN_MS,
              lastPath: path,
            },
          );
        })
        .catch(() => { /* instrument not yet loaded — non-fatal */ });
    }
  }

  /**
   * Public snapshot of circuit-breaker state for health/readiness reporting.
   * Exposed so /api/ready can surface an open breaker without requiring
   * log access — a closed breaker with 0 failures means MaxCore is healthy
   * from this process's point of view (it may still be cold/unconfigured;
   * `configured` distinguishes that).
   */
  static getCircuitBreakerState(): {
    configured: boolean;
    open: boolean;
    halfOpen: boolean;
    consecutiveFailures: number;
    openUntil: number | null;
  } {
    const now = Date.now();
    const open = now < MaxCoreAIClient._cbOpenUntil;
    return {
      configured: !!(MC_AI_URL && MC_AI_KEY),
      open,
      halfOpen: !open && MaxCoreAIClient._cbOpenUntil > 0,
      consecutiveFailures: MaxCoreAIClient._cbFailures,
      openUntil: MaxCoreAIClient._cbOpenUntil > 0 ? MaxCoreAIClient._cbOpenUntil : null,
    };
  }

  /**
   * GET a stable named endpoint (suppression applies on permanent failures).
   * Do NOT use this for per-job poll paths — use poll() instead.
   */
  static async get<T = any>(
    endpoint: string,
    ownerId?: string,
  ): Promise<T | null> {
    if (!MC_AI_URL || !MC_AI_KEY) return null;
    const path = endpoint?.startsWith("/api/") ? endpoint : `/api${endpoint}`;
    if (MaxCoreAIClient.isEndpointSuppressed(path)) return null;
    try {
      const r = await fetch(`${MC_AI_URL}${path}`, {
        method: "GET",
        headers: MaxCoreAIClient.authHeaders(),
        // 10 s: metadata GETs should be fast; 60 s caused hung sockets when
        // the API endpoint was unresponsive (returned 0 bytes).
        signal: AbortSignal.timeout(10_000),
        redirect: "manual",
      });
      if (!r?.ok || !MaxCoreAIClient.isJson(r)) {
        if (r?.status === 404 || r?.status === 405) {
          MaxCoreAIClient.suppressEndpoint(path);
        }
        return null;
      }
      const data = (await r?.json()) as T;
      if (ownerId) {
        try {
          const { captureGenerationPoll } = await import("./generationLearningCapture.js");
          await captureGenerationPoll(ownerId, path, data);
        } catch (error) {
          logger.warn(
            { errorType: error instanceof Error ? error.name : "NonError", endpoint: path },
            "Generation poll learning capture unavailable",
          );
        }
      }
      return data;
    } catch (e) {
      logger.debug(`[MaxCoreAI] GET ${path} failed: ${(e as Error).message}`);
      return null;
    }
  }

  /**
   * Poll a per-job status endpoint — NO endpoint suppression, longer timeout.
   * Use for video-job/<jobId> and any other unique-path polling loops.
   * Returns null on any network/HTTP error so the caller can simply continue.
   */
  static async poll<T = any>(
    endpoint: string,
    ownerId?: string,
    timeoutMs = 30_000,
    throwOnError = false,
  ): Promise<T | null> {
    if (!MC_AI_URL || !MC_AI_KEY) return null;
    const path = endpoint.startsWith("/api/") ? endpoint : `/api${endpoint}`;
    try {
      const r = await fetch(`${MC_AI_URL}${path}`, {
        method: "GET",
        headers: MaxCoreAIClient.authHeaders(ownerId),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "manual",
      });
      if (!r?.ok || !MaxCoreAIClient.isJson(r)) {
        await r?.body?.cancel().catch(() => undefined);
        logger.debug(
          `[MaxCoreAI] poll ${path} → HTTP ${r?.status} (${throwOnError ? "failing" : "continuing"})`,
        );
        if (throwOnError) {
          throw new MaxCoreControlError(
            "MaxCore job polling failed",
            r?.ok ? 503 : (r?.status ?? 503),
          );
        }
        return null;
      }
      const data = (await r?.json()) as T;
      if (ownerId) {
        try {
          const { captureGenerationPoll } = await import("./generationLearningCapture.js");
          await captureGenerationPoll(ownerId, path, data);
        } catch (error) {
          logger.warn(
            { errorType: error instanceof Error ? error.name : "NonError", endpoint: path },
            "Generation poll learning capture unavailable",
          );
        }
      }
      return data;
    } catch (e) {
      if (e instanceof MaxCoreControlError) throw e;
      if (throwOnError) {
        throw new MaxCoreControlError("MaxCore job polling unavailable", 503);
      }
      logger.debug(
        `[MaxCoreAI] poll ${path} network error (continuing): ${(e as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Call MaxCore's generation endpoint.
   * - The caller sets the deadline; generation defaults to 10 minutes.
   * - On 503 with circuit-breaker body, waits the suggested retry delay and
   *   retries once before returning null.
   */
  // MaxCore has no server-side timeouts — allow up to 10 min for generation.
  private static readonly GENERATE_TIMEOUT_MS = 600_000;

  static async generate<T = any>(
    endpoint: string,
    body: Record<string, unknown>,
    ownerId?: string,
    timeoutMs = MaxCoreAIClient.GENERATE_TIMEOUT_MS,
    bindOwnerToBody = true,
  ): Promise<T | null> {
    const owner = trustedMaxcoreOwner(ownerId);
    if (bindOwnerToBody) body = bindMaxcoreOwner(body, owner);
    const path = endpoint?.startsWith("/api/") ? endpoint : `/api${endpoint}`;
    const generationRecordId =
      await MaxCoreAIClient.beginAccountGeneration(owner, path, body);

    if (!MC_AI_URL || !MC_AI_KEY) {
      await MaxCoreAIClient.failAccountGeneration(
        owner, generationRecordId?.generationId, "maxcore_generation_unavailable",
      );
      throw new MaxCoreControlError("MaxCore generation is not configured", 503);
    }

    if (MaxCoreAIClient.isEndpointSuppressed(path)) {
      await MaxCoreAIClient.failAccountGeneration(
        owner, generationRecordId?.generationId, "maxcore_generation_unavailable",
      );
      logger.debug(
        `[MaxCoreAI] generate ${path} — skipping (endpoint suppressed)`,
      );
      throw new MaxCoreControlError("MaxCore generation endpoint unavailable", 503);
    }

    // Circuit breaker: fail fast while MaxCore is known-down.
    if (MaxCoreAIClient.cbBlocked()) {
      await MaxCoreAIClient.failAccountGeneration(
        owner, generationRecordId?.generationId, "maxcore_generation_unavailable",
      );
      logger.debug(`[MaxCoreAI] generate ${path} — circuit open, failing fast`);
      throw new MaxCoreControlError("MaxCore generation circuit open", 503);
    }

    // Health-probe fast-fail: if the lightweight ping already confirmed MaxCore
    // is unreachable, don't queue a 600 s hanging socket — return null now.
    // (null → false means "no info yet" → allow through on first call)
    if (MaxCoreAIClient.recentlyUnreachable() && !usesGenerationAwareness(path)) {
      // cbBlocked() may just have reserved the sole half-open probe. This
      // request did not make an HTTP round-trip, so release that reservation;
      // otherwise every later request remains blocked even after cooldown.
      MaxCoreAIClient.cbAbortProbe();
      await MaxCoreAIClient.failAccountGeneration(
        owner, generationRecordId?.generationId, "maxcore_generation_unavailable",
      );
      logger.debug(`[MaxCoreAI] generate ${path} — health probe says unreachable, skipping`);
      throw new MaxCoreControlError("MaxCore generation unavailable", 503);
    }

    // Live-conditioned generation probes the canonical awareness endpoint and
    // lets the actual generation route enforce capability. Cached model-info
    // readiness must not prevent an independently healthy awareness request.

    // Bounded per-owner fair queue: one account cannot fill every execution
    // slot, and overload fails explicitly instead of growing a waiter list.
    const releaseSlot = await MaxCoreAIClient.acquireSlot(owner);
    if (!releaseSlot) {
      await MaxCoreAIClient.failAccountGeneration(
        owner,
        generationRecordId?.generationId,
        "capacity_unavailable",
      );
      // Not a MaxCore failure — free the half-open probe slot if we held it.
      MaxCoreAIClient.cbAbortProbe();
      logger.warn(`[MaxCoreAI] generate ${path} — fair admission full or timed out`);
      throw new MaxCoreControlError("MaxCore generation capacity unavailable", 503);
    }

    let retainedForJob = false;
    try {
      const attempt = async (): Promise<{ r: Response; text: string } | null> => {
        let conditioned: Record<string, unknown>;
        try {
          conditioned = await prepareGenerationAwareness(path, body);
          if (usesGenerationAwareness(path)) {
            conditioned = await prepareCognitiveGenerationRequest(conditioned, owner);
          }
          // Direct service callers bypass the HTTP proxy; clamp to the same
          // live MaxCore text/image/video budgets before sending.
          conditioned = await applyMaxcoreGenerationLimits(path, conditioned);
        } catch (error) {
          MaxCoreAIClient.cbAbortProbe();
          throw error;
        }
        try {
          const r = await sendThroughRestart(() => fetch(`${MC_AI_URL}${path}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...MaxCoreAIClient.authHeaders(owner),
              ...(generationRecordId
                ? {
                    "X-MaxBooster-Generation-Metadata":
                      JSON.stringify(generationRecordId.metadata),
                  }
                : {}),
            },
            body: JSON.stringify(conditioned),
            signal: AbortSignal.timeout(timeoutMs),
            redirect: "manual",
          }));
          const text = await r.text();
          return { r, text };
        } catch (e) {
          logger.debug(
            `[MaxCoreAI] generate ${path} network error: ${(e as Error).message}`,
          );
          return null;
        }
      };

      let result = await attempt();

      // Retry once on 503 circuit-breaker — wait the suggested cooldown then try again
      if (result && result.r.status === 503 && /circuit breaker open/i.test(result.text)) {
        const retryMs = parseCbRetryMs(result.text);
        logger.debug(
          `[MaxCoreAI] generate ${path} — 503 circuit-breaker, retrying in ${retryMs}ms`,
        );
        await new Promise((res) => setTimeout(res, retryMs));
        result = await attempt();
      }

      if (!result) {
        MaxCoreAIClient.cbRecordFailure(path);
        throw new MaxCoreControlError("MaxCore generation transport unavailable", 503);
      }

      // Any completed HTTP response (even non-2xx) proves MaxCore is reachable.
      MaxCoreAIClient.cbRecordSuccess();

      const { r, text } = result;
      if (r.status === 503) {
        throw new MaxCoreControlError("MaxCore generation dependency unavailable", 503);
      }

      if (r.ok && MaxCoreAIClient.isJson(r)) {
        try {
          const data = JSON.parse(text);
          MaxCoreAIClient._remoteAvailable = true;
          MaxCoreAIClient._endpointSuppressed.delete(path);
          logger.debug(`[MaxCoreAI] generate ${path} → success`);
          const captured = await captureGeneration(
            owner,
            path,
            body,
            data as T,
            generationRecordId,
          );
          const jobId = pendingGenerationJobId(data);
          if (owner && jobId) {
            retainedForJob = MaxCoreAIClient.retainGenerationJob(
              owner,
              jobId,
              releaseSlot,
            );
          }
          return captured;
        } catch {
          throw new MaxCoreControlError("Invalid MaxCore generation response", 503);
        }
      }

      const failReason = `HTTP ${r.status}`;
      logger.debug(
        `[MaxCoreAI] generate ${path} → ${failReason} — returning null`,
      );
      if (r.status === 404 || r.status === 405) {
        MaxCoreAIClient._endpointSuppressed.set(
          path,
          Date.now() + MaxCoreAIClient.ENDPOINT_SUPPRESS_MS,
        );
      }
      // HTTP error responses mean MaxCore is up (responding) — not a CB event.
      throw new MaxCoreControlError("MaxCore generation failed", r.status >= 400 ? r.status : 503);
    } catch (error) {
      const failure =
        error instanceof MaxCoreControlError &&
        error.status >= 400 &&
        error.status < 500
          ? "maxcore_rejected_request"
          : "maxcore_generation_unavailable";
      await MaxCoreAIClient.failAccountGeneration(
        owner,
        generationRecordId?.generationId,
        failure,
      );
      throw error;
    } finally {
      if (!retainedForJob) releaseSlot();
    }
  }

  /**
   * Infer via the local MaxCore subsystem.
   * - Inference defaults to a 10-minute deadline.
   * - On 503 with circuit-breaker body, waits the suggested retry delay and
   *   retries once before returning null.
   */
  // MaxCore has no server-side timeouts — allow up to 10 min for inference.
  private static readonly INFER_TIMEOUT_MS = 600_000;

  static async infer<T = any>(
    endpoint: string,
    body: Record<string, unknown>,
    ownerId?: string,
  ): Promise<T | null> {
    const owner = trustedMaxcoreOwner(ownerId);
    body = bindMaxcoreOwner(body, owner);
    const path = endpoint.startsWith("/api/") ? endpoint : `/api${endpoint}`;
    const generationRecordId =
      await MaxCoreAIClient.beginAccountGeneration(owner, path, body);
    if (!MC_AI_URL || !MC_AI_KEY) {
      await MaxCoreAIClient.failAccountGeneration(
        owner, generationRecordId?.generationId, "maxcore_generation_unavailable",
      );
      throw new MaxCoreControlError("MaxCore inference is not configured", 503);
    }

    if (MaxCoreAIClient.isEndpointSuppressed(path)) {
      await MaxCoreAIClient.failAccountGeneration(
        owner, generationRecordId?.generationId, "maxcore_generation_unavailable",
      );
      logger.debug(
        `[MaxCoreAI] infer ${path} — skipping (endpoint suppressed, using fallback)`,
      );
      throw new MaxCoreControlError("MaxCore inference endpoint unavailable", 503);
    }

    // Circuit breaker: fail fast while MaxCore is known-down.
    if (MaxCoreAIClient.cbBlocked()) {
      await MaxCoreAIClient.failAccountGeneration(
        owner, generationRecordId?.generationId, "maxcore_generation_unavailable",
      );
      logger.debug(`[MaxCoreAI] infer ${path} — circuit open, failing fast`);
      throw new MaxCoreControlError("MaxCore inference circuit open", 503);
    }

    // Health-probe fast-fail: avoids queuing a 600 s hanging socket when the
    // lightweight ping already confirmed MaxCore is unreachable.
    if (MaxCoreAIClient.recentlyUnreachable() && !usesGenerationAwareness(path)) {
      // Do not leak the half-open reservation when the cached health result
      // fast-fails before an HTTP request is attempted.
      MaxCoreAIClient.cbAbortProbe();
      await MaxCoreAIClient.failAccountGeneration(
        owner, generationRecordId?.generationId, "maxcore_generation_unavailable",
      );
      logger.debug(`[MaxCoreAI] infer ${path} — health probe says unreachable, skipping`);
      throw new MaxCoreControlError("MaxCore inference unavailable", 503);
    }

    // MaxCore owns the canonical context and inference; attach its live
    // receipt after bulkhead admission, including before a circuit retry.

    // Share the same bounded per-owner admission gate with generation calls.
    const releaseSlot = await MaxCoreAIClient.acquireSlot(owner);
    if (!releaseSlot) {
      await MaxCoreAIClient.failAccountGeneration(
        owner,
        generationRecordId?.generationId,
        "capacity_unavailable",
      );
      // Not a MaxCore failure — free the half-open probe slot if we held it.
      MaxCoreAIClient.cbAbortProbe();
      logger.warn(`[MaxCoreAI] infer ${path} — fair admission full or timed out`);
      throw new MaxCoreControlError("MaxCore inference capacity unavailable", 503);
    }

    let retainedForJob = false;
    try {
      const attempt = async (): Promise<{ r: Response; text: string } | null> => {
        let conditioned: Record<string, unknown>;
        try {
          conditioned = await prepareGenerationAwareness(path, body);
          if (usesGenerationAwareness(path)) {
            conditioned = await prepareCognitiveGenerationRequest(conditioned, owner);
          }
          // Direct service callers bypass the HTTP proxy; clamp to the same
          // live MaxCore text/image/video budgets before sending.
          conditioned = await applyMaxcoreGenerationLimits(path, conditioned);
        } catch (error) {
          MaxCoreAIClient.cbAbortProbe();
          throw error;
        }
        try {
          const r = await sendThroughRestart(() => fetch(`${MC_AI_URL}${path}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...MaxCoreAIClient.authHeaders(owner),
              ...(generationRecordId
                ? {
                    "X-MaxBooster-Generation-Metadata":
                      JSON.stringify(generationRecordId.metadata),
                  }
                : {}),
            },
            body: JSON.stringify(conditioned),
            signal: AbortSignal.timeout(MaxCoreAIClient.INFER_TIMEOUT_MS),
            redirect: "manual",
          }));
          const text = await r.text();
          return { r, text };
        } catch (e) {
          logger.debug(
            `[MaxCoreAI] infer ${path} network error: ${(e as Error).message}`,
          );
          return null;
        }
      };

      let result = await attempt();

      // Retry once on 503 circuit-breaker — wait the suggested cooldown then try again
      if (result && result.r.status === 503 && /circuit breaker open/i.test(result.text)) {
        const retryMs = parseCbRetryMs(result.text);
        logger.debug(
          `[MaxCoreAI] infer ${path} — 503 circuit-breaker, retrying in ${retryMs}ms`,
        );
        await new Promise((res) => setTimeout(res, retryMs));
        result = await attempt();
      }

      if (!result) {
        MaxCoreAIClient.cbRecordFailure(path);
        throw new MaxCoreControlError("MaxCore inference transport unavailable", 503);
      }

      // Any completed HTTP response (even non-2xx) proves MaxCore is reachable.
      MaxCoreAIClient.cbRecordSuccess();

      const { r, text } = result;
      if (r.status === 503) {
        throw new MaxCoreControlError("MaxCore inference dependency unavailable", 503);
      }

      if (r.ok && MaxCoreAIClient.isJson(r)) {
        try {
          const data = JSON.parse(text);
          logger.debug(`[MaxCoreAI] infer ${path} → success`);
          MaxCoreAIClient._remoteAvailable = true;
          MaxCoreAIClient._endpointSuppressed.delete(path);
          const captured = await captureGeneration(
            owner,
            path,
            body,
            data as T,
            generationRecordId,
          );
          const jobId = pendingGenerationJobId(data);
          if (owner && jobId) {
            retainedForJob = MaxCoreAIClient.retainGenerationJob(
              owner,
              jobId,
              releaseSlot,
            );
          }
          return captured;
        } catch {
          throw new MaxCoreControlError("Invalid MaxCore inference response", 503);
        }
      }

      const failReason = `HTTP ${r.status}`;
      logger.debug(
        `[MaxCoreAI] infer ${path} → ${failReason} — returning null`,
      );
      if (r.status === 404 || r.status === 405) {
        MaxCoreAIClient._endpointSuppressed.set(
          path,
          Date.now() + MaxCoreAIClient.ENDPOINT_SUPPRESS_MS,
        );
      }
      // HTTP error responses mean MaxCore is up — not a CB event.
      throw new MaxCoreControlError("MaxCore inference failed", r.status >= 400 ? r.status : 503);
    } catch (error) {
      const failure =
        error instanceof MaxCoreControlError &&
        error.status >= 400 &&
        error.status < 500
          ? "maxcore_rejected_request"
          : "maxcore_generation_unavailable";
      await MaxCoreAIClient.failAccountGeneration(
        owner,
        generationRecordId?.generationId,
        failure,
      );
      throw error;
    } finally {
      if (!retainedForJob) releaseSlot();
    }
  }
}

/**
 * Check MaxCore availability using the lightweight model-info endpoint.
 * This is a metadata GET — it never queues AI work on MaxCore's side.
 * Returns true if MaxCore responded with 2xx.
 */
async function pingMaxCoreHealth(): Promise<boolean> {
  if (!MC_AI_URL || !MC_AI_KEY) return false;
  try {
    const r = await fetch(`${MC_AI_URL}/api/platform/model/info`, {
      method: "GET",
      headers: { Authorization: `Bearer ${MC_AI_KEY}` },
      // 10 s: if MaxCore's API is working it responds in <1 s.
      // 60 s was longer than the 55 s poll interval, so timed-out pings were
      // always in-flight, permanently setting _remoteAvailable = false and
      // causing generate/infer to fast-fail even when the server is alive.
      signal: AbortSignal.timeout(10_000),
      redirect: "manual",
    });
    // A 2xx is not sufficient: the Node API has a boot-time stub and an SPA
    // catch-all. Require the real Python model-info contract and a way to create
    // (trained weights or the live composer) before this response is allowed to
    // release a half-open circuit.
    const ct = r.headers.get("content-type") ?? "";
    if (
      !r.ok ||
      (!ct.includes("application/json") && !ct.includes("text/json"))
    ) {
      return false;
    }
    const info = await r.json() as Record<string, unknown>;
    return (
      info !== null &&
      typeof info === "object" &&
      (info.generation_ready === true || info.model_ready === true) &&
      Array.isArray(info.platform_endpoints)
    );
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    // Distinguish "API endpoint hangs / timed out" (server up, API broken)
    // from "connection refused" (server fully down).
    if (msg.includes("timed out") || msg.includes("The operation was aborted")) {
      logger.debug("[MaxCoreAI] Health ping: server reachable but API not responding (timeout)");
    }
    return false;
  }
}

/**
 * Liveness monitor for the local MaxCore subsystem (55 s poll).
 * MaxCore runs in-process under supervision — this is NOT a remote keepalive;
 * it only tracks availability across the child's boot/crash-respawn window
 * and fires onReconnect so deferred work (e.g. BeatMoneyLoop) reschedules.
 */
export function startMaxCoreLLMWarmth(): void {
  if (!MC_AI_URL || !MC_AI_KEY) return;

  const WARMTH_INTERVAL_MS = 55_000;
  let _consecutiveFailures = 0;

  const pingWithTracking = () => {
    pingMaxCoreHealth().then((ok) => {
      if (ok) {
        const wasDown = _consecutiveFailures > 0;
        if (wasDown) {
          logger.info(`[MaxCoreAI] ✅ MaxCore reconnected after ${_consecutiveFailures} failed ping(s)`);
        }
        _consecutiveFailures = 0;
        MaxCoreAIClient._remoteAvailable = true;
        // This is a real, authenticated model-info response that confirms it can
        // create (not merely a reachable API process), so it is safe to release
        // a half-open breaker without issuing live inference.
        MaxCoreAIClient.recordHealthyModelInfo();
        // Notify registered subsystems (e.g. BeatMoneyLoop) so they can
        // reschedule work that was deferred while MaxCore was unreachable.
        if (wasDown && MaxCoreAIClient.onReconnect) {
          try { MaxCoreAIClient.onReconnect(); } catch { /* non-fatal */ }
        }
        logger.debug("[MaxCoreAI] Health ping → MaxCore alive ✅");
      } else {
        _consecutiveFailures++;
        // Log first failure immediately, then only every 10th to avoid
        // flooding the console while the local child restarts.
        if (_consecutiveFailures === 1 || _consecutiveFailures % 10 === 0) {
          logger.warn(
            `[MaxCoreAI] Health ping failed (failure #${_consecutiveFailures}) — local MaxCore child not responding (supervisor will respawn it)`,
          );
        }
      }
    });
  };

  // First health check after 5 s
  const firstPing = setTimeout(pingWithTracking, 5_000);
  if (firstPing?.unref) firstPing.unref();

  const t = setInterval(pingWithTracking, WARMTH_INTERVAL_MS);
  if (t?.unref) t.unref();

  logger.info(
    "[MaxCoreAI] Health pinger started — polling /api/platform/model/info every 55s (10s timeout)",
  );
}

if (MC_AI_URL && MC_AI_KEY) {
  logger.info(
    `[MaxCoreAI] Configured — local subsystem: ${MC_AI_URL} | MaxCore is the only AI source`,
  );
  // No wake ping needed: MaxCore is an in-process child whose lifecycle is
  // owned by the local supervisor. The 55s liveness monitor tracks readiness.
} else {
  logger.warn(
    "[MaxCoreAI] Local MaxCore disabled or no channel key — all generate/infer calls will return null",
  );
}
