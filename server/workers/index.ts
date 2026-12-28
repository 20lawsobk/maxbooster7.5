// @ts-nocheck
import { Worker, type Job } from "bullmq";
import { newBullMQRedisConnection } from "../lib/redisClient.js";
import { config } from "../config/defaults.js";
import { AudioService } from "../services/audioService.js";
import { RoyaltiesCSVImportService } from "../services/royaltiesCSVImportService.js";
import { AnalyticsAnomalyService } from "../services/analyticsAnomalyService.js";
import { Resend } from "resend";
import { sendEmailOnce } from "../services/emailSendOnce.js";
import { requireRetrySafeEmailJob, requireEmailSettings } from "./emailProviderAck.js";
import { logger } from "../logger.js";
import type { AudioConvertJobData, AudioMixJobData, CSVImportJobData, AnalyticsJobData, EmailJobData } from "../services/queueService.js";
import {
  SOCIAL_ANALYTICS_COLLECTION_CONCURRENCY,
  SOCIAL_ANALYTICS_QUEUE,
  type SocialAnalyticsJobData,
} from "../services/socialAnalyticsCollectionAgent.js";

const audioService = new AudioService();
const csvImportService = new RoyaltiesCSVImportService();
const anomalyService = new AnalyticsAnomalyService();


const MEMORY_WARNING_THRESHOLD = 512 * 1024 * 1024; // 512 MB — realistic for Replit VM
const MEMORY_CRITICAL_THRESHOLD = 768 * 1024 * 1024; // 768 MB — triggers forced GC
let lastMemoryLog = 0;

function checkMemoryUsage(workerName: string): void {
  const now = Date?.now();
  if (now - lastMemoryLog < 30000) return;
  lastMemoryLog = now;
  const { heapUsed } = process.memoryUsage();
  const heapUsedMB = Math.round(heapUsed / 1024 / 1024);
  if (heapUsed > MEMORY_CRITICAL_THRESHOLD) {
    logger.warn(`🚨 ${workerName}: CRITICAL memory usage ${heapUsedMB}MB`);
    if (global?.gc) {
      logger.info(`🧹 Forcing GC...`);
      global?.gc();
    }
  } else if (heapUsed > MEMORY_WARNING_THRESHOLD) {
    logger.warn(`⚠️  ${workerName}: High memory ${heapUsedMB}MB`);
  }
}

function workerOpts(concurrency: number) {
  // Detect whether BullMQ is backed by native local Redis (redis://) or PDIM HTTP.
  // Native Redis: use full concurrency and default timing values.
  // PDIM HTTP: keep conservative values because each Lua call costs 100-300 ms over HTTP.
  const redisUrl = process.env.REDIS_URL || process.env.NATIVE_REDIS_URL || "";
  const usingNativeRedis = redisUrl.startsWith("redis://") || redisUrl.startsWith("rediss://");

  if (usingNativeRedis) {
    return {
      connection: newBullMQRedisConnection(),
      concurrency,
      autorun: false,
      drainDelay: 5_000,          // 5 s — native Redis is fast
      runRetryDelay: 5_000,       // 5 s after any worker error
      limiter: { max: concurrency, duration: 1000 },
      lockDuration: 30_000,       // 30 s lock (renewed every 15 s)
      stalledInterval: 30_000,    // 30 s stall check interval
      maxStalledCount: 2,
    };
  }

  // PDIM HTTP path — keep conservative values to avoid hammering the Lua executor.
  const pdimConcurrency = Math.min(concurrency, 2);
  return {
    connection: newBullMQRedisConnection(),
    concurrency: pdimConcurrency,
    autorun: false,
    // drainDelay: idle workers wait 2 min before re-polling an empty queue.
    // Reduces idle BZPOPMIN+moveToActive Lua script executions against PDIM
    // from ~80/min (4 workers × 3s) to ~2/min (4 workers × 2 min).
    drainDelay: 120_000,
    runRetryDelay: 30_000,
    limiter: { max: pdimConcurrency, duration: 1000 },
    lockDuration: 600_000,
    stalledInterval: 300_000,
    maxStalledCount: 2,
  };
}

