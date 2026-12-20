import { describe, it, expect } from "vitest";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { buildSocialUrlMaxCoreRequest } from "../../server/services/maxcoreGenerationService.js";

const SUITE_PLATFORMS = [
  { uiId: "facebook", requestId: "facebook", registryKey: "facebook" },
  { uiId: "instagram", requestId: "instagram", registryKey: "instagram" },
  { uiId: "twitter", requestId: "twitter", registryKey: "x" },
  { uiId: "youtube", requestId: "youtube", registryKey: "youtube" },
  { uiId: "tiktok", requestId: "tiktok", registryKey: "tiktok" },
  { uiId: "linkedin", requestId: "linkedin", registryKey: "linkedin" },
  { uiId: "threads", requestId: "threads", registryKey: "threads" },
  { uiId: "google_business", requestId: "google_business", registryKey: "google_business" },
] as const;

describe("MaxCore 8-platform social optimization end-to-end wiring", () => {
  it("defines distinct optimization profiles for all 8 Social Media Management Suite platforms in shared registry", async () => {
    const raw = await readFile(
      path.resolve(process.cwd(), "shared/social-platform-optimization.json"),
      "utf8",
    );
    const registry = JSON.parse(raw) as {
      revision: string;
      platforms: Record<
        string,
        {
          label: string;
          contentShape: string;
          length: { min: number; max: number; unit: string };
          format: string[];
          cta: string;
          hashtagKeywordPolicy: string;
          engagementSignals: string[];
          qualityDimensions: string[];
        }
      >;
    };

    expect(registry.revision).toBe("2026-11-08.1");
    expect(Object.keys(registry.platforms).sort()).toEqual(
      SUITE_PLATFORMS.map((p) => p.registryKey).sort(),
    );

    const shapes = new Set<string>();
    for (const p of SUITE_PLATFORMS) {
      const profile = registry.platforms[p.registryKey];
      expect(profile, p.registryKey).toBeDefined();
      expect(profile.contentShape.length).toBeGreaterThan(10);
      expect(profile.length.max).toBeGreaterThan(profile.length.min);
      expect(profile.format.length).toBeGreaterThan(0);
      expect(profile.cta.length).toBeGreaterThan(5);
      expect(profile.hashtagKeywordPolicy.length).toBeGreaterThan(5);
      expect(profile.engagementSignals.length).toBeGreaterThan(0);
      expect(profile.qualityDimensions.length).toBeGreaterThan(0);
      shapes.add(profile.contentShape);
    }
    expect(shapes.size).toBe(8);
  });

  it("forwards all 8 suite platforms natively to MaxCore without lossy threads->instagram or google_business->facebook remapping", () => {
    for (const p of SUITE_PLATFORMS) {
      const req = buildSocialUrlMaxCoreRequest({
        url: "https://artist.example/new-single",
        platform: p.requestId,
        userId: "user-8-plat",
        tone: "energetic",
        format: "text",
      });
      expect(req.platform, p.uiId).toBe(p.requestId);
    }

    // Legacy alias googlebusiness normalizes to canonical google_business (not facebook)
    const legacyGbp = buildSocialUrlMaxCoreRequest({
      url: "https://artist.example/show",
      platform: "googlebusiness",
      userId: "user-8-plat",
      tone: "professional",
      format: "text",
    });
    expect(legacyGbp.platform).toBe("google_business");
  });

  it("keeps all 8 platforms intact across SocialMedia.tsx, AIImageGenerator.tsx, socialMedia.ts, and unifiedAIController.ts", async () => {
    const [socialPageSrc, imageGenSrc, socialRouteSrc, unifiedSrc] = await Promise.all([
      readFile(path.resolve(process.cwd(), "client/src/pages/SocialMedia.tsx"), "utf8"),
      readFile(path.resolve(process.cwd(), "client/src/components/content/AIImageGenerator.tsx"), "utf8"),
      readFile(path.resolve(process.cwd(), "server/routes/socialMedia.ts"), "utf8"),
      readFile(path.resolve(process.cwd(), "server/services/unifiedAIController.ts"), "utf8"),
    ]);

    expect(imageGenSrc).toContain('"google_business"');
    expect(socialPageSrc).not.toContain('if (id === "google_business") return "facebook"');
    expect(socialRouteSrc).not.toContain('if (platform === "threads") return "instagram"');
    expect(unifiedSrc).not.toContain('threads: "instagram"');
    expect(unifiedSrc).not.toContain('googlebusiness: "facebook"');
  });
});
