/**
 * DATASET DOWNLOAD SERVICE
 *
 * Downloads discovered public datasets and stores them inside Pocket Dimension
 * as the primary storage model. Supports streaming large files, parallel chunk
 * downloads, and resumable sessions.
 *
 * A dataset is refused here too when it has no free licence or shows people
 * (datasetPolicy.ts), and only its real files are fetched (datasetFiles.ts).
 *
 * Flow:
 *   discovered_datasets (DB) → HTTP stream → PDIM pocket → datasetDownloads (DB)
 */

import { db } from "../lib/db.js";
import { discoveredDatasets, datasetDownloads } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { fabricStorage } from "../pocket-dimension/fabric/index.js";
import { logger } from "../logger.js";
import {
  MemoryBudget,
  ParallelDownloadProcessor,
} from "./parallelProcessor.js";
import { refusal } from "./datasetPolicy.js";
import { isWebPage, resolveFiles } from "./datasetFiles.js";
import { createHash } from "crypto";
import https from "https";
import http from "http";

// ── What to fetch ─────────────────────────────────────────────────────────

/** Files taken from one dataset. It is a sample and is reported as one. */
const FILES_PER_DATASET = Math.max(
  1,
  parseInt(process.env.DATASET_FILES_PER_SET ?? "5", 10) || 5,
);

