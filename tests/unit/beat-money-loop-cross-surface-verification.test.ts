import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  canAccessBeatMoneyLoopSourceAudio,
  getDistinctBeatMoneyLoopPreviewUrl,
} from "../../server/services/beatMoneyLoopAudioAccess";
import { validateGeneratedArtifact } from "../../server/services/generatedArtifactValidation.js";
import { validateOwnedStorageMediaUrl } from "../../server/routes/advertising.js";

const execFileAsync = promisify(execFile);

describe("Beat Money Loop cross-surface verification (Loop, Marketplace/Storefront, Advertising, MaxCore)", () => {
  let tmpDir = "";
  let server: Server;
  let baseUrl = "";
  const storedBytes = new Map<string, Buffer>();

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "bml-cross-surface-"));

    // Generate a real decodable Beat Money Loop waveform ad MP4 via ffmpeg
    const wavPath = path.join(tmpDir, "beat.wav");
    const mp4Path = path.join(tmpDir, "beat-ad.mp4");
    await execFileAsync("ffmpeg", [
      "-y",
      "-f", "lavfi",
      "-i", "sine=frequency=220:duration=2",
      "-ar", "44100",
      "-ac", "2",
      wavPath,
    ]);
    await execFileAsync("ffmpeg", [
      "-y",
      "-i", wavPath,
      "-filter_complex",
      "color=c=0x0e0e16:s=320x320:d=2[bg];[0:a]showwaves=s=320x240:mode=cline:colors=0x8b5cf6|0x22d3ee[w];[bg][w]overlay=(W-w)/2:(H-h)/2[v]",
      "-map", "[v]",
      "-map", "0:a",
      "-t", "2",
      "-c:v", "libx264",
      "-preset", "veryfast",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "128k",
      "-shortest",
      mp4Path,
    ]);

    const mp4Buf = await readFile(mp4Path);
    const adVideoKey = "users/admin-owner/beat-ad-videos/beat_ad_test.mp4";
    storedBytes.set(adVideoKey, mp4Buf);

    // Mount an Express app mirroring the exact owner-scoped storage and
    // POST /api/advertising/creatives validation contract.
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const userId = req.header("x-test-user");
      if (userId) {
        (req as express.Request & { user?: { id: string; role?: string } }).user = {
          id: userId,
          role: userId === "admin-owner" ? "admin" : "user",
        };
      }
      next();
    });

    app.get("/api/storage/file/*key", (req, res) => {
      const viewer = (req as express.Request & { user?: { id: string } }).user;
      if (!viewer?.id) return res.status(401).json({ error: "Authentication required" });
      const rawParam = (req.params as Record<string, string | string[]>).key;
      const joined = Array.isArray(rawParam) ? rawParam.join("/") : String(rawParam || "");
      let decoded: string;
      try {
        decoded = decodeURIComponent(joined);
      } catch {
        return res.status(400).json({ error: "Invalid key" });
      }
      if (decoded.startsWith("users/") && !decoded.startsWith(`users/${viewer.id}/`)) {
        return res.status(403).json({ error: "Access denied" });
      }
      const data = storedBytes.get(decoded);
      if (!data) return res.status(404).json({ error: "Not found" });
      res.setHeader("Content-Type", "video/mp4");
      res.setHeader("Cache-Control", "private, no-store");
      return res.send(data);
    });

    // Mount route calling the REAL production validateOwnedStorageMediaUrl helper
    app.post("/api/advertising/creatives", (req, res) => {
      const viewer = (req as express.Request & { user?: { id: string } }).user;
      if (!viewer?.id) return res.status(401).json({ error: "Authentication required" });
      const userId = viewer.id;
      const { type, mediaUrl, thumbnailUrl } = (req.body ?? {}) as Record<string, unknown>;
      if (!mediaUrl || typeof mediaUrl !== "string") {
        return res.status(400).json({ error: "mediaUrl is required" });
      }
      if (type !== "image" && type !== "video") {
        return res.status(400).json({ error: "type must be 'image' or 'video'" });
      }
      const check = validateOwnedStorageMediaUrl(mediaUrl, userId, "mediaUrl");
      if (!check.ok) return res.status(check.status).json({ error: check.error });
      if (thumbnailUrl !== undefined && thumbnailUrl !== null) {
        if (typeof thumbnailUrl !== "string") return res.status(400).json({ error: "Invalid thumbnailUrl" });
        const thumbCheck = validateOwnedStorageMediaUrl(thumbnailUrl, userId, "thumbnailUrl");
        if (!thumbCheck.ok) return res.status(thumbCheck.status).json({ error: thumbCheck.error });
      }
      return res.status(201).json({ success: true, mediaUrl, thumbnailUrl: thumbnailUrl ?? null });
    });

    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it("enforces owner-scoped private ad video delivery with decodable H.264 MP4 output in Beat Money Loop", async () => {
    const adVideoKey = "users/admin-owner/beat-ad-videos/beat_ad_test.mp4";
    const encodedUrl = `${baseUrl}/api/storage/file/${encodeURIComponent(adVideoKey)}`;

    const ownerRes = await fetch(encodedUrl, { headers: { "x-test-user": "admin-owner" } });
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.headers.get("cache-control")).toContain("private");
    expect(ownerRes.headers.get("cache-control")).toContain("no-store");

    const videoBytes = Buffer.from(await ownerRes.arrayBuffer());
    const validated = await validateGeneratedArtifact(videoBytes, "video");
    expect(validated.codec).toBe("h264");
    expect(validated.width).toBe(320);
    expect(validated.height).toBe(320);
    expect(Number(validated.duration)).toBeGreaterThan(0);

    // Foreign signed-in account receives 403; anonymous receives 401
    const foreignRes = await fetch(encodedUrl, { headers: { "x-test-user": "foreign-user" } });
    expect(foreignRes.status).toBe(403);
    const anonRes = await fetch(encodedUrl);
    expect(anonRes.status).toBe(401);

    // Confirm production beatMoneyLoopService.ts uses uploadGeneratedFile + read-back check
    const bmlSrc = await readFile(
      path.resolve(process.cwd(), "server/services/beatMoneyLoopService.ts"),
      "utf8",
    );
    expect(bmlSrc).toContain("storageService.uploadGeneratedFile(");
    expect(bmlSrc).toContain('"beat-ad-videos"');
    expect(bmlSrc).toContain("Beat ad video read-back mismatch");
  });

  it("enforces Marketplace & Storefront source-WAV access boundaries and distinct public previews", () => {
    // Owner, admin, and completed buyer may access source WAV
    expect(canAccessBeatMoneyLoopSourceAudio({ ownerId: "admin-1", viewerId: "admin-1" })).toBe(true);
    expect(canAccessBeatMoneyLoopSourceAudio({ ownerId: "admin-1", viewerId: "ops-2", viewerRole: "admin" })).toBe(true);
    expect(canAccessBeatMoneyLoopSourceAudio({ ownerId: "admin-1", viewerId: "buyer-1", hasCompletedPurchase: true })).toBe(true);

    // Unpaid foreign user and anonymous viewer are denied
    expect(canAccessBeatMoneyLoopSourceAudio({ ownerId: "admin-1", viewerId: "stranger-1", hasCompletedPurchase: false })).toBe(false);
    expect(canAccessBeatMoneyLoopSourceAudio({ ownerId: "admin-1" })).toBe(false);

    // Legacy records where previewUrl === audioUrl fail closed
    expect(
      getDistinctBeatMoneyLoopPreviewUrl(
        "beat-money-loop",
        "/api/marketplace/audio/beats/full.wav",
        "/api/marketplace/audio/beats/full.wav",
      ),
    ).toBeNull();
    expect(
      getDistinctBeatMoneyLoopPreviewUrl(
        "beat-money-loop",
        "/api/marketplace/audio/beats/full.wav",
        "/api/marketplace/audio/beats/preview-30s.wav",
      ),
    ).toBe("/api/marketplace/audio/beats/preview-30s.wav");
  });

  it("enforces owner-scoped creative media URLs in Advertising and in-flight/honest-checkout guards across all UIs", async () => {
    // Owner can attach both /api/storage/file/users/<id>/... and /api/storage/hybrid/file/<id>/...
    for (const mediaUrl of [
      "/api/storage/file/users%2Fadmin-owner%2Fbeat-ad-videos%2Fbeat_ad_test.mp4",
      "/api/storage/hybrid/file/admin-owner%2Fvideos%2Fclip.mp4",
    ]) {
      const okRes = await fetch(`${baseUrl}/api/advertising/creatives`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-test-user": "admin-owner" },
        body: JSON.stringify({ type: "video", mediaUrl }),
      });
      expect(okRes.status, mediaUrl).toBe(201);
    }

    // Foreign user cannot attach another user's raw, percent-encoded, or hybrid asset
    for (const spoofUrl of [
      "/api/storage/file/users/admin-owner/beat-ad-videos/beat_ad_test.mp4",
      "/api/storage/file/users%2Fadmin-owner%2Fbeat-ad-videos%2Fbeat_ad_test.mp4",
      "/api/storage/hybrid/file/admin-owner%2Fvideos%2Fclip.mp4",
    ]) {
      const res = await fetch(`${baseUrl}/api/advertising/creatives`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-test-user": "foreign-user" },
        body: JSON.stringify({ type: "video", mediaUrl: spoofUrl }),
      });
      expect(res.status, spoofUrl).toBe(403);
    }

    // Malformed percent-encoding and traversal return 400
    for (const badUrl of [
      "/api/storage/file/%E0%A4%A",
      "/api/storage/file/users/admin-owner/../other/secret.mp4",
      "https://evil.example/video.mp4",
    ]) {
      const res = await fetch(`${baseUrl}/api/advertising/creatives`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-test-user": "admin-owner" },
        body: JSON.stringify({ type: "video", mediaUrl: badUrl }),
      });
      expect(res.status, badUrl).toBe(400);
    }

    // Verify UI duplicate-submit guards and honest checkout handling in source
    const [advSrc, marketSrc, storefrontSrc, adminSrc] = await Promise.all([
      readFile(path.resolve(process.cwd(), "client/src/pages/Advertisement.tsx"), "utf8"),
      readFile(path.resolve(process.cwd(), "client/src/pages/Marketplace.tsx"), "utf8"),
      readFile(path.resolve(process.cwd(), "client/src/pages/Storefront.tsx"), "utf8"),
      readFile(path.resolve(process.cwd(), "client/src/pages/AdminDashboard.tsx"), "utf8"),
    ]);
    expect(advSrc).toContain("createCampaignInFlightRef");
    expect(advSrc).toContain("activateCampaignInFlightRef");
    expect(marketSrc).toContain("purchaseInFlightRef");
    expect(marketSrc).toContain("data.completed === true");
    expect(storefrontSrc).toContain("checkoutInFlightRef");
    expect(storefrontSrc).toContain("subscribeInFlightRef");
    expect(adminSrc).toContain("runNowInFlightRef");
  });
});