function startWorkerSafe(w: Worker, name: string): void {
  setImmediate(() => {
    w?.run().catch((err) =>
      logger.warn({ err: err }, `[Worker] ${name} run loop failed:`),
    );
  });
}

let audioWorker: Worker | null = null;
let csvWorker: Worker | null = null;
let analyticsWorker: Worker | null = null;
let emailWorker: Worker | null = null;
let socialAnalyticsWorker: Worker | null = null;

function createAudioWorker(): Worker {
  const w = new Worker(
    "audio",
    async (job: Job) => {
      logger.info(`🎵 Audio job ${job?.id} (${job?.name}) starting...`);
      checkMemoryUsage("AudioWorker");
      switch (job?.name) {
        case "convert":
          return audioService?.processAudioConversion(
            job?.data as AudioConvertJobData,
          );
        case "mix":
          return audioService?.processAudioMix(job?.data as AudioMixJobData);
        case "waveform":
          return audioService?.processWaveformGeneration(
            job?.data as AudioConvertJobData,
          );
        default:
          throw new Error(`Unknown audio job type: ${job?.name}`);
      }
    },
    workerOpts(config?.queue.concurrency?.audio),
  );
  w?.on("completed", (job) => logger.info(`✅ Audio job ${job?.id} completed`));
  w?.on("failed", (job, err) =>
    logger.warn(`❌ Audio job ${job?.id} failed: ${err?.message}`),
  );
  return w;
}

function createCsvWorker(): Worker {
  const w = new Worker(
    "csv",
    async (job: Job) => {
      logger.info(`📊 CSV import job ${job?.id} starting...`);
      checkMemoryUsage("CSVWorker");
      return csvImportService?.processCSVImport(job?.data as CSVImportJobData);
    },
    workerOpts(config?.queue.concurrency?.csv),
  );
  w?.on("completed", (job) => logger.info(`✅ CSV job ${job?.id} completed`));
  w?.on("failed", (job, err) =>
    logger.warn(`❌ CSV job ${job?.id} failed: ${err?.message}`),
  );
  return w;
}

function createAnalyticsWorker(): Worker {
  const w = new Worker(
    "analytics",
    async (job: Job) => {
      logger.info(`📈 Analytics job ${job?.id} (${job?.data.type}) starting...`);
      checkMemoryUsage("AnalyticsWorker");
      switch (job?.data.type) {
        case "anomaly-detection":
          return anomalyService?.processAnomalyDetection(
            job?.data as AnalyticsJobData,
          );
        default:
          throw new Error(`Unknown analytics job type: ${job?.data.type}`);
      }
    },
    workerOpts(config?.queue.concurrency?.analytics),
  );
  w?.on("completed", (job) =>
    logger.info(`✅ Analytics job ${job?.id} completed`),
  );
  w?.on("failed", (job, err) =>
    logger.warn(`❌ Analytics job ${job?.id} failed: ${err?.message}`),
  );
  return w;
}

function createEmailWorker(): Worker {
  const w = new Worker(
    "email",
    async (job: Job) => {
      const { to, subject, html, text, from } = job?.data as EmailJobData;
      logger.info(`📧 Email job ${job?.id} starting`);
      checkMemoryUsage("EmailWorker");

      const { apiKey, sender } = requireEmailSettings(
        process.env.RESEND_API_KEY,
        from || process.env.RESEND_FROM_EMAIL || process.env.SENDGRID_FROM_EMAIL,
      );
      // BullMQ can repeat a job after a worker crash or a lost provider reply.
      // Resend deduplicates identical requests by key for only 24 hours.
      // Conservatively fence attempts by the durable original enqueue time.
      const operationKey = requireRetrySafeEmailJob(job?.id, job?.timestamp);
      const response = await sendEmailOnce(new Resend(apiKey), {
        operationKey, to, from: sender, subject, html, text,
      });
      // A resolved SDK call may report rejected or unknown. Neither is an ACK.
      // Unknown outcomes may retry with the SAME key only within its window;
      // stale jobs fail closed and need operator reconciliation.
      if (response.status !== "accepted") {
        throw new Error(`Email provider acceptance unconfirmed (${response.status}); job not acknowledged`);
      }
      logger.info(`✅ Email provider accepted job ${job?.id}`);
    },
    workerOpts(config?.queue.concurrency?.email),
  );
  w?.on("completed", (job) => logger.info(`✅ Email job ${job?.id} completed`));
  w?.on("failed", (job, err) =>
    logger.warn(`❌ Email job ${job?.id} failed: ${err?.message}`),
  );
  return w;
}

