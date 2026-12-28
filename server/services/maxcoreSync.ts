/**
 * MaxCore Sync Service
 *
 * Manages the active connection between Max Booster and the MaxCore / PDIM
 * triangle:
 *
 *   1. Boot-time health probe — logs PDIM + MaxCore reachability on startup.
 *   2. Periodic state sync — reads MaxCore's authoritative model states for
 *      health/telemetry without copying weights into local models.
 *   3. Training feedback push — pushes owner-scoped engagement signals to both
 *      MaxCore's owner-scoped curriculum; the PDIM list is pending transport
 *      only when MaxCore does not acknowledge storage.
 */

import { logger } from "../logger.js";
import { getPdimClient, isPdimConfigured } from "../lib/pdimClient.js";
import {
  getMaxcoreAdminHeaders,
  getMaxcoreGenerationKey,
  getMaxcoreOrigin,
} from "./maxcoreConnector.js";
import {
  isMediaOutputModality,
  isOutputModality,
  MEDIA_OUTPUT_MODALITIES,
  type MediaOutputModality,
  type OutputModality,
} from "@shared/types/multimodalGeneration.js";

// ── Timeout-guarded fetch: adds a 10s default signal so no outbound HTTP call
// can hold the event loop indefinitely.  Per-call signal overrides this default.
const timedFetch = (
  url: string | URL | Request,
  init: RequestInit = {},
): Promise<Response> =>
  fetch(url, { signal: AbortSignal.timeout(10_000), ...init });

// Resolved through the shared connector (single MaxCore contract boundary).
const AI_SERVER_URL = getMaxcoreOrigin();
const AI_SERVER_KEY = getMaxcoreGenerationKey();
const AI_SERVER_ADMIN_HEADERS = getMaxcoreAdminHeaders();
// Training feedback uses the same supervised local MaxCore subsystem. Old
// peer URLs and peer credentials are never consulted.
const PEER_NODE = AI_SERVER_URL;
const MBS_KEY = AI_SERVER_KEY;

// Sync every 10 minutes — aligned with the continuous training session cycle.
// Each training session takes ~10 real minutes and produces 10 simulated years
// of experience; pulling weights after each session keeps Max Booster models
// continuously up to date with the latest MaxCore-trained intelligence.
const SYNC_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
const HEALTH_TIMEOUT = 6_000;
const INFER_TIMEOUT = 10_000;

// Pending training feedback is replayed in bounded batches. A failed entry
// stays at the head of the queue so the next cycle retries it in order.
const TRAINING_FEEDBACK_QUEUE = "mbs:training:feedback";
const TRAINING_FEEDBACK_REJECTED = `${TRAINING_FEEDBACK_QUEUE}:rejected`;
const TRAINING_FEEDBACK_REPLAY_BATCH = 25;
const TRAINING_FEEDBACK_REPLAY_INTERVAL_MS = 5 * 60 * 1000;

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function fetchMaxCore<T = any>(
  endpoint: string,
  opts: {
    method?: string;
    body?: unknown;
    key?: "peer" | "admin";
    timeout?: number;
  } = {},
): Promise<{ ok: boolean; data: T | null; status?: number }> {
  const url = opts?.key === "peer" ? PEER_NODE : AI_SERVER_URL;
  const authHeaders =
    opts?.key === "peer"
      ? { Authorization: `Bearer ${MBS_KEY}` }
      : opts?.key === "admin"
        ? AI_SERVER_ADMIN_HEADERS
        : { Authorization: `Bearer ${AI_SERVER_KEY}` };
  if (!url || Object.values(authHeaders).every((value) => !value))
    return { ok: false, data: null };
  try {
    const init: RequestInit = {
      method: opts.method || "GET",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
      },
      signal: AbortSignal.timeout(opts?.timeout ?? INFER_TIMEOUT),
    };
    if (opts?.body !== undefined) init.body = JSON.stringify(opts?.body);
    const r = await timedFetch(`${url}${endpoint}`, init);
    if (!r?.ok) return { ok: false, data: null, status: r.status };
    const text = await r?.text().catch(() => null);
    if (!text) return { ok: false, data: null, status: r.status };
    try {
      const data = JSON.parse(text) as T;
      return { ok: true, data, status: r.status };
    } catch {
      logger.debug(
        `[MaxCoreSync] ${endpoint} JSON parse failed — body: ${text?.slice(0, 120)}`,
      );
      return { ok: false, data: null, status: r.status };
    }
  } catch (networkErr) {
    logger.debug(
      `[MaxCoreSync] ${endpoint} network error: ${(networkErr as Error).message ?? String(networkErr)}`,
    );
    return { ok: false, data: null };
  }
}

