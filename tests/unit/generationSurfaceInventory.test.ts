import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

type Surface = {
  id: string;
  productArea: string;
  clientFile: string;
  backend: string[];
  maxCorePath: string[];
  modalities: string[];
  ownerBound: boolean;
  verification: string[];
};

const root = process.cwd();
const inventory = JSON.parse(
  readFileSync(path.join(root, "tests/e2e/generation-surface-inventory.json"), "utf8"),
) as {
  surfaces: Surface[];
  nonCreativeOperations: Array<{ clientFile: string; productArea?: string }>;
};
const generationMatrix = JSON.parse(
  readFileSync(path.join(root, "tests/e2e/generation-path-matrix.json"), "utf8"),
) as {
  currentLiveRun: { status: string; reason: string };
  paths: Array<{
    id: string;
    scope?: string;
    surfaceIds?: string[];
    evidence?: string[];
    runner?: string | null;
    unverifiedReason?: string;
  }>;
};
const generationGate = readFileSync(
  path.join(root, "scripts/testing/generation-reliability-gate.mjs"),
  "utf8",
);

describe("MaxCore generation surface inventory", () => {
  it("lists unique, source-backed client entry points and non-creative generation operations", () => {
    const ids = inventory.surfaces.map(surface => surface.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(inventory.surfaces.length).toBeGreaterThanOrEqual(18);
    for (const surface of inventory.surfaces) {
      expect(surface.clientFile, surface.id).toBeTruthy();
      expect(readFileSync(path.join(root, surface.clientFile), "utf8").length, surface.id).toBeGreaterThan(0);
      expect(surface.backend.length, surface.id).toBeGreaterThan(0);
      expect(surface.maxCorePath.length, surface.id).toBeGreaterThan(0);
      expect(surface.ownerBound, surface.id).toBe(true);
      expect(surface.verification.length, surface.id).toBeGreaterThan(0);
      for (const verification of surface.verification) {
        expect(readFileSync(path.join(root, verification), "utf8").length, `${surface.id}: ${verification}`)
          .toBeGreaterThan(0);
      }
    }
    for (const operation of inventory.nonCreativeOperations) {
      expect(readFileSync(path.join(root, operation.clientFile), "utf8").length).toBeGreaterThan(0);
    }
    const productAreas = new Set([
      ...inventory.surfaces.map((surface) => surface.productArea),
      ...inventory.nonCreativeOperations.map((operation) => operation.productArea),
    ]);
    expect([...productAreas]).toEqual(
      expect.arrayContaining([
        "Social",
        "Advertising",
        "Studio",
        "Songwriting",
        "Outreach",
        "Distribution",
        "Dashboard",
      ]),
    );
  });

  it("covers the four modalities without treating procedural media as trained inference", () => {
    const modalities = new Set(inventory.surfaces.flatMap(surface => surface.modalities));
    expect([...modalities]).toEqual(expect.arrayContaining(["text", "image", "audio", "video"]));
    const procedural = inventory.surfaces.find(surface => surface.id === "procedural-media-tool");
    expect(procedural?.result).toMatch(/not evidence of trained media weights/i);
  });

  it("maps every creative surface to an evidence-backed acceptance path", () => {
    expect(generationMatrix.currentLiveRun.status).toBe("UNVERIFIED");
    expect(generationMatrix.currentLiveRun.reason).toContain("No isolated live MaxCore run");
    const inventorySurfaceIds = new Set(inventory.surfaces.map((surface) => surface.id));
    const coveredSurfaceIds = new Set(
      generationMatrix.paths.flatMap((path) => path.surfaceIds ?? []),
    );
    for (const surface of inventory.surfaces) {
      expect(coveredSurfaceIds.has(surface.id), surface.id).toBe(true);
    }

    for (const entry of generationMatrix.paths) {
      if (entry.scope !== "supporting_transport") {
        expect(entry.surfaceIds?.length, entry.id).toBeGreaterThan(0);
      }
      for (const surfaceId of entry.surfaceIds ?? []) {
        expect(inventorySurfaceIds.has(surfaceId), `${entry.id}: ${surfaceId}`).toBe(true);
      }
      expect(entry.evidence?.length, entry.id).toBeGreaterThan(0);
      for (const evidence of entry.evidence ?? []) {
        expect(readFileSync(path.join(root, evidence), "utf8").length, `${entry.id}: ${evidence}`)
          .toBeGreaterThan(0);
      }
      if (entry.runner) {
        expect(generationGate, `${entry.id} runner`).toContain(`id: "${entry.runner}"`);
      } else {
        expect(entry.unverifiedReason, entry.id).toBeTruthy();
      }
    }
  });

  it("keeps every shared generation endpoint on the canonical awareness map", () => {
    const awareness = readFileSync(path.join(root, "server/services/generationAwareness.ts"), "utf8");
    const metadata = JSON.parse(readFileSync(path.join(
      root,
      "external/maxcore/artifacts/ai-training-server/ai_model/generation/metadata_contract.json",
    ), "utf8"));
    const endpoints = new Set(inventory.surfaces.flatMap(surface => surface.maxCorePath));
    expect(awareness).toContain("metadata_contract.json");
    for (const endpoint of endpoints) {
      expect(metadata.route_awareness_modes, endpoint).toHaveProperty(endpoint);
    }
  });

  it("routes studio patterns, autopilot media, and owner-bound content through shared MaxCore clients", () => {
    const studioTransport = readFileSync(path.join(root, "server/services/studioMaxCoreTransport.ts"), "utf8");
    const generationService = readFileSync(path.join(root, "server/services/maxcoreGenerationService.ts"), "utf8");
    const contentService = readFileSync(path.join(root, "server/services/aiContentService.ts"), "utf8");
    const adapter = readFileSync(path.join(root, "server/services/maxcoreDomainAdapter.ts"), "utf8");
    const unified = readFileSync(path.join(root, "server/services/unifiedAIController.ts"), "utf8");
    const adRunner = readFileSync(path.join(root, "server/services/advertisingAutopilotRunner.ts"), "utf8");
    const socialRoutes = readFileSync(path.join(root, "server/routes/socialMedia.ts"), "utf8");
    const advertisingRoutes = readFileSync(path.join(root, "server/routes/advertising.ts"), "utf8");
    const autoPost = readFileSync(path.join(root, "server/services/autoPostGenerator.ts"), "utf8");
    expect(studioTransport).toContain(
      'export { maxCoreStudioJson } from "./maxcoreGenerationService.js";',
    );
    expect(generationService).toMatch(
      /export async function maxCoreStudioJson<T>\([\s\S]*?MaxCoreAIClient\.generate<T>\(pathName, body \?\? \{\}, userId, 60_000\)/,
    );
    expect(contentService).toContain('"/api/generate/image"');
    expect(contentService).toContain("generateMaxCoreAudio");
    expect(adapter).toContain('from "./maxcoreGenerationService.js"');
    expect(generationService).toContain("body.user_id");
    expect(unified).toContain("options.userId");
    expect(adRunner).toContain("userId,");
    expect(socialRoutes).toMatch(
      /MaxCoreAIClient\.infer<McImgResp>\("\/api\/generate\/image",\s*\{[\s\S]*?awareness,\s*\},\s*req\.user!\.id\)/,
    );
    expect(advertisingRoutes).toMatch(
      /MaxCoreAIClient\.infer<Record<string,\s*unknown>>\(\s*"\/api\/platform\/ads\/generate",\s*campaignRequest,\s*userId,/,
    );
    expect(advertisingRoutes).toMatch(
      /MaxCoreAIClient\.infer<McImageResp>\("\/api\/generate\/image",\s*\{[\s\S]*?awareness,\s*\}\),\s*\},\s*req\.user!\.id\)/,
    );
    expect(autoPost.match(
      /MaxCoreAIClient(?:\?)?\.generate<[\s\S]*?>\("\/api\/generate\/content",[\s\S]*?\},\s*userId[),]/g,
    )).toHaveLength(3);
  });
});
