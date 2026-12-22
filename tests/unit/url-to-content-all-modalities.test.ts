import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startDisposablePostgres } from "../payment-processing/helpers-database-postgres.mjs";
import { normalizePublicUserUrl } from "../../server/services/safeUrlFetch.js";
import { parseUrl } from "../../server/services/advancedUrlParser.js";
import { validateGeneratedArtifact } from "../../server/services/generatedArtifactValidation.js";
import { HybridStorageService } from "../../server/services/hybridStorageService.js";
import { HybridStorageRepository } from "../../server/services/hybridStorageRepository.js";
import { HybridImmutableByteStore } from "../../server/services/hybridImmutableByteStore.js";
import { SocialMediaJobRepository } from "../../server/services/socialMediaJobRepository.js";
import {
  createLatestUrlContentJobHandler,
  createUrlContentJobPollHandler,
  createSaveUrlContentJobHandler,
  createDeleteUrlContentJobItemHandler,
  createReplaceUrlContentJobItemHandler,
} from "../../server/routes/socialMediaJobHandlers.js";

function createRealFixtures(dir: string): {
  pngBytes: Buffer;
  wavBytes: Buffer;
  mp4Bytes: Buffer;
} {
  const pngPath = path.join(dir, "fixture.png");
  const wavPath = path.join(dir, "fixture.wav");
  const mp4Path = path.join(dir, "fixture.mp4");

  execFileSync(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=teal:s=160x90:d=0.1", "-frames:v", "1", "-y", pngPath],
    { timeout: 20_000 },
  );
  execFileSync(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-ar", "44100", "-ac", "1", "-y", wavPath],
    { timeout: 20_000 },
  );
  execFileSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=indigo:s=160x90:d=1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-y",
      mp4Path,
    ],
    { timeout: 30_000 },
  );

  return {
    pngBytes: fs.readFileSync(pngPath),
    wavBytes: fs.readFileSync(wavPath),
    mp4Bytes: fs.readFileSync(mp4Path),
  };
}