async function pdimRpush(
  key: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  if (!isPdimConfigured()) return false;
  try {
    const client = getPdimClient();
    await client.rpush(
      key,
      JSON.stringify({ ...payload, ts: Date.now() }),
    );
    return true;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err?.message : String(err) }, `[MaxCoreSync] PDIM rpush to ${key} failed:`,
    );
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Boot-time health probe
// ─────────────────────────────────────────────────────────────────────────────

async function probeConnectivity(): Promise<void> {
  // PDIM
  if (isPdimConfigured()) {
    // Use native fetch to probe PDIM — NOT getPdimClient().ping().
    // The exec()-based ping queues a 4 s AbortSignal request on a cold PDIM
    // and generates "exec error [PING]" warnings.  Native fetch bypasses the
    // exec chain entirely and is the same approach used by waitForPdimReady().
    const pdimUrl = process.env.PDIM_HTTP_EXEC_URL || process.env.PDIM_EXEC_URL || "";
    const pdimToken = process.env.PDIM_BEARER_TOKEN || process.env.PDIM_EXEC_TOKEN || "";
    try {
      const res = await fetch(pdimUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${pdimToken}` },
        body: JSON.stringify({ cmd: "PING", args: [] }),
        signal: AbortSignal.timeout(5_000),
        redirect: "manual",
      });
      if (res.ok) {
        logger.info("[MaxCoreSync] PDIM ✅ reachable — Redis-compatible layer active");
      } else {
        logger.info(`[MaxCoreSync] PDIM ⚠️ local server still initialising (HTTP ${res.status}) — will retry`);
      }
    } catch (err) {
      logger.info(
        `[MaxCoreSync] PDIM ⚠️ not yet reachable (${(err as Error).message}) — will retry`,
      );
    }
  } else {
    logger.warn(
      "[MaxCoreSync] PDIM not configured — PDIM_HTTP_EXEC_URL / PDIM_BEARER_TOKEN missing",
    );
  }

  // MaxCore inference node
  if (AI_SERVER_URL && AI_SERVER_KEY) {
    const { ok } = await fetchMaxCore("/api/health", {
      timeout: HEALTH_TIMEOUT,
    });
    if (ok) {
      logger.info(
        `[MaxCoreSync] MaxCore inference ✅ reachable — ${AI_SERVER_URL}`,
      );
    } else {
      logger.warn(
        `[MaxCoreSync] MaxCore inference ⚠️ unreachable — ${AI_SERVER_URL} (will retry on first inference request)`,
      );
    }
  } else {
    logger.warn(
      "[MaxCoreSync] MaxCore inference not configured — AI_SERVER_URL / AI_SERVER_KEY missing",
    );
  }

  // Local training route
  if (PEER_NODE && MBS_KEY) {
    const { ok } = await fetchMaxCore("/api/health", {
      key: "peer",
      timeout: HEALTH_TIMEOUT,
    });
    if (ok) {
      logger.info(`[MaxCoreSync] Local training route ✅ reachable`);
    } else {
      logger.warn(
        `[MaxCoreSync] Local training route ⚠️ unreachable — ${PEER_NODE}`,
      );
    }
  } else {
    logger.warn("[MaxCoreSync] Local MaxCore training route is disabled");
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. State sync — MaxCore remains the sole owner of trained weights
// ─────────────────────────────────────────────────────────────────────────────

const MODEL_ENDPOINTS: Array<{ name: string; endpoint: string }> = [
  { name: "social_base", endpoint: "/api/models/social/state" },
  { name: "advertising_base", endpoint: "/api/models/advertising/state" },
  { name: "content_base", endpoint: "/api/models/content/state" },
  { name: "engagement_base", endpoint: "/api/models/engagement/state" },
];

export interface MaxCoreModelStateSnapshot {
  syncedAt: string;
  states: Record<string, Record<string, unknown>>;
}

let latestStateSnapshot: MaxCoreModelStateSnapshot | null = null;

export function getMaxCoreModelStateSnapshot(): MaxCoreModelStateSnapshot | null {
  return latestStateSnapshot;
}

async function syncStatesFromMaxCore(): Promise<number> {
  if (!AI_SERVER_URL || Object.keys(AI_SERVER_ADMIN_HEADERS).length === 0) {
    logger.debug("[MaxCoreSync] State sync skipped — MaxCore not configured");
    latestStateSnapshot = null;
    return 0;
  }

  const states: Record<string, Record<string, unknown>> = {};
  logger.info("[MaxCoreSync] Refreshing authoritative MaxCore model states…");

  for (const { name, endpoint } of MODEL_ENDPOINTS) {
    const result = await fetchMaxCore<unknown>(endpoint, {
      key: "admin",
      timeout: 15_000,
    });
    if (!result.ok || !isRecord(result.data)) {
      throw new Error(
        `MaxCore state endpoint ${endpoint} unavailable or invalid (status ${
          result.status ?? "no-response"
        })`,
      );
    }
    states[name] = result.data;
  }

  latestStateSnapshot = {
    syncedAt: new Date().toISOString(),
    states,
  };
  logger.info(
    `[MaxCoreSync] Refreshed ${Object.keys(states).length} authoritative model states`,
  );
  return Object.keys(states).length;
}

async function syncWeightsFromMaxCore(): Promise<void> {
  try {
    await syncStatesFromMaxCore();
  } catch (error) {
    latestStateSnapshot = null;
    logger.warn(
      { err: error },
      "[MaxCoreSync] Authoritative model-state refresh failed",
    );
    return;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Training feedback push
// ─────────────────────────────────────────────────────────────────────────────

export type TrainingMediaModality = MediaOutputModality;

export interface TrainingMediaFeedback {
  modality: TrainingMediaModality;
  engagement_rate: number;
  asset_id?: string;
  script_id?: string;
  style_tags?: string[];
}

export interface TrainingFeedbackPayload {
  user_id: string;
  feedback_id?: string;
  source: string;
  trigger: string;
  engagement_rate: number;
  platform: string;
  content_type: string;
  hook_type: string;
  media_type: string;
  curriculum_hint: string;
  dispatched_at: string;
  modality?: OutputModality;
  primary?: boolean;
  media?: TrainingMediaFeedback[];
}

function trainingFeedbackAcknowledged(value: unknown, userId: string): boolean {
  return (
    isRecord(value) &&
    value.ok === true &&
    value.curriculum === "recorded" &&
    value.user_id === userId
  );
}

const TRAINING_MEDIA_MODALITIES = new Set<TrainingMediaModality>(
  MEDIA_OUTPUT_MODALITIES,
);

function boundedText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim().slice(0, 128);
  return text || undefined;
}

/** A measured rate must be a real number. Never coerce null or "" to 0. */
function measuredRate(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a measured number in 0..10000`);
  }
  if (value < 0 || value > 10_000) {
    throw new Error(`${label} must be in 0..10000`);
  }
  return value;
}

/** Validate media paths before transport, so a bad row cannot half-save. */
function normalizeTrainingMedia(value: unknown): TrainingMediaFeedback[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 3) {
    throw new Error(
      "MaxCore training feedback media must be an array of at most 3 entries",
    );
  }
  return value.map((entry) => {
    if (!isRecord(entry)) {
      throw new Error("Each MaxCore media feedback entry must be an object");
    }
    const modality = entry.modality;
    if (!isMediaOutputModality(modality) || !TRAINING_MEDIA_MODALITIES.has(modality)) {
      throw new Error(
        "MaxCore media feedback modality must be image, audio, or video",
      );
    }
    const engagementRate = measuredRate(
      entry.engagement_rate,
      "MaxCore media feedback engagement_rate",
    );
    const styleTags = Array.isArray(entry.style_tags)
      ? entry.style_tags
          .filter((tag): tag is string => typeof tag === "string")
          .map((tag) => tag.trim().slice(0, 64))
          .filter(Boolean)
          .slice(0, 12)
      : [];
    const assetId = boundedText(entry.asset_id);
    const scriptId = boundedText(entry.script_id);
    return {
      modality,
      engagement_rate: engagementRate,
      ...(assetId ? { asset_id: assetId } : {}),
      ...(scriptId ? { script_id: scriptId } : {}),
      ...(styleTags.length ? { style_tags: styleTags } : {}),
    };
  });
}