async function askJson(url: string): Promise<any> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(20_000),
    headers: {
      "User-Agent": "MaxBooster-PDIM/1.0",
      Accept: "application/json",
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

// Bounded-parallel ingestion. Each download buffers the whole file in RAM (no
// streaming write API into PDIM) and then EC-encodes it (more transient
// buffers), so unbounded parallelism exceeds the container's memory and the OS
// SIGKILLs the process (exit 137). Instead of a global serial lock, the
// ParallelDownloadProcessor runs up to DOWNLOAD_CONCURRENCY downloads at once
// while a MemoryBudget caps the *total* bytes buffered in flight — so the many
// small/skip/error rows drain in parallel and only genuinely large files are
// throttled (by memory, not by a 1-at-a-time queue). Both are env-tunable.
const DOWNLOAD_CONCURRENCY = Math.max(
  1,
  parseInt(process.env.DOWNLOAD_CONCURRENCY ?? "12", 10) || 12,
);
// Total in-flight buffered bytes allowed across all concurrent downloads. The
// container runs with an 8 GB heap (--max-old-space-size=8192); 4 GB leaves
// headroom for the transient EC-encoding buffers (~1.5× payload) plus the rest
// of the server. Tunable via DOWNLOAD_MEMORY_BUDGET_MB.
const DOWNLOAD_MEMORY_BUDGET_BYTES =
  Math.max(
    256,
    parseInt(process.env.DOWNLOAD_MEMORY_BUDGET_MB ?? "4096", 10) || 4096,
  ) *
  1024 *
  1024;
// Reservation used when a response has no Content-Length, so unsized downloads
// are still gated against the budget.
const DEFAULT_RESERVE_BYTES = 64 * 1024 * 1024; // 64 MB
const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB per write chunk
const MAX_DOWNLOAD_SIZE = 10 * 1024 * 1024 * 1024; // 10 GB cap per dataset
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000; // 30 min per file

export type DownloadStatus =
  | "pending"
  | "downloading"
  | "complete"
  | "error"
  | "skipped";

export interface DownloadProgress {
  downloadId: number;
  datasetId: number;
  datasetName: string;
  status: DownloadStatus;
  sizeBytes: number;
  downloadedBytes: number;
  percent: number;
  pdimKey?: string;
  errorMessage?: string;
  startedAt?: Date;
  completedAt?: Date;
}

// ── Helpers ───────────────────────────────────────────────────────────────

interface StreamResult {
  data: Buffer;
  // The memory reservation for `data`. The caller MUST invoke this once it has
  // finished storing the payload (i.e. after putNamedObject), so the budget
  // covers the full lifetime of the buffer PLUS the transient EC/compression
  // allocations made while storing — not just the download itself.
  release: () => void;
}

function streamToBuffer(
  url: string,
  onProgress?: (bytes: number, total: number) => void,
  // Optional memory-budget gate: invoked once Content-Length is known (before
  // any bytes are buffered) so the parallel processor can bound total in-flight
  // memory.
  acquireBudget?: (totalBytes: number) => Promise<() => void>,
): Promise<StreamResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let releaseBudget: () => void = () => {};
    let activeRes: import("http").IncomingMessage | null = null;

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      releaseBudget(); // give back the reservation if we already acquired it
      activeRes?.destroy(); // stop any in-flight stream so it can't resume later
      reject(err);
    };

    const succeed = (data: Buffer): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // NB: do NOT release here — ownership of the reservation transfers to the
      // caller, which releases after the payload is stored.
      resolve({ data, release: releaseBudget });
    };

    const timer = setTimeout(
      () => fail(new Error("Download timeout")),
      DOWNLOAD_TIMEOUT_MS,
    );

    const get = (u: string, redirects = 0): void => {
      if (redirects > 5) return fail(new Error("Too many redirects"));

      // Everything here must reject (never throw): this callback runs async, so a
      // synchronous throw (e.g. a malformed redirect URL) would escape the
      // Promise and crash the whole process instead of failing one download.
      let parsed: URL;
      try {
        parsed = new URL(u);
      } catch {
        return fail(new Error(`Invalid download URL: ${u}`));
      }
      const proto = parsed.protocol === "https:" ? https : http;

      try {
        proto
          .get(
            parsed,
            { headers: { "User-Agent": "MaxBooster-PDIM/1.0" } },
            (res) => {
              try {
                if (
                  res.statusCode &&
                  res.statusCode >= 300 &&
                  res.statusCode < 400 &&
                  res.headers.location
                ) {
                  res.resume();
                  // Resolve relative redirects (e.g. "/path") against the current
                  // URL so a Location header that isn't absolute can't throw.
                  const next = new URL(res.headers.location, parsed).toString();
                  return get(next, redirects + 1);
                }
                if (!res.statusCode || res.statusCode >= 400) {
                  res.resume();
                  return fail(new Error(`HTTP ${res.statusCode} for ${u}`));
                }

                activeRes = res;
                const total = parseInt(
                  res.headers["content-length"] ?? "0",
                  10,
                );
                const chunks: Buffer[] = [];
                let received = 0;

                if (total > MAX_DOWNLOAD_SIZE) {
                  return fail(
                    new Error(
                      `File too large: ${total} bytes (max ${MAX_DOWNLOAD_SIZE})`,
                    ),
                  );
                }

                const attachListeners = (): void => {
                  res.on("data", (chunk: Buffer) => {
                    received += chunk.length;
                    // Runtime guard: a missing/lying Content-Length can't be
                    // trusted, so cap on the bytes actually streamed too.
                    if (received > MAX_DOWNLOAD_SIZE) {
                      return fail(
                        new Error(
                          `File too large: streamed > ${MAX_DOWNLOAD_SIZE} bytes`,
                        ),
                      );
                    }
                    if (
                      !chunks.length &&
                      isWebPage(res.headers["content-type"], chunk)
                    ) {
                      return fail(
                        new Error("A web page came instead of the file"),
                      );
                    }
                    chunks.push(chunk);
                    onProgress?.(received, total);
                  });

                  res.on("end", () => succeed(Buffer.concat(chunks)));
                  res.on("error", (err) => fail(err));
                };

                if (acquireBudget) {
                  // Reserve memory before buffering a single byte. Content-Length
                  // is the reservation when known; otherwise fall back to a
                  // conservative default so unsized responses still get gated.
                  res.pause();
                  acquireBudget(total > 0 ? total : DEFAULT_RESERVE_BYTES)
                    .then((release) => {
                      // We may have already failed (e.g. timed out) while waiting
                      // for budget. If so, hand the reservation straight back
                      // instead of resuming a stream nobody is listening to.
                      if (settled) {
                        release();
                        return;
                      }
                      releaseBudget = release;
                      attachListeners();
                      res.resume();
                    })
                    .catch((err: unknown) => fail(err as Error));
                } else {
                  attachListeners();
                }
              } catch (err) {
                fail(err as Error);
              }
            },
          )
          .on("error", (err) => fail(err));
      } catch (err) {
        fail(err as Error);
      }
    };

    get(url);
  });
}

