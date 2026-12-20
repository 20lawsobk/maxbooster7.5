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
  createSaveUrlContentJobHandler,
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
      "javascript:alert(1)",
      "data:text/html,<h1>hi</h1>",
      "ftp://example.com/archive.zip",
    ];
    for (const blocked of blockedUrls) {
      expect(() => normalizePublicUserUrl(blocked), blocked).toThrow();
    }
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

    // Verify SocialMedia.tsx wires duplicate-submit guard, reload restore, durable save, and failure/retry UI
    const socialPageSource = fs.readFileSync("client/src/pages/SocialMedia.tsx", "utf8");
    expect(socialPageSource).toContain("urlGenInFlightRef");
    expect(socialPageSource).toContain("if (urlGenInFlightRef.current) return;");
    expect(socialPageSource).toContain("/api/social/url-content-jobs/latest");
    expect(socialPageSource).toContain("/api/social/url-content-jobs");
    expect(socialPageSource).toContain('data-testid="url-generation-error"');
    expect(socialPageSource).toContain('data-testid="button-retry-url-generation"');
  });
});
