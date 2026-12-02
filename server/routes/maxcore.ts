import { Router, Request, Response, NextFunction } from "express";
import { logger } from "../logger.js";
import fs from "fs";
import { writeFile as fsWriteFile } from "fs/promises";
import path from "path";
import crypto from "crypto";
import { loopbackUrl, runtimePorts } from "../config/ports.js";
import { getMaxcoreAdminHeaders, getMaxcoreOrigin } from "../services/maxcoreConnector.js";

const router = Router();

const RAW_PEER = getMaxcoreOrigin();
const TIMEOUT_MS = 12_000;
const ADMIN_HEADERS = getMaxcoreAdminHeaders();

// ── PDIM peer detection ───────────────────────────────────────────────────────
// Accepts pdim://TOKEN@host/path  →  uses PDIM exec endpoint as command bus.

interface PdimPeer {
  type: "pdim";
  execUrl: string;
  token: string;
}
interface HttpPeer {
  type: "http";
  baseUrl: string;
}
type PeerCfg = PdimPeer | HttpPeer;

function parsePeer(raw: string): PeerCfg {
  if (raw?.startsWith("pdim://")) {
    try {
      const withoutScheme = raw?.slice("pdim://".length);
      const atIdx = withoutScheme?.indexOf("@");
      const token = withoutScheme?.slice(0, atIdx);
      const rest = withoutScheme?.slice(atIdx + 1);
      const execUrl = `https://${rest}/exec`;
      return { type: "pdim", execUrl, token };
    } catch {
      // fall through to http fallback
    }
  }
  const base = raw || "";
  return { type: "http", baseUrl: base };
}

const PEER_CFG: PeerCfg = parsePeer(RAW_PEER);

logger.info(
  `[MaxCore] Local subsystem mode: ${PEER_CFG?.type} — ${PEER_CFG?.type === "pdim" ? "disabled" : (PEER_CFG as HttpPeer).baseUrl || "disabled"}`,
);

// ── PDIM exec helper ──────────────────────────────────────────────────────────