function createSocialAnalyticsWorker(): Worker {
  const opts = workerOpts(SOCIAL_ANALYTICS_COLLECTION_CONCURRENCY);
  const w = new Worker(
    SOCIAL_ANALYTICS_QUEUE,
    async (job: Job) => {
      if (job.name !== "collect-account") {
        throw new Error("Unknown social analytics job");
      }
      checkMemoryUsage("SocialAnalyticsWorker");
      const { collectSocialAnalyticsAccount } = await import(
        "../services/socialAnalyticsCollectionAgent.js"
      );
      return collectSocialAnalyticsAccount(job.data as SocialAnalyticsJobData);
    },
    {
      ...opts,
      concurrency: SOCIAL_ANALYTICS_COLLECTION_CONCURRENCY,
      limiter: { max: 1, duration: 1000 },
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 1,
    },
  );
  w.on("completed", (job) =>
    logger.info(`[SocialAnalyticsWorker] job ${job.id} completed`),
  );
  w.on("failed", (job, error) =>
    logger.warn(
      {
        jobId: job?.id,
        errorType: error instanceof Error ? error.name : "NonError",
      },
      "[SocialAnalyticsWorker] job failed",
    ),
  );
  return w;
}

async function gracefulShutdown(signal: string): Promise<void> {
  logger.info(`\n🛑 Received ${signal}, shutting down workers...`);
  try {
    await Promise?.all([
      audioWorker?.close(),
      csvWorker?.close(),
      analyticsWorker?.close(),
      emailWorker?.close(),
      socialAnalyticsWorker?.close(),
      import("../services/socialAnalyticsCollectionAgent.js")
        .then((service) => service.closeSocialAnalyticsQueue())
        .catch((error) =>
          logger.warn(
            { err: error instanceof Error ? error.name : "NonError" },
            "[Workers] Failed to close social analytics queue",
          ),
        ),
      // Drain the autonomous scheduler worker and close its queue.
      // Dynamic import avoids circular-dependency issues at module load time.
      import("./autonomousWorker.js")
        .then((m) => m?.closeAutonomousWorker())
        .catch((e) =>
          logger.warn(
            "[Workers] Failed to close autonomous worker:",
            e?.message,
          ),
        ),
    ]);
    logger.info(
      "✅ All BullMQ workers closed (audio, csv, analytics, email, social analytics, autonomous)",
    );
  } catch (error) {
    logger.warn({ err: error }, "❌ Error during shutdown:");
    throw error;
  }
}

// Imported workers must never exit the HTTP process ahead of its persistence
// flush and owned-subsystem cleanup. Only the standalone entry owns signals.
if (process.argv[1]?.includes("workers/index")) {
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      gracefulShutdown(signal).then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
  }
}

process.on("uncaughtException", (error) => {
  // EPIPE/ECONNRESET/ECONNABORTED are non-fatal stream/pipe errors (e?.g. FFmpeg exits mid-render)
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "EPIPE" || code === "ECONNRESET" || code === "ECONNABORTED")
    return;
  // PDIM 500/502 during cold-start: the circuit breaker slow-lane already
  // handles these — no additional log or shutdown.
  const eMsg = error?.message ?? "";
  if (/PDIM HTTP 5/i?.test(eMsg)) return;
  // Truncate to first line so pino-pretty doesn't emit bare stack-trace lines
  // without timestamp prefixes.
  const summary = eMsg.split("\n")[0] ?? eMsg;
  logger.warn({ errMsg: summary }, "❌ Uncaught exception:");
  gracefulShutdown("uncaughtException");
});