describe("URL-to-content generation: unrestricted public URLs and all 4 content types (text, image, audio, video)", () => {
  let tmpDir: string;
  let fixtures: { pngBytes: Buffer; wavBytes: Buffer; mp4Bytes: Buffer };
  let pgCluster: { pool: { query: (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }; stop: () => Promise<void> };
  let hybridService: HybridStorageService;
  let jobRepo: SocialMediaJobRepository;
  let userObjectStore: Map<string, { bytes: Buffer; contentType: string }>;
  let failMediaDeletion = false;
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "url-to-content-verify-"));
    fixtures = createRealFixtures(tmpDir);
    userObjectStore = new Map();

    pgCluster = await startDisposablePostgres();
    await pgCluster.pool.query(
      "CREATE TABLE users(id varchar PRIMARY KEY); INSERT INTO users(id) VALUES('owner-user'),('foreign-user')",
    );
    await pgCluster.pool.query(`
      CREATE TABLE posts(id varchar PRIMARY KEY, user_id varchar NOT NULL, media_urls text[]);
      CREATE TABLE content_calendar(id varchar PRIMARY KEY, user_id varchar NOT NULL, media_urls text[])
    `);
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
    hybridService = new HybridStorageService({
      repository: new HybridStorageRepository(pgCluster.pool),
      byteStore: new HybridImmutableByteStore(authority),
      openPocket: async () => ({
        async write(_key: string, data: Buffer) {
          return { compressedSize: data.length };
        },
        async read() {
          throw new Error("Missing legacy pocket entry");
        },
        async delete() {
          return false;
        },
      }),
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

    app.post("/api/social/url-content-jobs", createSaveUrlContentJobHandler(jobRepo));
    app.get("/api/social/url-content-jobs/latest", createLatestUrlContentJobHandler(jobRepo));
    app.get(
      "/api/social/url-content-jobs/:jobId/status",
      createUrlContentJobPollHandler(jobRepo),
    );
    failMediaDeletion = false;
    app.delete(
      "/api/social/url-content-jobs/:jobId/items/:itemId",
      createDeleteUrlContentJobItemHandler(jobRepo, async (ownerId, mediaUrl, jobId, itemId) => {
        if (failMediaDeletion) throw new Error("Storage is unavailable");
        if (await jobRepo.isGeneratedMediaReferenced(ownerId, mediaUrl, jobId, itemId)) {
          return;
        }
        const parsed = new URL(mediaUrl, "https://maxbooster.invalid");
        const prefix = "/api/storage/file/";
        if (parsed.pathname.startsWith(prefix)) {
          const key = decodeURIComponent(parsed.pathname.slice(prefix.length));
          if (!key.startsWith(`users/${ownerId}/`)) {
            throw new Error("Access denied");
          }
          userObjectStore.delete(key);
        }
      }),
    );
    app.patch(
      "/api/social/url-content-jobs/:jobId/items/:itemId",
      createReplaceUrlContentJobItemHandler(jobRepo),
    );

    // Mirror server/routes.ts GET /api/storage/file/*key (for users/<ownerId>/generated-images & generated-audio)
    app.get("/api/storage/file/*key", (req, res) => {
      const userId = (req as unknown as { user?: { id: string } }).user?.id;
      if (!userId) return res.status(401).json({ message: "Not authenticated" });
      const rawKey = (req.params as Record<string, string | string[]>).key;
      const key = Array.isArray(rawKey) ? rawKey.join("/") : String(rawKey ?? "");
      if (key.startsWith("users/")) {
        const ownerId = key.split("/")[1];
        if (ownerId !== userId) {
          return res.status(403).json({ message: "Access denied" });
        }
      }
      const entry = userObjectStore.get(key);
      if (!entry) return res.status(404).json({ message: "File not found" });
      res.setHeader("Content-Type", entry.contentType);
      res.setHeader("Cache-Control", "private, no-store");
      return res.send(entry.bytes);
    });

    // Mirror server/routes/storage.ts GET /api/storage/hybrid/file/*key (for private generated videos)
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

  it("accepts all public URL types without domain, TLD, path, or bare-domain limitations while keeping SSRF guards intact", async () => {
    const publicUrls = [
      "https://example.com/blog/launch-announcement",
      "http://archive.example.org/press/kit.pdf",
      "example.com/custom-landing-page",
      "www.independent-merch.shop/products/vinyl?edition=deluxe&ref=ig#details",
      "open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
      "spotify:track:4cOdK2wGLETKBW3PvgPWqT",
      "spotify:album:1DFixLWuPkv3KT3TnV35m3",
      "https://docs.startup.dev:8443/v2/api/releases.json",
      "docs.startup.dev:8443/v2/api/releases.json",
      "https://münchen.de/konzert/2026",
      "https://sub.region.co.jp/news/headline?lang=en",
      "https://youtu.be/dQw4w9WgXcQ",
      "https://artist.bandcamp.com/album/midnight-sessions",
      "https://www.nytimes.com/2026/05/01/arts/music/review.html",
      "https://my-portfolio.xyz/work/audio-reel",
    ];

    for (const candidate of publicUrls) {
      const normalized = normalizePublicUserUrl(candidate);
      expect(normalized).toMatch(/^https?:\/\//);
      const parsed = await parseUrl(candidate, { skipFetch: true });
      expect(parsed.url).toMatch(/^https?:\/\//);
      expect(parsed.host).toBeTruthy();
    }

    // Security boundary: private, loopback, metadata, credentialed, and non-http(s) URLs remain fail-closed
    const blockedUrls = [
      "http://localhost:5000/admin",
      "localhost:5000/admin",
      "http://127.0.0.1/secret",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/internal",
      "http://192.168.1.1/router",
      "http://[::1]/loopback",
      "https://user:pass@example.com/private",
      "file:///etc/passwd",
      `${"java"}script:alert(1)`,
      "data:text/html,<h1>hi</h1>",
      "ftp://example.com/archive.zip",
    ];
    for (const blocked of blockedUrls) {
      expect(() => normalizePublicUserUrl(blocked), blocked).toThrow();
    }
  });

  it("persists URL media work before rendering, deduplicates starts, and owner-fences resumable status", async () => {
    const jobId = "urlcontent_resume_contract";
    const retryRequest = {
      url: "https://example.com/article",
      platforms: ["instagram", "tiktok", "facebook"],
      targetAudience: "fans",
      format: "image",
      tone: "professional",
    };
    const initialResult = {
      url: retryRequest.url,
      format: retryRequest.format,
      sourceContent: [
        { platform: "instagram", content: "Instagram source copy" },
        { platform: "tiktok", content: "TikTok source copy" },
      ],
      failedPlatforms: ["facebook"],
      retryRequest,
    };
    const started = await jobRepo.createOrGet(
      "url-content",
      jobId,
      "owner-user",
      initialResult,
    );
    expect(started.created).toBe(true);
    if (!started.created) throw new Error("Expected a newly created URL media job");

    const duplicate = await jobRepo.createOrGet(
      "url-content",
      jobId,
      "owner-user",
      { ...initialResult, sourceContent: [] },
    );
    expect(duplicate.created).toBe(false);
    if (duplicate.created) throw new Error("Duplicate request unexpectedly created a job");
    expect(duplicate.job?.status).toBe("processing");
    expect(duplicate.job?.result?.sourceContent).toEqual(
      initialResult.sourceContent,
    );

    const foreignCollision = await jobRepo.createOrGet(
      "url-content",
      jobId,
      "foreign-user",
      initialResult,
    );
    expect(foreignCollision).toEqual({ created: false, job: undefined });

    const ownerProcessing = await fetch(
      `${baseUrl}/api/social/url-content-jobs/${jobId}/status`,
      { headers: { "x-test-user": "owner-user" } },
    );
    expect(ownerProcessing.status).toBe(200);
    expect((await ownerProcessing.json()).job).toMatchObject({
      id: jobId,
      status: "processing",
      url: retryRequest.url,
      format: "image",
      retryRequest,
      platformProgress: [
        { platform: "instagram", status: "pending" },
        { platform: "tiktok", status: "pending" },
        { platform: "facebook", status: "failed" },
      ],
    });
    const latestProcessing = await fetch(
      `${baseUrl}/api/social/url-content-jobs/latest`,
      { headers: { "x-test-user": "owner-user" } },
    );
    expect((await latestProcessing.json()).job).toMatchObject({
      id: jobId,
      status: "processing",
      retryRequest,
      platformProgress: [
        { platform: "instagram", status: "pending" },
        { platform: "tiktok", status: "pending" },
        { platform: "facebook", status: "failed" },
      ],
    });
    const newerTextLease = await jobRepo.create(
      "url-content",
      "urlcontent_newer_text_result",
      "owner-user",
    );
    expect(
      await jobRepo.finish(newerTextLease, {
        status: "done",
        result: {
          url: "https://example.com/newer",
          format: "text",
          generatedContent: [{ id: "newer-text", platform: "instagram", content: "Copy" }],
        },
      }),
    ).toBe(true);
    const latestAfterNewerText = await fetch(
      `${baseUrl}/api/social/url-content-jobs/latest`,
      { headers: { "x-test-user": "owner-user" } },
    );
    expect((await latestAfterNewerText.json()).job).toMatchObject({
      id: jobId,
      status: "processing",
    });
    const foreignPoll = await fetch(
      `${baseUrl}/api/social/url-content-jobs/${jobId}/status`,
      { headers: { "x-test-user": "foreign-user" } },
    );
    expect(foreignPoll.status).toBe(404);
    const anonymousPoll = await fetch(
      `${baseUrl}/api/social/url-content-jobs/${jobId}/status`,
    );
    expect(anonymousPoll.status).toBe(401);

    const imageUrl = "/api/storage/file/users/owner-user/resume.png";
    expect(
      await jobRepo.finish(started.lease, {
        status: "done",
        result: {
          ...initialResult,
          failedPlatforms: ["tiktok", "facebook"],
          generatedContent: [
            {
              id: "resume-item",
              platform: "instagram",
              format: "image",
              content: "A source-grounded caption",
              mediaUrl: imageUrl,
            },
          ],
        },
      }),
    ).toBe(true);
    const completedPoll = await fetch(
      `${baseUrl}/api/social/url-content-jobs/${jobId}/status`,
      { headers: { "x-test-user": "owner-user" } },
    );
    expect((await completedPoll.json()).job).toMatchObject({
      id: jobId,
      status: "completed",
      generatedContent: [
        {
          id: "resume-item",
          generationJobId: jobId,
          generationItemId: "resume-item",
          mediaUrl: imageUrl,
        },
      ],
      platformProgress: [
        { platform: "instagram", status: "complete" },
        { platform: "tiktok", status: "failed" },
        { platform: "facebook", status: "failed" },
      ],
    });
  });

  it("restores partial per-platform media status from the latest saved job", async () => {
    const jobId = "urlcontent_platform_progress_restore";
    const lease = await jobRepo.create("url-content", jobId, "owner-user");
    expect(
      await jobRepo.finish(lease, {
        status: "done",
        result: {
          url: "https://example.com/progress",
          format: "audio",
          retryRequest: {
            url: "https://example.com/progress",
            platforms: ["instagram", "tiktok"],
            format: "audio",
          },
          generatedContent: [
            {
              id: "instagram-audio",
              platform: "instagram",
              format: "audio",
              mediaUrl: "/api/storage/file/users/owner-user/audio.mp3",
            },
          ],
          failedPlatforms: ["tiktok"],
        },
      }),
    ).toBe(true);

    const latest = await fetch(
      `${baseUrl}/api/social/url-content-jobs/latest`,
      { headers: { "x-test-user": "owner-user" } },
    );
    expect((await latest.json()).job).toMatchObject({
      id: jobId,
      status: "completed",
      platformProgress: [
        { platform: "instagram", status: "complete" },
        { platform: "tiktok", status: "failed" },
      ],
    });
  });

  it("marks every unresolved platform failed when its persisted render fails", async () => {
    const jobId = "urlcontent_platform_progress_error";
    const lease = await jobRepo.create("url-content", jobId, "owner-user");
    expect(
      await jobRepo.finish(lease, {
        status: "error",
        error: "URL media generation failed",
        result: {
          url: "https://example.com/failed-render",
          format: "video",
          sourceContent: [
            { platform: "instagram", content: "Instagram copy" },
            { platform: "youtube", content: "YouTube copy" },
          ],
          retryRequest: {
            url: "https://example.com/failed-render",
            platforms: ["instagram", "youtube"],
            format: "video",
          },
          failedPlatforms: [],
        },
      }),
    ).toBe(true);

    const response = await fetch(
      `${baseUrl}/api/social/url-content-jobs/${jobId}/status`,
      { headers: { "x-test-user": "owner-user" } },
    );
    expect((await response.json()).job).toMatchObject({
      id: jobId,
      status: "error",
      platformProgress: [
        { platform: "instagram", status: "failed" },
        { platform: "youtube", status: "failed" },
      ],
    });
  });

  it("persists, decodes, reloads, and owner-fences all 4 URL-to-content formats (text, image, audio, video)", async () => {
    // Store real owner-scoped image (PNG), audio (WAV), and private hybrid video (MP4)
    const imageKey = "users/owner-user/generated-images/url-image.png";
    userObjectStore.set(imageKey, { bytes: fixtures.pngBytes, contentType: "image/png" });
    const imageUrl = `/api/storage/file/${imageKey}`;

    const audioKey = "users/owner-user/generated-audio/url-audio.wav";
    userObjectStore.set(audioKey, { bytes: fixtures.wavBytes, contentType: "audio/wav" });
    const audioUrl = `/api/storage/file/${audioKey}`;

    const videoUpload = await hybridService.upload(
      "owner-user",
      "url-video.mp4",
      fixtures.mp4Bytes,
      "video/mp4",
      { folder: "videos", isPublic: false },
    );
    const videoUrl = await hybridService.getDownloadUrl("owner-user", videoUpload.key);

    const cases: Array<{
      format: "text" | "image" | "audio" | "video";
      sourceUrl: string;
      mediaUrl?: string;
      expectedContentType?: string;
      validateKind?: "image" | "audio" | "video";
    }> = [
      { format: "text", sourceUrl: "example.com/news/new-single" },
      {
        format: "image",
        sourceUrl: "www.independent-merch.shop/products/vinyl",
        mediaUrl: imageUrl,
        expectedContentType: "image/png",
        validateKind: "image",
      },
      {
        format: "audio",
        sourceUrl: "spotify:track:4cOdK2wGLETKBW3PvgPWqT",
        mediaUrl: audioUrl,
        expectedContentType: "audio/wav",
        validateKind: "audio",
      },
      {
        format: "video",
        sourceUrl: "https://docs.startup.dev:8443/v2/api/releases.json",
        mediaUrl: videoUrl,
        expectedContentType: "video/mp4",
        validateKind: "video",
      },
    ];

    for (const testCase of cases) {
      const normalizedUrl = normalizePublicUserUrl(testCase.sourceUrl);
      const saveResp = await fetch(`${baseUrl}/api/social/url-content-jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-test-user": "owner-user" },
        body: JSON.stringify({
          url: normalizedUrl,
          format: testCase.format,
          generatedContent: [
            {
              platform: "instagram",
              format: testCase.format,
              caption: `Source-grounded ${testCase.format} post for ${normalizedUrl}`,
              content: `Source-grounded ${testCase.format} post for ${normalizedUrl}`,
              hashtags: ["#NewRelease"],
              ...(testCase.mediaUrl ? { mediaUrl: testCase.mediaUrl } : {}),
            },
          ],
          metadata: { title: `Verified ${testCase.format} source` },
        }),
      });
      expect(saveResp.status, `${testCase.format} save status`).toBe(200);

      // Reload survival via fresh repository & HTTP latest endpoint
      const latestResp = await fetch(`${baseUrl}/api/social/url-content-jobs/latest`, {
        headers: { "x-test-user": "owner-user" },
      });
      expect(latestResp.status).toBe(200);
      const latestBody = (await latestResp.json()) as {
        job: {
          status: string;
          url: string;
          format: string;
          generatedContent: Array<{ platform: string; format: string; mediaUrl?: string }>;
        };
      };
      expect(latestBody.job.status).toBe("completed");
      expect(latestBody.job.url).toBe(normalizedUrl);
      expect(latestBody.job.format).toBe(testCase.format);
      expect(latestBody.job.generatedContent).toHaveLength(1);

      // Cross-account isolation on latest job
      const foreignLatest = await fetch(`${baseUrl}/api/social/url-content-jobs/latest`, {
        headers: { "x-test-user": "foreign-user" },
      });
      expect(foreignLatest.status).toBe(200);
      expect(await foreignLatest.json()).toEqual({ job: null });

      // Anonymous caller denied on latest job
      const anonLatest = await fetch(`${baseUrl}/api/social/url-content-jobs/latest`);
      expect(anonLatest.status).toBe(401);

      // For image/audio/video: verify owner fetch + real decode + foreign 403 + anonymous 401
      if (testCase.mediaUrl && testCase.validateKind && testCase.expectedContentType) {
        const ownerMedia = await fetch(`${baseUrl}${testCase.mediaUrl}`, {
          headers: { "x-test-user": "owner-user" },
        });
        expect(ownerMedia.status).toBe(200);
        expect(ownerMedia.headers.get("content-type")).toBe(testCase.expectedContentType);
        expect(ownerMedia.headers.get("cache-control")).toBe("private, no-store");
        const bytes = Buffer.from(await ownerMedia.arrayBuffer());
        const probed = await validateGeneratedArtifact(bytes, testCase.validateKind);
        expect(probed.codec).toBeTruthy();

        const foreignMedia = await fetch(`${baseUrl}${testCase.mediaUrl}`, {
          headers: { "x-test-user": "foreign-user" },
        });
        expect(foreignMedia.status).toBe(403);

        const anonMedia = await fetch(`${baseUrl}${testCase.mediaUrl}`);
        expect(anonMedia.status).toBe(401);
      }
    }

    // Foreign user cannot save a job referencing owner-user's storage URL (raw, percent-encoded, hybrid, or smuggled in text)
    const encodedImageUrl = `/api/storage/file/${encodeURIComponent(imageKey)}`;
    for (const [format, spoofUrl] of [
      ["image", imageUrl],
      ["image", encodedImageUrl],
      ["video", videoUrl],
      ["text", encodedImageUrl],
    ] as const) {
      const spoofedSave = await fetch(`${baseUrl}/api/social/url-content-jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-test-user": "foreign-user" },
        body: JSON.stringify({
          url: "https://example.com/spoof",
          format,
          generatedContent: [{ platform: "instagram", format, content: "spoof", mediaUrl: spoofUrl }],
        }),
      });
      expect(spoofedSave.status, `spoof ${format} ${spoofUrl}`).toBe(403);
    }

    // Malformed percent-encoding returns 400 (not 503)
    const malformedSave = await fetch(`${baseUrl}/api/social/url-content-jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "owner-user" },
      body: JSON.stringify({
        url: "https://example.com/bad-encode",
        format: "image",
        generatedContent: [{ platform: "instagram", format: "image", content: "bad", mediaUrl: "/api/storage/file/%E0%A4%A" }],
      }),
    });
    expect(malformedSave.status).toBe(400);
  }, 60_000);

  it("deletes only an owner's saved result and media, preserves shared post media, and retains results on storage failure", async () => {
    const mediaKey = "users/owner-user/generated-images/delete-me.png";
    const mediaUrl = `/api/storage/file/${mediaKey}`;
    userObjectStore.set(mediaKey, { bytes: fixtures.pngBytes, contentType: "image/png" });
    const savedResponse = await fetch(`${baseUrl}/api/social/url-content-jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "owner-user" },
      body: JSON.stringify({
        url: "https://example.com/delete-test",
        format: "text",
        generatedContent: [
          { platform: "instagram", format: "text", content: "Text draft" },
          { platform: "tiktok", format: "image", content: "Image draft", mediaUrl },
        ],
      }),
    });
    expect(savedResponse.status).toBe(200);
    const saved = await savedResponse.json() as {
      id: string;
      generatedContent: Array<{ id: string }>;
    };
    const textItemId = saved.generatedContent[0].id;
    const mediaItemId = saved.generatedContent[1].id;

    expect((await fetch(
      `${baseUrl}/api/social/url-content-jobs/${saved.id}/items/${mediaItemId}`,
      { method: "DELETE" },
    )).status).toBe(401);

    const foreignDelete = await fetch(
      `${baseUrl}/api/social/url-content-jobs/${saved.id}/items/${mediaItemId}`,
      { method: "DELETE", headers: { "x-test-user": "foreign-user" } },
    );
    expect(foreignDelete.status).toBe(404);
    expect(userObjectStore.has(mediaKey)).toBe(true);

    const mediaDelete = await fetch(
      `${baseUrl}/api/social/url-content-jobs/${saved.id}/items/${mediaItemId}`,
      { method: "DELETE", headers: { "x-test-user": "owner-user" } },
    );
    expect(mediaDelete.status).toBe(200);
    expect(userObjectStore.has(mediaKey)).toBe(false);
    const afterMediaDelete = await fetch(`${baseUrl}/api/social/url-content-jobs/latest`, {
      headers: { "x-test-user": "owner-user" },
    });
    expect((await afterMediaDelete.json()).job.generatedContent.map((item: { id: string }) => item.id))
      .toEqual([textItemId]);

    expect((await fetch(
      `${baseUrl}/api/social/url-content-jobs/${saved.id}/items/${mediaItemId}`,
      { method: "DELETE", headers: { "x-test-user": "owner-user" } },
    )).status).toBe(404);
    expect((await fetch(
      `${baseUrl}/api/social/url-content-jobs/${saved.id}/items/${textItemId}`,
      { method: "DELETE", headers: { "x-test-user": "owner-user" } },
    )).status).toBe(200);
    const latestAfterEmptyJob = (await (await fetch(`${baseUrl}/api/social/url-content-jobs/latest`, {
      headers: { "x-test-user": "owner-user" },
    })).json()).job;
    expect(latestAfterEmptyJob).toBeNull();

    const retainedKey = "users/owner-user/generated-images/storage-error.png";
    const retainedUrl = `/api/storage/file/${retainedKey}`;
    userObjectStore.set(retainedKey, { bytes: fixtures.pngBytes, contentType: "image/png" });
    const storageFailureSave = await fetch(`${baseUrl}/api/social/url-content-jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "owner-user" },
      body: JSON.stringify({
        url: "https://example.com/storage-failure",
        format: "image",
        generatedContent: [{ platform: "instagram", format: "image", content: "Keep me", mediaUrl: retainedUrl }],
      }),
    });
    const failureJob = await storageFailureSave.json() as {
      id: string;
      generatedContent: Array<{ id: string }>;
    };
    failMediaDeletion = true;
    const failedDelete = await fetch(
      `${baseUrl}/api/social/url-content-jobs/${failureJob.id}/items/${failureJob.generatedContent[0].id}`,
      { method: "DELETE", headers: { "x-test-user": "owner-user" } },
    );
    failMediaDeletion = false;
    expect(failedDelete.status).toBe(503);
    expect(userObjectStore.has(retainedKey)).toBe(true);
    expect((await (await fetch(`${baseUrl}/api/social/url-content-jobs/latest`, {
      headers: { "x-test-user": "owner-user" },
    })).json()).job.generatedContent).toHaveLength(1);

    const sharedKey = "users/owner-user/generated-images/used-by-post.png";
    const sharedUrl = `/api/storage/file/${sharedKey}`;
    userObjectStore.set(sharedKey, { bytes: fixtures.pngBytes, contentType: "image/png" });
    const sharedSaveResponse = await fetch(`${baseUrl}/api/social/url-content-jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "owner-user" },
      body: JSON.stringify({
        url: "https://example.com/shared-media",
        format: "image",
        generatedContent: [{ platform: "instagram", format: "image", content: "Post media", mediaUrl: sharedUrl }],
      }),
    });
    const sharedSave = await sharedSaveResponse.json() as {
      id: string;
      generatedContent: Array<{ id: string }>;
    };
    await pgCluster.pool.query(
      "INSERT INTO posts(id,user_id,media_urls) VALUES($1,$2,$3)",
      ["scheduled-post", "owner-user", [sharedUrl]],
    );
    const sharedDelete = await fetch(
      `${baseUrl}/api/social/url-content-jobs/${sharedSave.id}/items/${sharedSave.generatedContent[0].id}`,
      { method: "DELETE", headers: { "x-test-user": "owner-user" } },
    );
    expect(sharedDelete.status).toBe(200);
    expect(userObjectStore.has(sharedKey)).toBe(true);
    expect((await pgCluster.pool.query("SELECT id FROM posts WHERE id='scheduled-post'")).rows)
      .toHaveLength(1);
  });

  it("regenerates a saved result in place without changing its owner, identity, or attached media", async () => {
    const mediaUrl = "/api/storage/file/users/owner-user/generated-images/keep-this.png";
    const savedResponse = await fetch(`${baseUrl}/api/social/url-content-jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "owner-user" },
      body: JSON.stringify({
        url: "https://example.com/regenerate-test",
        format: "image",
        generatedContent: [{
          platform: "instagram",
          format: "image",
          content: "Original caption",
          caption: "Original caption",
          mediaUrl,
        }],
      }),
    });
    const saved = await savedResponse.json() as {
      id: string;
      generatedContent: Array<{ id: string }>;
    };
    const itemId = saved.generatedContent[0].id;
    const path = `${baseUrl}/api/social/url-content-jobs/${saved.id}/items/${itemId}`;

    expect((await fetch(path, { method: "PATCH" })).status).toBe(401);
    expect((await fetch(path, {
      method: "PATCH",
      headers: { "x-test-user": "foreign-user", "Content-Type": "application/json" },
      body: JSON.stringify({ platform: "instagram", content: "Foreign rewrite" }),
    })).status).toBe(404);

    const updatedResponse = await fetch(path, {
      method: "PATCH",
      headers: { "x-test-user": "owner-user", "Content-Type": "application/json" },
      body: JSON.stringify({
        platform: "instagram",
        content: "Regenerated caption",
        caption: "Regenerated caption",
        hashtags: ["#FreshCopy"],
      }),
    });
    expect(updatedResponse.status).toBe(200);
    const updated = await updatedResponse.json() as {
      generatedContent: {
        id: string;
        generationJobId: string;
        generationItemId: string;
        content: string;
        mediaUrl: string;
      };
    };
    expect(updated.generatedContent).toMatchObject({
      id: itemId,
      generationJobId: saved.id,
      generationItemId: itemId,
      content: "Regenerated caption",
      mediaUrl,
    });

    const latest = await fetch(`${baseUrl}/api/social/url-content-jobs/latest`, {
      headers: { "x-test-user": "owner-user" },
    });
    const latestItem = (await latest.json()).job.generatedContent[0];
    expect(latestItem.id).toBe(itemId);
    expect(latestItem.content).toBe("Regenerated caption");
    expect(latestItem.mediaUrl).toBe(mediaUrl);
  });

  it("rejects failed/empty URL-content payloads and enforces duplicate-submit, failure, retry, and reload UI wiring", async () => {
    // Missing mediaUrl for non-text modality must fail validation (never claim success)
    const badMediaSave = await fetch(`${baseUrl}/api/social/url-content-jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "owner-user" },
      body: JSON.stringify({
        url: "https://example.com/no-media",
        format: "video",
        generatedContent: [{ platform: "tiktok", format: "video", content: "caption only" }],
      }),
    });
    expect(badMediaSave.status).toBe(400);

    // Empty generatedContent rejected
    const emptySave = await fetch(`${baseUrl}/api/social/url-content-jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "owner-user" },
      body: JSON.stringify({
        url: "https://example.com/empty",
        format: "text",
        generatedContent: [],
      }),
    });
    expect(emptySave.status).toBe(400);

    // Verify SocialMedia.tsx wires duplicate-submit guard, background status
    // restoration, durable output reload, and failure/retry UI.
    const socialPageSource = fs.readFileSync("client/src/pages/SocialMedia.tsx", "utf8");
    expect(socialPageSource).toContain("urlGenInFlightRef");
    expect(socialPageSource).toContain("urlGenInFlightRef.current || isRestoringUrlJob");
    expect(socialPageSource).toContain("/api/social/url-content-jobs/latest");
    expect(socialPageSource).toContain("/api/social/url-content-jobs/${encodeURIComponent(activeUrlJobId)}/status");
    expect(socialPageSource).toContain("platformProgress");
    expect(socialPageSource).toContain('data-testid={`${testId}-platforms`}');
    expect(socialPageSource).toContain("showStepProgress={urlGenerationProgress?.format === \"text\"}");
    expect(socialPageSource).toContain("requestId: crypto.randomUUID()");
    expect(socialPageSource).toContain("urlContentJob:");
    expect(socialPageSource).toContain("/api/social/url-content-jobs");
    expect(socialPageSource).toContain('data-testid="url-generation-error"');
    expect(socialPageSource).toContain('data-testid="button-retry-url-generation"');
    expect(socialPageSource).toContain('data-testid={`button-delete-generated-${item.generationItemId}`}');
    expect(socialPageSource).toContain('data-testid={`button-regenerate-generated-${item.generationItemId}`}');
    expect(socialPageSource).toContain('"/api/social/generate-from-url"');
    expect(socialPageSource).toContain('"PATCH"');
    expect(socialPageSource).toContain('setUrlGeneratedContent((previous) =>');
    expect(socialPageSource).toContain("The result is still saved.");
    expect(socialPageSource).toContain("Scheduled and published posts will not be changed.");
    expect(socialPageSource).toContain('job.recoveryState === "safe-to-retry"');
  });

  it("recovers expired URL-media jobs conservatively and keeps recovery owner-fenced", async () => {
    const safeId = "urlcontent_restart_safe_before_dispatch";
    const safe = await jobRepo.createOrGet(
      "url-content",
      safeId,
      "owner-user",
      {
        url: "https://example.com/safe-retry",
        format: "image",
        retryRequest: { url: "https://example.com/safe-retry", platforms: ["instagram"], format: "image" },
        renderState: "not_started",
      },
    );
    expect(safe.created).toBe(true);

    const unknownId = "urlcontent_restart_after_dispatch";
    const unknown = await jobRepo.createOrGet(
      "url-content",
      unknownId,
      "owner-user",
      {
        url: "https://example.com/unknown",
        format: "video",
        retryRequest: { url: "https://example.com/unknown", platforms: ["instagram"], format: "video" },
        renderState: "not_started",
      },
    );
    expect(unknown.created).toBe(true);
    if (!unknown.created) throw new Error("Expected a new URL media job");
    expect(
      await jobRepo.markUrlContentRenderDispatched({
        ...unknown.lease,
        ownerId: "foreign-user",
      }),
    ).toBe(false);
    expect(await jobRepo.markUrlContentRenderDispatched(unknown.lease)).toBe(true);

    await pgCluster.pool.query(
      `UPDATE social_media_jobs SET lease_expires_at=clock_timestamp()-interval '1 second'
       WHERE id = ANY($1::varchar[]) AND owner_id='owner-user'`,
      [[safeId, unknownId]],
    );

    // A foreign poll must neither expose nor classify either owner's job.
    expect(await jobRepo.get("url-content", unknownId, "foreign-user")).toBeUndefined();
    expect(await jobRepo.get("url-content", safeId, "owner-user")).toMatchObject({
      status: "error",
      result: { recoveryState: "safe-to-retry" },
    });
    const unknownOwnerStatus = await jobRepo.get("url-content", unknownId, "owner-user");
    expect(unknownOwnerStatus).toMatchObject({
      status: "error",
      result: { recoveryState: "outcome-unknown" },
      error: expect.stringContaining("retry is paused"),
    });

    const response = await fetch(
      `${baseUrl}/api/social/url-content-jobs/${unknownId}/status`,
      { headers: { "x-test-user": "owner-user" } },
    );
    expect((await response.json()).job).toMatchObject({
      id: unknownId,
      status: "error",
      recoveryState: "outcome-unknown",
    });
  });
});