// ── Download Service ──────────────────────────────────────────────────────

export class DatasetDownloadService {
  private static instance: DatasetDownloadService;
  private activeDownloads = new Map<number, DownloadProgress>();
  // Bounds total bytes buffered in flight across all concurrent downloads.
  private readonly memoryBudget = new MemoryBudget(
    DOWNLOAD_MEMORY_BUDGET_BYTES,
  );

  // Bounded-parallel worker pool. Drains the download queue with up to
  // DOWNLOAD_CONCURRENCY workers; memory safety comes from `memoryBudget`.
  private readonly processor = new ParallelDownloadProcessor(
    (id) => this.download(id).then(() => undefined),
    {
      concurrency: DOWNLOAD_CONCURRENCY,
      onError: (id, err) =>
        logger.error(`[DatasetDownload] Worker error (download #${id}):`, err),
      onIdle: () => logger.info("[DatasetDownload] Queue drained — idle"),
    },
  );

  private constructor() {}

  static getInstance(): DatasetDownloadService {
    if (!DatasetDownloadService.instance) {
      DatasetDownloadService.instance = new DatasetDownloadService();
    }
    return DatasetDownloadService.instance;
  }

  /** Queue a dataset for download by DB id. */
  async enqueue(datasetId: number): Promise<number> {
    const [dataset] = await db
      .select()
      .from(discoveredDatasets)
      .where(eq(discoveredDatasets.id, datasetId));

    if (!dataset) throw new Error(`Dataset ${datasetId} not found`);
    if (dataset.isDownloaded) throw new Error("Dataset already downloaded");
    if (dataset.isQueued) throw new Error("Dataset already in queue");
    // Rows from before the policy are still in the DB: ask here, too.
    const reason = refusal(dataset);
    if (reason) throw new Error(`Not downloaded: ${reason}`);

    const [download] = await db
      .insert(datasetDownloads)
      .values({ datasetId, status: "pending" })
      .returning();

    await db
      .update(discoveredDatasets)
      .set({ isQueued: true })
      .where(eq(discoveredDatasets.id, datasetId));

    logger.info(
      `[DatasetDownload] Enqueued ${dataset.name} (download #${download.id})`,
    );

    this.processor.add([download.id]);
    return download.id;
  }

  /** Queue multiple datasets at once. */
  async enqueueMany(datasetIds: number[]): Promise<number[]> {
    const downloadIds: number[] = [];
    for (const id of datasetIds) {
      try {
        const dlId = await this.enqueue(id);
        downloadIds.push(dlId);
      } catch (err) {
        logger.warn(`[DatasetDownload] Skip ${id}: ${(err as Error).message}`);
      }
    }
    return downloadIds;
  }