process.on("unhandledRejection", (reason: Record<string, unknown>) => {
  const full = String(reason.message ?? reason ?? "");
  // Truncate to first line — pino-pretty prints multi-line strings as bare
  // continuation lines without timestamp prefixes, flooding the log.
  const msg = full.split("\n")[0] ?? full;
  const code = reason.code;
  // Never crash the worker process on transient/stream/network errors.
  // Includes PDIM cold-start 5xx, circuit-open, LuaExecutor timeout, and
  // BullMQ non-array return — all handled automatically by the ChainFixer.
  const isNonFatal =
    code === "EPIPE" ||
    code === "ECONNRESET" ||
    code === "ECONNABORTED" ||
    /EPIPE|ECONNRESET|ECONNABORTED|ECONNREFUSED|socket|fetch failed|Failed to fetch|Command timed out|Connection is closed|AbortError|\[PDIM\] Circuit OPEN|\[LuaExecutor\]|erroredJobIds|PDIM.*Circuit|script timeout|PDIM HTTP 5/i.test(
      msg,
    );
  if (isNonFatal) return; // circuit breaker / ChainFixer already handles these
  // Log but do NOT shut down — BullMQ retries handle job-level failures.
  logger.warn({ rejection: msg }, "❌ Unhandled rejection (workers)");
});

/**
 * Poll PDIM with a lightweight PING until it returns 200 or the deadline passes.
 *
 * Why: PDIM is a LOCAL in-process server (:5556) that binds shortly after boot.
 * This is only a startup-ordering gate — BullMQ's initial Lua scripts fire ~280
 * requests in the first 5 s, so we hold workers until the local server has
 * answered two consecutive PINGs. No remote cold-start/wake-up window applies.
 *
 * The probe goes directly to the PDIM HTTP endpoint, bypassing the circuit
 * breaker and AIMD chain, so it does not add traffic to the chain itself.
 */
async function waitForPdimReady(
  maxWaitMs = 20_000,
  retryMs = 1_000,
): Promise<void> {
  // When BullMQ is backed by native Redis there is no PDIM HTTP queue to wait
  // for — skip immediately so workers start without the 130s ceiling.
  const redisUrl = process.env.REDIS_URL ?? process.env.NATIVE_REDIS_URL ?? "";
  if (redisUrl.startsWith("redis://") || redisUrl.startsWith("rediss://")) {
    logger.info("[Workers] Native Redis detected — skipping PDIM readiness gate");
    return;
  }

  const pdimUrl = process.env.PDIM_HTTP_EXEC_URL;
  const pdimToken = process.env.PDIM_BEARER_TOKEN;
  if (!pdimUrl || !pdimToken) return; // no PDIM configured — skip gate

  const deadline = Date?.now() + maxWaitMs;
  let attempt = 0;
  let consecutiveOk = 0;

  while (Date?.now() < deadline) {
    attempt++;
    try {
      const res = await fetch(pdimUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${pdimToken}`,
        },
        body: JSON.stringify({ cmd: "PING", args: [] }),
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) {
        // Require 2 consecutive successful PINGs before declaring PDIM ready.
        // One PING means PDIM accepted a connection, but the first HSET flood
        // from BullMQ startup scripts often still times out because PDIM needs
        // a few more seconds to warm its internal state after accepting the first
        // request.  Two consecutive successes (2×2s gap = ~2s stabilisation)
        // eliminate nearly all startup HSET timeouts without meaningfully
        // delaying the workers.
        consecutiveOk = (consecutiveOk ?? 0) + 1;
        if (consecutiveOk >= 2) {
          const elapsed = Date?.now() - (deadline - maxWaitMs);
          logger.info(
            `[Workers] PDIM stable after ${attempt} probe(s) (${elapsed}ms) — starting BullMQ workers`,
          );
          return;
        }
        logger.debug(`[Workers] PDIM probe #${attempt}: OK (1/${2} consecutive) — waiting for confirmation`);
      } else {
        consecutiveOk = 0; // reset streak on any non-200
        logger.debug(
          `[Workers] PDIM probe #${attempt}: HTTP ${res.status} — retrying in ${retryMs}ms`,
        );
      }
    } catch (err) {
      consecutiveOk = 0;
      logger.debug(
        `[Workers] PDIM probe #${attempt} error: ${(err as Error).message}`,
      );
    }
    await new Promise<void>((r) => setTimeout(r, retryMs));
  }

  logger.warn(
    `[Workers] PDIM not ready after ${maxWaitMs / 1000}s — starting BullMQ workers anyway`,
  );
}