function isTrainingFeedbackPayload(
  value: unknown,
): value is TrainingFeedbackPayload {
  return (
    isRecord(value) &&
    typeof value.user_id === "string" &&
    value.user_id.trim() !== ""
  );
}

/**
 * Send one enriched feedback payload to MaxCore and report whether the owner
 * curriculum acknowledged storage. Delivery never queues; the caller decides.
 */
async function deliverTrainingFeedback(
  enriched: TrainingFeedbackPayload,
  ownerId: string,
): Promise<boolean> {
  const peerIsPdim = PEER_NODE?.startsWith("pdim://");
  if (PEER_NODE && MBS_KEY && !peerIsPdim) {
    try {
      const r = await timedFetch(`${PEER_NODE}/api/train/feedback`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${MBS_KEY}`,
        },
        body: JSON.stringify(enriched),
        signal: AbortSignal.timeout(5_000),
      });
      const acknowledgement = r?.ok
        ? await r.json().catch(() => null)
        : null;
      if (
        r?.ok &&
        trainingFeedbackAcknowledged(acknowledgement, ownerId)
      ) {
        const rate =
          typeof enriched.engagement_rate === "number"
            ? enriched.engagement_rate
            : 0;
        logger.info(
          `[MaxCoreSync] Training feedback sent — ${enriched.platform} ` +
            `${enriched.content_type} at ${rate.toFixed(2)}% engagement`,
        );
        return true;
      }
      logger.warn(
        `[MaxCoreSync] Local MaxCore did not confirm owner curriculum storage (HTTP ${r?.status ?? "unavailable"})`,
      );
    } catch {
      logger.warn("[MaxCoreSync] Local MaxCore training route unavailable");
    }
  }

  // The local generation and training routes share one MaxCore origin.
  if (
    AI_SERVER_URL &&
    AI_SERVER_KEY &&
    AI_SERVER_URL !== PEER_NODE
  ) {
    const result = await fetchMaxCore("/api/train/feedback", {
      method: "POST",
      body: enriched,
      timeout: 3_000,
    });
    if (trainingFeedbackAcknowledged(result.data, ownerId)) {
      return true;
    }
    logger.warn(
      `[MaxCoreSync] Inference server did not confirm owner curriculum storage (HTTP ${result.status ?? "unavailable"})`,
    );
  }

  return false;
}

/**
 * Push a measured positive outcome to MaxCore. PDIM is a pending queue only
 * when MaxCore does not acknowledge storage; queue acceptance is not training.
 */
export async function pushTrainingFeedback(
  payload: TrainingFeedbackPayload,
): Promise<void> {
  if (typeof payload.user_id !== "string" || payload.user_id.trim() === "") {
    throw new Error("MaxCore training feedback requires an owner user_id");
  }
  const media = normalizeTrainingMedia(payload.media);
  if (payload.primary === false && media.length === 0) {
    throw new Error(
      "MaxCore media feedback requires at least one media entry when primary is false",
    );
  }
  const modality = payload.modality ?? "text";
  if (!isOutputModality(modality)) {
    throw new Error(
      "MaxCore training feedback modality must be text, image, audio, or video",
    );
  }
  measuredRate(payload.engagement_rate, "MaxCore training feedback engagement_rate");
  const enriched: TrainingFeedbackPayload = {
    ...payload,
    modality,
    ...(payload.primary === false ? { primary: false } : {}),
    ...(media.length ? { media } : {}),
    source_node: "maxbooster",
    version: "1.0",
  } as TrainingFeedbackPayload & { source_node: string; version: string };
  if (await deliverTrainingFeedback(enriched, payload.user_id)) return;

  const queuedForPendingDelivery = await pdimRpush(
    TRAINING_FEEDBACK_QUEUE,
    { ...enriched },
  );
  throw new Error(
    queuedForPendingDelivery
      ? "MaxCore did not acknowledge curriculum storage; feedback remains pending in PDIM"
      : "MaxCore training feedback is unavailable and no PDIM pending queue accepted the event",
  );
}

let _replayInFlight: Promise<number> | null = null;

/**
 * Retry pending feedback in order. Entries are removed only after MaxCore
 * acknowledges owner curriculum storage. The first failed entry stops the
 * batch so later entries keep their order and are not skipped. An entry that
 * can never be delivered is moved to a list of its own.
 */
export async function replayPendingTrainingFeedback(): Promise<number> {
  if (!isPdimConfigured()) return 0;
  if (_replayInFlight) return _replayInFlight;

  const replay = (async (): Promise<number> => {
    let replayed = 0;
    try {
      const client = getPdimClient();
      const entries = await client.lrange(
        TRAINING_FEEDBACK_QUEUE,
        0,
        TRAINING_FEEDBACK_REPLAY_BATCH - 1,
      );
      for (const raw of entries) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = undefined;
        }
        if (!isTrainingFeedbackPayload(parsed)) {
          // It can never be delivered, and everything behind it would wait for
          // ever. Keep it aside for a look, in this order so it cannot be lost.
          await client.rpush(TRAINING_FEEDBACK_REJECTED, raw);
          await client.ltrim(TRAINING_FEEDBACK_REJECTED, -500, -1);
          await client.lrem(TRAINING_FEEDBACK_QUEUE, 1, raw);
          logger.warn("[MaxCoreSync] Unusable training feedback (no owner or not readable) was set aside");
          continue;
        }
        const delivered = await deliverTrainingFeedback(
          parsed,
          parsed.user_id,
        );
        if (!delivered) break;
        await client.lrem(TRAINING_FEEDBACK_QUEUE, 1, raw);
        replayed += 1;
      }
      if (replayed > 0) {
        logger.info(
          `[MaxCoreSync] Replayed ${replayed} pending training feedback entr${replayed === 1 ? "y" : "ies"}`,
        );
      }
      return replayed;
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err?.message : String(err) },
        "[MaxCoreSync] Pending training feedback replay failed:",
      );
      return replayed;
    } finally {
      _replayInFlight = null;
    }
  })();
  _replayInFlight = replay;
  return replay;
}

// ─────────────────────────────────────────────────────────────────────────────
// On-demand sync (called by baseModelTrainer before synthetic seeding)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Pull model weights from MaxCore immediately (no timer — used at training
 * boot time so MaxCore weights are present before local fallback runs).
 * Returns the number of models successfully synced.
 */
export async function syncWeightsNow(): Promise<number> {
  return syncStatesFromMaxCore();
}

// ─────────────────────────────────────────────────────────────────────────────
// Service lifecycle
// ─────────────────────────────────────────────────────────────────────────────

let _syncTimer: NodeJS.Timeout | null = null;
let _initialSyncTimer: NodeJS.Timeout | null = null;
let _replayTimer: NodeJS.Timeout | null = null;

export async function initMaxCoreSync(): Promise<void> {
  // 1. Health probe (non-blocking — don't hold up server startup)
  probeConnectivity().catch((err) =>
    logger.warn({ err: err instanceof Error ? err?.message : String(err) }, "[MaxCoreSync] Connectivity probe error:",
    ),
  );

  // 2. Initial weight sync after 15 s — MaxCore is a local in-process child
  //    that binds within seconds of boot; no remote wake-up window applies.
  _initialSyncTimer = setTimeout(() => {
    _initialSyncTimer = null;
    syncWeightsFromMaxCore()
      .catch((err) =>
        logger.warn({ err: err instanceof Error ? err?.message : String(err) }, "[MaxCoreSync] Initial weight sync error:",
        ),
      )
      .finally(() => {
        replayPendingTrainingFeedback().catch((err) =>
          logger.warn({ err: err instanceof Error ? err?.message : String(err) }, "[MaxCoreSync] Initial feedback replay error:",
          ),
        );
      });
  }, 15_000);
  // Background maintenance must never hold the process open during shutdown.
  _initialSyncTimer.unref();

  // 3. Periodic weight sync every 10 min (aligned with each training session)
  _syncTimer = setInterval(() => {
    syncWeightsFromMaxCore().catch((err) =>
      logger.warn({ err: err instanceof Error ? err?.message : String(err) }, "[MaxCoreSync] Periodic weight sync error:",
      ),
    );
  }, SYNC_INTERVAL_MS);
  _syncTimer.unref();

  // 4. Pending feedback replay — retry entries that MaxCore did not
  //    acknowledge, in order, without duplicating stored signals.
  _replayTimer = setInterval(() => {
    replayPendingTrainingFeedback().catch((err) =>
      logger.warn({ err: err instanceof Error ? err?.message : String(err) }, "[MaxCoreSync] Periodic feedback replay error:",
      ),
    );
  }, TRAINING_FEEDBACK_REPLAY_INTERVAL_MS);
  _replayTimer.unref();

  logger.info(
    "[MaxCoreSync] Initialized — health probe running, authoritative state refresh scheduled every 10 min",
  );
}

export function stopMaxCoreSync(): void {
  if (_syncTimer) {
    clearInterval(_syncTimer);
    _syncTimer = null;
  }
  if (_initialSyncTimer) {
    clearTimeout(_initialSyncTimer);
    _initialSyncTimer = null;
  }
  if (_replayTimer) {
    clearInterval(_replayTimer);
    _replayTimer = null;
  }
}
