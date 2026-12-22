import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import React from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { startDisposablePostgres } from "../payment-processing/helpers-database-postgres.mjs";
import {
  HybridStorageService,
} from "../../server/services/hybridStorageService.js";
import { HybridStorageRepository } from "../../server/services/hybridStorageRepository.js";
import { HybridImmutableByteStore } from "../../server/services/hybridImmutableByteStore.js";
import { SocialMediaJobRepository } from "../../server/services/socialMediaJobRepository.js";
import {
  createLatestVideoOrMusicVideoJobHandler,
  createLatestVideoJobHandler,
  createVideoJobPollHandler,
} from "../../server/routes/socialMediaJobHandlers.js";

function generateRealMp4(dir: string): Buffer {
  const outPath = path.join(dir, "fixture-output.mp4");
  execFileSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=navy:s=160x90:d=1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-y",
      outPath,
    ],
    { timeout: 30_000 },
  );
  return fs.readFileSync(outPath);
}

function probeVideoCodec(mp4Bytes: Buffer, dir: string, name: string): { codec: string; width: number; height: number } {
  const probePath = path.join(dir, name);
  fs.writeFileSync(probePath, mp4Bytes);
  const raw = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=codec_name,width,height",
      "-of",
      "json",
      probePath,
    ],
    { encoding: "utf8", timeout: 15_000 },
  );
  const parsed = JSON.parse(raw) as {
    streams?: Array<{ codec_name?: string; width?: number; height?: number }>;
  };
  const stream = parsed.streams?.[0];
  assert.ok(stream?.codec_name, "ffprobe must decode a video stream");
  return {
    codec: stream.codec_name,
    width: Number(stream.width ?? 0),
    height: Number(stream.height ?? 0),
  };
}