export async function initializeWorkers(): Promise<void> {
  logger.info(
    "🚀 BullMQ workers initializing (Redis-backed, ack + DLQ + retry)...",
  );

  // Create all worker objects immediately (no Lua scripts yet — BullMQ defers the
  // first stalledInterval check until worker?.run() is called).
  audioWorker = createAudioWorker();
  csvWorker = createCsvWorker();
  analyticsWorker = createAnalyticsWorker();
  emailWorker = createEmailWorker();
  socialAnalyticsWorker = createSocialAnalyticsWorker();

  logger.info(
    "📋 Active BullMQ workers (staggered startup — 5s apart after PDIM is ready):",
  );
  logger.info(
    `   - Audio     (concurrency: ${config?.queue.concurrency?.audio})`,
  );
  logger.info(`   - CSV       (concurrency: ${config?.queue.concurrency?.csv})`);
  logger.info(
    `   - Analytics (concurrency: ${config?.queue.concurrency?.analytics})`,
  );
  logger.info(
    `   - Email     (concurrency: ${config?.queue.concurrency?.email})`,
  );
  logger.info(
    `   - Social analytics (concurrency: ${SOCIAL_ANALYTICS_COLLECTION_CONCURRENCY}, limiter: 1 job/second)`,
  );

  try {
    const { initializeWeeklyInsightsCron } = await import(
      "./weeklyInsightsCron.js"
    );
    initializeWeeklyInsightsCron();
  } catch (error) {
    logger.warn(
      { err: error },
      "⚠️  Could not initialize weekly insights cron:",
    );
  }

  // ── PDIM readiness gate ───────────────────────────────────────────────────
  // Block here until PDIM responds to a PING. All BullMQ worker run()
  // calls are held until PDIM is confirmed healthy, preventing the startup
  // Lua-script flood that previously caused 380+ 500 errors and a circuit-open
  // cycle on every restart.  Worker objects are already created above so job
  // submissions can still queue up while we wait — only polling is deferred.
  await waitForPdimReady();

  // Stagger run() calls by STAGGER_MS per worker to prevent all workers from
  // firing their initial moveStalledJobsToWait Lua script simultaneously on startup.
  // With stalledInterval=300s the stall checks are: audio@0s, csv@5s, analytics@10s,
  // email@15s — each runs solo through the single LuaExecutor slot instead of piling up.
  const STAGGER_MS = 5_000;
  startWorkerSafe(audioWorker, "audio");
  setTimeout(() => startWorkerSafe(csvWorker!, "csv"), 1 * STAGGER_MS);
  setTimeout(
    () => startWorkerSafe(analyticsWorker!, "analytics"),
    2 * STAGGER_MS,
  );
  setTimeout(() => startWorkerSafe(emailWorker!, "email"), 3 * STAGGER_MS);
  setTimeout(
    () => startWorkerSafe(socialAnalyticsWorker!, "social-analytics"),
    4 * STAGGER_MS,
  );

  logger.info("⏳ BullMQ workers listening for jobs (staggered)...");
}

export async function shutdownWorkers(): Promise<void> {
  await gracefulShutdown("shutdownWorkers");
}

if (process.argv[1]?.includes("workers/index")) {
  initializeWorkers();
}