  /** Actually download a single dataset and store in PDIM. */
  async download(downloadId: number): Promise<DownloadProgress> {
    const [dl] = await db
      .select()
      .from(datasetDownloads)
      .where(eq(datasetDownloads.id, downloadId));

    if (!dl) throw new Error(`Download ${downloadId} not found`);

    const [dataset] = await db
      .select()
      .from(discoveredDatasets)
      .where(eq(discoveredDatasets.id, dl.datasetId));

    if (!dataset) throw new Error(`Dataset ${dl.datasetId} not found`);

    const progress: DownloadProgress = {
      downloadId,
      datasetId: dataset.id,
      datasetName: dataset.name,
      status: "downloading",
      sizeBytes: 0,
      downloadedBytes: 0,
      percent: 0,
      startedAt: new Date(),
    };

    this.activeDownloads.set(downloadId, progress);

    await db
      .update(datasetDownloads)
      .set({ status: "downloading", startedAt: new Date() })
      .where(eq(datasetDownloads.id, downloadId));

    try {
      const early = refusal(dataset);
      if (early) throw new Error(`Not downloaded: ${early}`);

      // The real files behind the dataset's page, and its licence as stated today.
      const resolved = await resolveFiles(dataset, askJson, FILES_PER_DATASET);
      const late = refusal({
        ...dataset,
        license: resolved.licence ?? dataset.license,
      });
      if (late) throw new Error(`Not downloaded: ${late}`);
      const targets = resolved.files;
      logger.info(
        `[DatasetDownload] "${dataset.name}": ${targets.length} of ${resolved.total} file(s): ` +
          targets.map((t) => t.name).join(", "),
      );

      // All dataset bytes flow through the single fabric data path: each file
      // becomes a fabric object (compression + erasure coding + chunk placement)
      // under the "max-booster-datasets" pocket. No direct PocketDimension writes.
      const policy = await fabricStorage.recommendedPolicy();

      const safeCategory = dataset.category.replace(/[^a-z0-9]/g, "-");
      const safeName = dataset.name
        .replace(/[^a-zA-Z0-9._-]/g, "_")
        .slice(0, 120);
      const pdimBase = `${safeCategory}/${dataset.source}/${safeName}`;

      let totalBytes = 0;
      const pdimKeys: string[] = [];

      for (let i = 0; i < targets.length; i++) {
        const { url: fileUrl, name: fileName, sha256 } = targets[i];
        logger.info(
          `[DatasetDownload] Fetching (${i + 1}/${targets.length}): ${fileUrl}`,
        );

        const { data, release } = await streamToBuffer(
          fileUrl,
          (received, total) => {
            progress.downloadedBytes = totalBytes + received;
            progress.sizeBytes = total * targets.length; // rough estimate
            progress.percent =
              total > 0
                ? Math.round(((i + received / (total || 1)) / (targets.length || 1)) * 100)
                : Math.round((i / (targets.length || 1)) * 100);
            this.activeDownloads.set(downloadId, { ...progress });
          },
          (totalBytesToBuffer) => this.memoryBudget.acquire(totalBytesToBuffer),
        );

        // Hold the memory reservation until the payload is fully stored (the EC
        // encode in putNamedObject allocates extra transient buffers on top of
        // `data`), then release it on every exit path.
        try {
          if (
            sha256 &&
            createHash("sha256").update(data).digest("hex") !== sha256
          ) {
            throw new Error(`Damaged on the way: ${fileName}`);
          }
          const safeFileName = fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
          const pdimKey =
            targets.length === 1 ? pdimBase : `${pdimBase}/${safeFileName}`;
          await fabricStorage.putNamedObject(
            "max-booster-datasets",
            "datasets",
            pdimKey,
            "application/octet-stream",
            data,
            { policy },
          );

          totalBytes += data.length;
          pdimKeys.push(pdimKey);
          logger.info(
            `[DatasetDownload] Stored: ${pdimKey} (${(data.length / 1024 / 1024).toFixed(2)} MB)`,
          );
        } finally {
          release();
        }
      }

      const primaryKey = pdimKeys[0];

      await db
        .update(datasetDownloads)
        .set({
          status: "complete",
          pdimKey: primaryKey,
          sizeBytes: totalBytes,
          downloadedBytes: totalBytes,
          completedAt: new Date(),
        })
        .where(eq(datasetDownloads.id, downloadId));

      await db
        .update(discoveredDatasets)
        .set({ isDownloaded: true, isQueued: false })
        .where(eq(discoveredDatasets.id, dataset.id));

      progress.status = "complete";
      progress.pdimKey = primaryKey;
      progress.sizeBytes = totalBytes;
      progress.downloadedBytes = totalBytes;
      progress.percent = 100;
      progress.completedAt = new Date();
      this.activeDownloads.set(downloadId, progress);

      logger.info(
        `[DatasetDownload] Done: "${dataset.name}" → ${pdimKeys.length} of ${resolved.total} file(s) in PDIM ` +
          `(${(totalBytes / 1024 / 1024).toFixed(1)} MB total)`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`[DatasetDownload] Failed "${dataset.name}": ${msg}`);

      await db
        .update(datasetDownloads)
        .set({ status: "error", errorMessage: msg.slice(0, 500) })
        .where(eq(datasetDownloads.id, downloadId));

      await db
        .update(discoveredDatasets)
        .set({ isQueued: false })
        .where(eq(discoveredDatasets.id, dataset.id));

      progress.status = "error";
      progress.errorMessage = msg;
      this.activeDownloads.set(downloadId, progress);
    }

    return progress;
  }