async function pdimExec(
  cfg: PdimPeer,
  cmd: string,
  args: unknown[],
): Promise<unknown> {
  const res = await fetch(cfg?.execUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cfg?.token}`,
    },
    body: JSON.stringify({ cmd, args }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`PDIM exec HTTP ${res.status}`);
  const json = (await res.json()) as Record<string, unknown>;
  return json?.result ?? json;
}

// ── PDIM-based RPC ────────────────────────────────────────────────────────────
// Commands are pushed as JSON objects to the `maxcore:rpc:in` list.
// MaxCore pops them, executes, and writes the result to `maxcore:rpc:out:<reqId>`.

async function pdimRpc(
  cfg: PdimPeer,
  action: string,
  payload: Record<string, unknown> = {},
  timeoutMs = TIMEOUT_MS,
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const reqId = crypto?.randomUUID();
  const ts = Date?.now();
  const job = JSON.stringify({ action, reqId, ts, ...payload });
  try {
    await pdimExec(cfg, "LPUSH", ["maxcore:rpc:in", job]);
    // Wait for MaxCore to write its response
    const deadline = Date?.now() + timeoutMs;
    while (Date?.now() < deadline) {
      const raw = (await pdimExec(cfg, "GET", [`maxcore:rpc:out:${reqId}`])) as
        | string
        | null;
      if (raw) {
        try {
          await pdimExec(cfg, "DEL", [`maxcore:rpc:out:${reqId}`]);
        } catch {
          /* intentional: PDIM key cleanup is best-effort */
        }
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        return {
          ok: parsed.ok !== false,
          status:
            typeof parsed.status === "number" && Number.isInteger(parsed.status)
              ? parsed.status
              : 200,
          data: parsed.data ?? parsed,
        };
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    // No response within timeout — command was queued but not yet acknowledged
    return {
      ok: true,
      status: 202,
      data: {
        queued: true,
        action,
        reqId,
        detail: "Command queued — MaxCore will process it on next cycle",
      },
    };
  } catch (err) {
    logger.warn(`[MaxCore] PDIM RPC error for ${action}: ${(err as any)?.message}`);
    return { ok: false, status: 503, data: { error: String((err as any)?.message) } };
  }
}

// ── HTTP-based peer ───────────────────────────────────────────────────────────

async function httpPeer(
  method: string,
  p: string,
  body?: unknown,
  timeoutMs = TIMEOUT_MS,
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const cfg = PEER_CFG as HttpPeer;
  if (!cfg.baseUrl) {
    return {
      ok: false,
      status: 503,
      data: { error: "Local MaxCore subsystem is disabled" },
    };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller?.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...ADMIN_HEADERS,
    };
    const opts: RequestInit = { method, signal: controller.signal, headers };
    if (body !== undefined) opts.body = JSON.stringify(body);
    const res = await fetch(`${cfg?.baseUrl}${p}`, opts);
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    const offline = (err as any)?.name === "AbortError" || (err as any)?.code === "ECONNREFUSED";
    return {
      ok: false,
      status: offline ? 503 : 500,
      data: {
        error: offline
          ? "MaxCore machine is offline or unreachable"
          : String(err),
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

// ── Unified peer() ────────────────────────────────────────────────────────────

async function peer(
  method: string,
  p: string,
  body?: unknown,
  timeoutMs = TIMEOUT_MS,
): Promise<{ ok: boolean; status: number; data: unknown }> {
  if (PEER_CFG?.type === "pdim") {
    // Convert REST-style calls to PDIM RPC actions
    const action = `${method?.toUpperCase()}:${p}`;
    return pdimRpc(PEER_CFG, action, body ? { body } : {}, timeoutMs);
  }
  return httpPeer(method, p, body, timeoutMs);
}

function send(
  res: Response,
  result: { ok: boolean; status: number; data: unknown },
) {
  res.status(result?.ok ? 200 : result?.status).json(result?.data);
}

// ── Auth guard ────────────────────────────────────────────────────────────────

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.isAuthenticated()) {
    return res.status(401).json({ error: "Authentication required" });
  }
  if (!req.user || (req.user as unknown as Record<string, unknown>).role !== "admin") {
    return res.status(403).json({ error: "Admin access required" });
  }
  next();
}

router.use(requireAdmin);

// ── Status & diagnostics ──────────────────────────────────────────────────────

router.get("/status", async (_req, res) => {
  const result = await peer("GET", "/api/health");
  if (!result?.ok) {
    return send(res, result);
  }
  send(res, result);
});

router.get("/health", async (_req, res) => {
  send(res, await peer("GET", "/api/health"));
});

router.get("/logs", async (req, res) => {
  const n = Math.min(Number(req.query.n) || 300, 1000);
  send(res, await peer("GET", `/api/training/logs?limit=${n}`));
});

router.delete("/logs", async (_req, res) => {
  send(res, await peer("DELETE", "/control/logs"));
});

// ── Training control ──────────────────────────────────────────────────────────

router.get("/train/status", async (_req, res) => {
  send(res, await peer("GET", "/api/training/status"));
});

router.post("/train/start", async (_req, res) => {
  logger.info("[MaxCore] Local train/start triggered");
  send(res, await peer("POST", "/api/training/start"));
});

router.post("/train/stop", async (_req, res) => {
  logger.info("[MaxCore] Local train/stop triggered");
  send(res, await peer("POST", "/api/training/stop"));
});

router.post("/train/trigger-session", async (req, res) => {
  logger.info("[MaxCore] Local training session requested");
  send(res, await peer("POST", "/api/training/start", req.body));
});

router.post("/train/set-phase", async (req, res) => {
  const phase = Number(req.body?.phase);
  if (!phase || phase < 1 || phase > 4) {
    return res.status(400).json({ error: "phase must be 1–4" });
  }
  logger.info(`[MaxCore] Remote set-phase to ${phase}`);
  send(res, await peer("POST", "/control/set-phase", { phase }));
});

// ── Models ────────────────────────────────────────────────────────────────────

router.get("/models", async (_req, res) => {
  send(res, await peer("GET", "/models/list"));
});

// ── Datasets ──────────────────────────────────────────────────────────────────

router.get("/datasets", async (_req, res) => {
  send(res, await peer("GET", "/datasets/list"));
});

router.get("/datasets/manifest", async (_req, res) => {
  send(res, await peer("GET", "/datasets/manifest"));
});

// ── Knowledge ─────────────────────────────────────────────────────────────────

router.get("/curriculum", async (_req, res) => {
  send(res, await peer("GET", "/knowledge/curriculum"));
});

router.get("/loss-history", async (_req, res) => {
  send(res, await peer("GET", "/knowledge/loss-history"));
});

router.get("/sessions", async (_req, res) => {
  send(res, await peer("GET", "/knowledge/sessions"));
});

// ── Machine lifecycle ─────────────────────────────────────────────────────────

router.post("/restart", async (_req, res) => {
  logger.warn("[MaxCore] Remote RESTART triggered by admin");
  send(res, await peer("POST", "/control/restart", undefined, 5_000));
});

router.post("/shutdown", async (req, res) => {
  const { confirm } = req.body || {};
  if (confirm !== "SHUTDOWN") {
    return res
      .status(400)
      .json({ error: 'Send { "confirm": "SHUTDOWN" } to confirm this action' });
  }
  logger.warn("[MaxCore] Remote SHUTDOWN triggered by admin");
  send(res, await peer("POST", "/control/shutdown", undefined, 5_000));
});

// ── Main PDIM direct push helper ──────────────────────────────────────────────
// Pushes download/training jobs directly to the main PDIM instance so that
// the MaxCore training server can pull them on its own schedule.

const MAIN_PDIM_EXEC =
  `${loopbackUrl(runtimePorts.localPdim)}/api/redis/instances/local/exec`;
const MAIN_PDIM_TOKEN = process.env.PDIM_LOCAL_CHANNEL_TOKEN || "";

async function mainPdimPush(
  key: string,
  payload: Record<string, unknown>,
): Promise<void> {
  if (!MAIN_PDIM_EXEC || !MAIN_PDIM_TOKEN) {
    throw new Error("PDIM_HTTP_EXEC_URL / PDIM_BEARER_TOKEN not configured");
  }
  const res = await fetch(MAIN_PDIM_EXEC, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${MAIN_PDIM_TOKEN}`,
    },
    body: JSON.stringify({
      cmd: "RPUSH",
      args: [key, JSON.stringify(payload)],
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Main PDIM push HTTP ${res.status}`);
}

// ── Downloader supervisor control ─────────────────────────────────────────────

const ROOT_DIR = path?.resolve(process.cwd());
const CTRL_DIR = path?.join(ROOT_DIR, "control");
const MC_STOP_FLAG = path?.join(CTRL_DIR, "maxcore.stop");

function ensureCtrl() {
  try {
    fs?.mkdirSync(CTRL_DIR, { recursive: true });
  } catch {
    /* intentional: dir may already exist */
  }
}

router.get("/downloader/status", async (_req, res) => {
  send(res, await peer("GET", "/api/training/puller/status"));
});

router.post("/downloader/stop", async (req, res) => {
  const { confirm } = req.body || {};
  if (confirm !== "STOP") {
    return res
      .status(400)
      .json({ error: 'Send { "confirm": "STOP" } to confirm' });
  }
  logger.warn("[MaxCore] Local dataset puller stop requested");
  send(res, await peer("POST", "/api/training/puller/stop"));
});

router.post("/downloader/start", async (_req, res) => {
  logger.info("[MaxCore] Local dataset puller start requested");
  send(res, await peer("POST", "/api/training/puller/start"));
});

router.post("/maxcore/stop", async (req, res) => {
  const { confirm } = req.body || {};
  if (confirm !== "STOP") {
    return res
      .status(400)
      .json({ error: 'Send { "confirm": "STOP" } to confirm' });
  }
  ensureCtrl();
  await fsWriteFile(MC_STOP_FLAG, new Date().toISOString());
  logger.warn("[MaxCore] MaxCore Server STOP flag written by admin");
  res.json({
    ok: true,
    detail: "MaxCore supervisor will stop after current child exits",
  });
});

router.post("/maxcore/start", (_req, res) => {
  ensureCtrl();
  try {
    fs?.unlinkSync(MC_STOP_FLAG);
  } catch {
    /* intentional: flag may not exist yet */
  }
  logger.info(
    "[MaxCore] MaxCore stop flag cleared — supervisor will restart server",
  );
  res.json({
    ok: true,
    detail:
      "Stop flag removed. Supervisor will restart MaxCore on its next loop",
  });
});

// ── Push ALL AI generation jobs to PDIM ───────────────────────────────────────
// Enqueues every Max Booster AI job type so MaxCore can consume them all.

router.post("/ai-jobs/push-all", async (_req, res) => {
  const ts = Date?.now();
  const src = "maxbooster";

  const jobs: Array<{ key: string; payload: Record<string, unknown> }> = [
    // ── Content generation (ai?.ts) ─────────────────────────────────────────
    {
      key: "mbs:ai:content:generate",
      payload: {
        action: "content.generate",
        type: "social_post",
        platform: "all",
        ts,
      },
    },
    {
      key: "mbs:ai:content:sentiment",
      payload: { action: "content.sentiment", ts },
    },
    {
      key: "mbs:ai:content:recommendations",
      payload: { action: "content.recommendations", ts },
    },
    {
      key: "mbs:ai:content:ad-optimize",
      payload: { action: "content.ad_optimize", ts },
    },
    {
      key: "mbs:ai:content:engagement",
      payload: { action: "content.predict_engagement", ts },
    },
    {
      key: "mbs:ai:content:forecast",
      payload: { action: "content.metric_forecast", ts },
    },
    {
      key: "mbs:ai:content:hashtags",
      payload: { action: "content.hashtags", ts },
    },
    {
      key: "mbs:ai:content:toxicity",
      payload: { action: "content.toxicity", ts },
    },
    {
      key: "mbs:ai:content:emotions",
      payload: { action: "content.emotions", ts },
    },
    {
      key: "mbs:ai:content:trends",
      payload: {
        action: "content.trends",
        platforms: ["instagram", "tiktok", "twitter", "youtube"],
        ts,
      },
    },
    { key: "mbs:ai:content:adapt", payload: { action: "content.adapt", ts } },

    // ── Studio / audio generation (studioGeneration?.ts) ───────────────────
    {
      key: "mbs:ai:studio:text-to-audio",
      payload: { action: "studio.generate_from_text", genre: "any", ts },
    },
    {
      key: "mbs:ai:studio:ref-to-audio",
      payload: { action: "studio.generate_from_reference", ts },
    },
    { key: "mbs:ai:studio:stems", payload: { action: "studio.stems", ts } },
    { key: "mbs:ai:studio:midi", payload: { action: "studio.midi", ts } },
    { key: "mbs:ai:studio:warping", payload: { action: "studio.warping", ts } },
    { key: "mbs:ai:studio:comping", payload: { action: "studio.comping", ts } },
    { key: "mbs:ai:studio:plugins", payload: { action: "studio.plugins", ts } },

    // ── Audio analysis (audioAnalysis?.ts) ─────────────────────────────────
    {
      key: "mbs:ai:audio:metadata",
      payload: { action: "audio.analyze_metadata", ts },
    },
    {
      key: "mbs:ai:audio:loudness",
      payload: { action: "audio.analyze_loudness", ts },
    },
    {
      key: "mbs:ai:audio:waveform",
      payload: { action: "audio.generate_waveform", ts },
    },
    {
      key: "mbs:ai:audio:distribution",
      payload: { action: "audio.validate_distribution", ts },
    },

    // ── Social AI (socialAI?.ts) ────────────────────────────────────────────
    {
      key: "mbs:ai:social:chatbot",
      payload: { action: "social.chatbot_respond", ts },
    },
    {
      key: "mbs:ai:social:chatbot-train",
      payload: { action: "social.chatbot_train", ts },
    },
    {
      key: "mbs:ai:social:mentions",
      payload: { action: "social.listening_mentions", ts },
    },
    {
      key: "mbs:ai:social:sentiment",
      payload: { action: "social.listening_sentiment", ts },
    },
    {
      key: "mbs:ai:social:trends",
      payload: { action: "social.listening_trends", ts },
    },
    {
      key: "mbs:ai:social:brand-health",
      payload: { action: "social.brand_health", ts },
    },
    {
      key: "mbs:ai:social:share-of-voice",
      payload: { action: "social.share_of_voice", ts },
    },

    // ── Autopilot AI (autopilot?.ts / autopilot-learning?.ts) ───────────────
    {
      key: "mbs:ai:autopilot:social-model",
      payload: { action: "autopilot.social_model", ts },
    },
    {
      key: "mbs:ai:autopilot:ad-model",
      payload: { action: "autopilot.ad_model", ts },
    },
    {
      key: "mbs:ai:autopilot:recommend",
      payload: { action: "autopilot.recommend", ts },
    },
    {
      key: "mbs:ai:autopilot:insights",
      payload: { action: "autopilot.generate_insights", ts },
    },
    {
      key: "mbs:ai:autopilot:patterns",
      payload: { action: "autopilot.patterns", ts },
    },
    {
      key: "mbs:ai:autopilot:optimal-times",
      payload: {
        action: "autopilot.optimal_times",
        platforms: ["instagram", "tiktok", "twitter", "youtube", "spotify"],
        ts,
      },
    },

    // ── Content analysis (content-analysis?.ts) ────────────────────────────
    { key: "mbs:ai:analysis:image", payload: { action: "analysis.image", ts } },
    { key: "mbs:ai:analysis:video", payload: { action: "analysis.video", ts } },
    { key: "mbs:ai:analysis:audio", payload: { action: "analysis.audio", ts } },
    { key: "mbs:ai:analysis:text", payload: { action: "analysis.text", ts } },
    {
      key: "mbs:ai:analysis:website",
      payload: { action: "analysis.website", ts },
    },
    { key: "mbs:ai:analysis:batch", payload: { action: "analysis.batch", ts } },

    // ── Career coach / songwriting / assistant ─────────────────────────────
    { key: "mbs:ai:career:coach", payload: { action: "career.coach", ts } },
    {
      key: "mbs:ai:songwriting:generate",
      payload: { action: "songwriting.generate", ts },
    },
    {
      key: "mbs:ai:assistant:respond",
      payload: { action: "assistant.respond", ts },
    },

    // ── Music videos / distribution / sync licensing ───────────────────────
    {
      key: "mbs:ai:music-video:generate",
      payload: { action: "music_video.generate", ts },
    },
    {
      key: "mbs:ai:sync:analyze",
      payload: { action: "sync.license_analyze", ts },
    },
    {
      key: "mbs:ai:distribution:optimize",
      payload: { action: "distribution.optimize", ts },
    },

    // ── Training & dataset (training?.ts) ──────────────────────────────────
    {
      key: "mbs:training:session",
      payload: {
        action: "start-7tb-download",
        source: src,
        bytes: 7_696_581_394_432,
        ts,
      },
    },
    {
      key: "mbs:downloads",
      payload: {
        action: "downloader:start",
        source: src,
        bytes: 7_696_581_394_432,
        ts,
      },
    },
    {
      key: "mbs:ai:training:weights",
      payload: {
        action: "training.push_weights",
        source: src,
        ts,
      },
    },
    {
      key: "mbs:ai:training:datasets",
      payload: { action: "training.sync_datasets", ts },
    },
  ];

  const results: Array<{ key: string; ok: boolean; error?: string }> = [];
  let pushed = 0;
  let failed = 0;

  for (const { key: k, payload } of jobs) {
    try {
      await mainPdimPush(k, {
        id: `${k?.replace(/:/g, "-")}-${ts}`,
        source: src,
        ...payload,
      });
      results?.push({ key: k, ok: true });
      pushed++;
    } catch (err) {
      results?.push({ key: k, ok: false, error: (err as Error).message });
      failed++;
      logger.warn(`[MaxCore] ai-jobs/push-all failed for ${k}: ${(err as any)?.message}`);
    }
  }

  logger.info(
    `[MaxCore] ai-jobs/push-all complete — pushed: ${pushed}, failed: ${failed}`,
  );
  res.json({
    ok: failed === 0,
    summary: { total: jobs.length, pushed, failed },
    results,
  });
});

export default router;