describe("Video Generator media persistence, owner delivery, reload survival, and failure/retry", () => {
  let tmpDir: string;
  let mp4Bytes: Buffer;
  let pgCluster: { pool: { query: (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }; stop: () => Promise<void> };
  let hybridService: HybridStorageService;
  let jobRepo: SocialMediaJobRepository;
  let server: http.Server;
  let baseUrl: string;
  let shouldFailNextGenerate = false;
  let generatePostCount = 0;
  let generateDeferred: { resolve: () => void } | null = null;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "video-gen-verify-"));
    mp4Bytes = generateRealMp4(tmpDir);

    pgCluster = await startDisposablePostgres();
    await pgCluster.pool.query(
      "CREATE TABLE users(id varchar PRIMARY KEY); INSERT INTO users(id) VALUES('owner-user'),('foreign-user')",
    );
    await pgCluster.pool.query(await readFile("migrations/0097_hybrid_storage_metadata.sql", "utf8"));
    await pgCluster.pool.query(await readFile("migrations/0098_social_media_jobs.sql", "utf8"));

    const blobs = new Map<string, string>();
    const authority = {
      async get(key: string) {
        return blobs.get(key) ?? null;
      },
      async set(key: string, value: string) {
        blobs.set(key, value);
        return "OK";
      },
      async setnx(key: string, value: string) {
        if (blobs.has(key)) return 0;
        blobs.set(key, value);
        return 1;
      },
      async del(...keys: string[]) {
        for (const key of keys) blobs.delete(key);
      },
    };
    const legacyPocket = {
      async write(_key: string, data: Buffer) {
        return { compressedSize: data.length };
      },
      async read() {
        throw new Error("Missing legacy pocket entry");
      },
      async delete() {
        return false;
      },
    };
    hybridService = new HybridStorageService({
      repository: new HybridStorageRepository(pgCluster.pool),
      byteStore: new HybridImmutableByteStore(authority),
      openPocket: async () => legacyPocket,
      loadLegacy: async () => null,
    });
    await hybridService.initialize();
    jobRepo = new SocialMediaJobRepository(pgCluster.pool);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const userId = req.header("x-test-user");
      if (userId) {
        (req as unknown as { user: { id: string } }).user = { id: userId };
      }
      next();
    });

    app.post("/api/social/generate-video", async (req, res) => {
      const userId = (req as unknown as { user?: { id: string } }).user?.id;
      if (!userId) return res.status(401).json({ success: false, message: "Authentication required" });
      generatePostCount += 1;
      if (generateDeferred) {
        await new Promise<void>((resolve) => {
          const prev = generateDeferred;
          generateDeferred = {
            resolve: () => {
              prev?.resolve();
              resolve();
            },
          };
        });
      }
      const jobId = `video_test_${Date.now()}_${generatePostCount}`;
      const lease = await jobRepo.create("video", jobId, userId);

      if (shouldFailNextGenerate) {
        await jobRepo.finish(lease, { status: "error", error: "Simulated MaxCore render failure" });
        return res.json({ success: true, job_id: jobId, status: "processing" });
      }

      // Mirror advancedVideoRendererService.ts: private owner-only hybrid storage upload
      const upload = await hybridService.upload(
        userId,
        `${jobId}.mp4`,
        mp4Bytes,
        "video/mp4",
        { folder: "videos", isPublic: false },
      );
      const url = await hybridService.getDownloadUrl(userId, upload.key);
      await jobRepo.finish(lease, {
        status: "done",
        result: {
          success: true,
          url,
          width: 160,
          height: 90,
          duration: 1,
          scenes_rendered: 1,
          source: "MaxCoreAI",
        },
      });
      return res.json({ success: true, job_id: jobId, status: "processing" });
    });

    app.get("/api/social/video-jobs/latest", createLatestVideoJobHandler(jobRepo));
    app.get("/api/social/media-jobs/latest", createLatestVideoOrMusicVideoJobHandler(jobRepo));
    app.get("/api/social/video-job/:jobId", createVideoJobPollHandler(jobRepo));

    // Mirror server/routes/storage.ts GET /api/storage/hybrid/file/*key
    app.get("/api/storage/hybrid/file/*key", async (req, res) => {
      const userId = (req as unknown as { user?: { id: string } }).user?.id;
      if (!userId) return res.status(401).json({ error: "Authentication required" });
      const rawKey = (req.params as Record<string, string | string[]>).key;
      const key = Array.isArray(rawKey) ? rawKey.join("/") : String(rawKey ?? "");
      try {
        const buffer = await hybridService.read(userId, key);
        const metadata = await hybridService.getMetadata(key);
        res.setHeader("Content-Type", metadata?.mimeType || "video/mp4");
        res.setHeader("Cache-Control", "private, no-store");
        res.setHeader("Accept-Ranges", "bytes");
        const range = req.headers.range;
        if (range) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(range);
          if (!match) return res.status(416).end();
          const start = match[1] ? Number(match[1]) : 0;
          const end = match[2] ? Math.min(Number(match[2]), buffer.length - 1) : buffer.length - 1;
          const chunk = buffer.subarray(start, end + 1);
          res.status(206);
          res.setHeader("Content-Range", `bytes ${start}-${end}/${buffer.length}`);
          res.setHeader("Content-Length", chunk.length);
          return res.end(chunk);
        }
        res.setHeader("Content-Length", buffer.length);
        return res.send(buffer);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Access denied:")) {
          return res.status(403).json({ error: "Access denied" });
        }
        return res.status(404).json({ error: "File not found" });
      }
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await pgCluster?.stop();
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  }, 30_000);

  beforeEach(() => {
    shouldFailNextGenerate = false;
    generatePostCount = 0;
    generateDeferred = null;
  });

  it("enforces private owner-only storage in advancedVideoRendererService and storage route", () => {
    const rendererSource = fs.readFileSync("server/services/advancedVideoRendererService.ts", "utf8");
    expect(rendererSource).not.toMatch(/folder:\s*"videos",\s*isPublic:\s*true/);
    expect(rendererSource).toMatch(/folder:\s*"videos",\s*isPublic:\s*false/);

    const storageRouteSource = fs.readFileSync("server/routes/storage.ts", "utf8");
    const hybridIdx = storageRouteSource.indexOf('"/hybrid/file/*key"');
    expect(hybridIdx).toBeGreaterThan(-1);
    const hybridEnd = storageRouteSource.indexOf('router.delete(\n  "/hybrid/file/*key"', hybridIdx);
    const hybridHandler = storageRouteSource.slice(hybridIdx, hybridEnd > hybridIdx ? hybridEnd : hybridIdx + 3200);
    expect(hybridHandler).toContain('res.setHeader("Cache-Control", "private, no-store")');
    expect(hybridHandler).toContain('error.message.startsWith("Access denied:")');
    expect(hybridHandler).toContain("res.status(403)");
  });

  it("generates, persists, delivers decodable H.264 MP4 to owner, survives reload, and blocks foreign/anonymous callers", async () => {
    // 1. Anonymous POST is rejected
    const anonPost = await fetch(`${baseUrl}/api/social/generate-video`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ platform: "tiktok", topic: "New release teaser" }),
    });
    expect(anonPost.status).toBe(401);

    // 2. Owner generates video
    const genResp = await fetch(`${baseUrl}/api/social/generate-video`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "owner-user" },
      body: JSON.stringify({ platform: "tiktok", topic: "New release teaser" }),
    });
    expect(genResp.status).toBe(200);
    const genBody = (await genResp.json()) as { success: boolean; job_id: string };
    expect(genBody.success).toBe(true);
    expect(genBody.job_id).toBeTruthy();

    // 3. Owner polls job to completion
    const pollResp = await fetch(`${baseUrl}/api/social/video-job/${encodeURIComponent(genBody.job_id)}`, {
      headers: { "x-test-user": "owner-user" },
    });
    expect(pollResp.status).toBe(200);
    const pollBody = (await pollResp.json()) as { status: string; url: string; video_url: string };
    expect(pollBody.status).toBe("completed");
    expect(pollBody.url).toMatch(/^\/api\/storage\/hybrid\/file\//);
    expect(pollBody.video_url).toBe(pollBody.url);

    // 4. Owner fetches the delivered MP4 and ffprobe decodes it as valid H.264
    const mediaResp = await fetch(`${baseUrl}${pollBody.url}`, {
      headers: { "x-test-user": "owner-user" },
    });
    expect(mediaResp.status).toBe(200);
    expect(mediaResp.headers.get("content-type")).toBe("video/mp4");
    expect(mediaResp.headers.get("cache-control")).toBe("private, no-store");
    const deliveredBytes = Buffer.from(await mediaResp.arrayBuffer());
    expect(deliveredBytes.equals(mp4Bytes)).toBe(true);

    const decoded = probeVideoCodec(deliveredBytes, tmpDir, "delivered-owner.mp4");
    expect(decoded.codec).toBe("h264");
    expect(decoded.width).toBe(160);
    expect(decoded.height).toBe(90);

    // 5. Range request for owner playback seeking succeeds (206)
    const rangeResp = await fetch(`${baseUrl}${pollBody.url}`, {
      headers: { "x-test-user": "owner-user", Range: "bytes=0-255" },
    });
    expect(rangeResp.status).toBe(206);
    expect((await rangeResp.arrayBuffer()).byteLength).toBe(256);

    // 6. Reload survival: even when an older expired processing job exists,
    //    expiring it must not shadow the newer completed video on reload.
    await pgCluster.pool.query(
      `INSERT INTO social_media_jobs (id, family, owner_id, status, lease_token, lease_expires_at, created_at, updated_at)
       VALUES ('video_older_abandoned', 'video', 'owner-user', 'processing', 'old-token',
               clock_timestamp() - interval '5 minutes',
               clock_timestamp() - interval '10 minutes',
               clock_timestamp() - interval '10 minutes')`,
    );
    const reloadedRepo = new SocialMediaJobRepository(pgCluster.pool);
    const latestFromFreshRepo = await reloadedRepo.getLatest("video", "owner-user");
    expect(latestFromFreshRepo?.id).toBe(genBody.job_id);
    expect(latestFromFreshRepo?.status).toBe("done");
    expect(latestFromFreshRepo?.result?.url).toBe(pollBody.url);

    const latestResp = await fetch(`${baseUrl}/api/social/video-jobs/latest`, {
      headers: { "x-test-user": "owner-user" },
    });
    expect(latestResp.status).toBe(200);
    const latestBody = (await latestResp.json()) as { job: { id: string; status: string; url: string } };
    expect(latestBody.job.id).toBe(genBody.job_id);
    expect(latestBody.job.status).toBe("completed");
    expect(latestBody.job.url).toBe(pollBody.url);

    const musicVideoLease = await reloadedRepo.create("music-video", "mvjob_latest_music", "owner-user");
    await reloadedRepo.finish(musicVideoLease, {
      status: "done",
      result: { success: true, url: pollBody.url, thumbnail_url: null },
    });
    const latestMediaResp = await fetch(`${baseUrl}/api/social/media-jobs/latest`, {
      headers: { "x-test-user": "owner-user" },
    });
    expect(latestMediaResp.status).toBe(200);
    expect(await latestMediaResp.json()).toMatchObject({
      job: { id: "mvjob_latest_music", kind: "music-video", status: "completed", url: pollBody.url },
    });

    // 7. Cross-account isolation: foreign account cannot retrieve media, job status, or latest job
    const foreignMedia = await fetch(`${baseUrl}${pollBody.url}`, {
      headers: { "x-test-user": "foreign-user" },
    });
    expect(foreignMedia.status).toBe(403);

    const foreignJob = await fetch(`${baseUrl}/api/social/video-job/${encodeURIComponent(genBody.job_id)}`, {
      headers: { "x-test-user": "foreign-user" },
    });
    expect(foreignJob.status).toBe(404);

    const foreignLatest = await fetch(`${baseUrl}/api/social/media-jobs/latest`, {
      headers: { "x-test-user": "foreign-user" },
    });
    expect(foreignLatest.status).toBe(200);
    expect(await foreignLatest.json()).toEqual({ job: null });

    // 8. Anonymous caller denied on media, job status, and latest job
    const anonMedia = await fetch(`${baseUrl}${pollBody.url}`);
    expect(anonMedia.status).toBe(401);
    const anonJob = await fetch(`${baseUrl}/api/social/video-job/${encodeURIComponent(genBody.job_id)}`);
    expect(anonJob.status).toBe(401);
    const anonLatest = await fetch(`${baseUrl}/api/social/media-jobs/latest`);
    expect(anonLatest.status).toBe(401);
  }, 60_000);

  it("forces generation failure, prevents duplicate submit, does not claim success, and retries cleanly", async () => {
    // Verify forced failure persists error status and retry creates a distinct succeeding job
    shouldFailNextGenerate = true;
    const failedStart = await fetch(`${baseUrl}/api/social/generate-video`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "owner-user" },
      body: JSON.stringify({ platform: "tiktok", topic: "Failure test" }),
    });
    expect(failedStart.status).toBe(200);
    const failedInit = (await failedStart.json()) as { job_id: string };
    const failedPoll = await fetch(`${baseUrl}/api/social/video-job/${encodeURIComponent(failedInit.job_id)}`, {
      headers: { "x-test-user": "owner-user" },
    });
    expect(failedPoll.status).toBe(500);
    const failedBody = (await failedPoll.json()) as { status: string; error: string; url?: string };
    expect(failedBody.status).toBe("error");
    expect(failedBody.url).toBeUndefined();

    // Verify ServerVideoGenerator client contract for duplicate-submit prevention, failure, retry, and reload restore
    const componentSource = fs.readFileSync("client/src/components/content/ServerVideoGenerator.tsx", "utf8");
    expect(componentSource).toContain("inFlightSubmitRef");
    expect(componentSource).toContain("if (inFlightSubmitRef.current) return;");
    expect(componentSource).toContain("/api/social/media-jobs/latest");
    expect(componentSource).toContain('data-testid="video-generation-error"');
    expect(componentSource).toContain('data-testid="button-retry-video-generation"');

    // Retry after failure succeeds cleanly with a new durable video
    shouldFailNextGenerate = false;
    const retryStart = await fetch(`${baseUrl}/api/social/generate-video`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "owner-user" },
      body: JSON.stringify({ platform: "tiktok", topic: "Failure test" }),
    });
    expect(retryStart.status).toBe(200);
    const retryInit = (await retryStart.json()) as { job_id: string };
    expect(retryInit.job_id).not.toBe(failedInit.job_id);
    expect(generatePostCount).toBe(2);

    const retryPoll = await fetch(`${baseUrl}/api/social/video-job/${encodeURIComponent(retryInit.job_id)}`, {
      headers: { "x-test-user": "owner-user" },
    });
    expect(retryPoll.status).toBe(200);
    const retryBody = (await retryPoll.json()) as { status: string; url: string };
    expect(retryBody.status).toBe("completed");
    expect(retryBody.url).toMatch(/^\/api\/storage\/hybrid\/file\//);

    const retryMedia = await fetch(`${baseUrl}${retryBody.url}`, {
      headers: { "x-test-user": "owner-user" },
    });
    expect(retryMedia.status).toBe(200);
    const decodedRetry = probeVideoCodec(Buffer.from(await retryMedia.arrayBuffer()), tmpDir, "delivered-retry.mp4");
    expect(decodedRetry.codec).toBe("h264");
  }, 60_000);
});