  /** Progress for all active/recent downloads. */
  getActiveProgress(): DownloadProgress[] {
    return [...this.activeDownloads.values()];
  }

  getProgress(downloadId: number): DownloadProgress | null {
    return this.activeDownloads.get(downloadId) ?? null;
  }

  /** Historical download records from DB. */
  async listDownloads(
    limit = 50,
  ): Promise<(typeof datasetDownloads.$inferSelect)[]> {
    const rows = await db.select().from(datasetDownloads);
    return rows
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
  }

  /** Auto-download all newly discovered datasets that haven't been downloaded yet. */
  async autoDownloadNew(
    opts: {
      category?: string;
      maxDatasets?: number;
      minLikes?: number;
      sources?: string[];
    } = {},
  ): Promise<number[]> {
    const rows = await db.select().from(discoveredDatasets);
    const candidates = rows
      .filter((r) => {
        if (r.isDownloaded || r.isQueued) return false;
        if (refusal(r)) return false;
        if (opts.category && r.category !== opts.category) return false;
        if (opts.minLikes !== undefined && (r.likes ?? 0) < opts.minLikes)
          return false;
        if (opts.sources && !opts.sources.includes(r.source)) return false;
        return true;
      })
      .sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0))
      .slice(0, opts.maxDatasets ?? 10);

    return this.enqueueMany(candidates.map((c) => c.id));
  }

  /**
   * Rebuild the in-memory queue from the DB on boot. The queue and
   * activeDownloads map are in-process, so a restart orphans everything that was
   * mid-flight. Here we:
   *   - reset any download stuck in "downloading" back to "pending" (its stream
   *     died with the old process), and
   *   - re-enqueue every "pending" download id,
   * then kick the processor so in-flight work resumes automatically instead of
   * silently stalling until someone re-triggers it.
   */
  async recoverPendingDownloads(): Promise<number> {
    const stuck = await db
      .update(datasetDownloads)
      .set({ status: "pending", startedAt: null })
      .where(eq(datasetDownloads.status, "downloading"))
      .returning();
    if (stuck.length > 0) {
      logger.warn(
        `[DatasetDownload] Reset ${stuck.length} stuck "downloading" → "pending" after restart`,
      );
    }

    const pending = await db
      .select()
      .from(datasetDownloads)
      .where(eq(datasetDownloads.status, "pending"));

    const ids = pending.map((d) => d.id);

    if (ids.length > 0) {
      logger.info(
        `[DatasetDownload] Recovered ${ids.length} pending download(s) into queue after restart`,
      );
      // The processor dedupes ids already queued/in-flight, so re-adding is safe.
      this.processor.add(ids);
    }
    return ids.length;
  }

  /** Live snapshot of the parallel processor + memory budget for monitoring. */
  getProcessorStats(): {
    active: number;
    queued: number;
    concurrency: number;
    memory: { total: number; available: number; waiting: number };
  } {
    return { ...this.processor.stats, memory: this.memoryBudget.stats };
  }
}

export const datasetDownloader = DatasetDownloadService.getInstance();
