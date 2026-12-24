import { describe, expect, it, vi } from "vitest";
import express from "express";
import { request } from "node:http";
import type { Server } from "node:http";
import { maxcoreOwnerContext, trustedMaxcoreOwner, bindMaxcoreOwner } from "../../lib/maxcoreOwnerContext.js";
import { modelAuthHeaders, modelOwnedBody } from "../../../external/maxcore/artifacts/api-server/src/config/model-auth.js";

const pocket = vi.hoisted(() => ({
  getPerformanceHistory: vi.fn(async (_ownerId: string, _limit: number) => []),
  recordGeneration: vi.fn(),
  updateGeneration: vi.fn(async () => true),
  updateGenerationByOutputRef: vi.fn(async () => true),
}));
vi.mock("../userPocketDimensionService.js", () => ({
  userPocketService: pocket,
}));
vi.mock("../../config/index.js", () => ({ config: {
  maxcoreUrl: "http://127.0.0.1:8090", maxcoreGenerationKey: "private-channel",
} }));
vi.mock("../../logger.js", () => ({ logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../maxcoreCognitiveService.js", () => ({
  searchCognitiveGraphContext: vi.fn(async () => ({ matches: [] })),
  searchUserProjects: vi.fn(async () => []),
}));
import { MaxCoreAIClient } from "../maxcoreClient.js";
import { maxCoreControlTransport } from "../maxcoreControlTransport.js";
import { searchCognitiveGraphContext, searchUserProjects } from "../maxcoreCognitiveService.js";

describe("public Node session -> private MaxCore ownership", () => {
  it("does not accept a background-owner argument while inside an unauthenticated public request", () => {
    maxcoreOwnerContext({ headers: { "x-maxcore-user-id": "victim" }, body: { userId: "victim" } } as any, {} as any, () => {
      expect(trustedMaxcoreOwner("victim")).toBeUndefined();
      expect(bindMaxcoreOwner({ owner_id: "victim", userId: "victim", text: "music" }, trustedMaxcoreOwner("victim")))
        .toEqual({ text: "music" });
    });
  });
  it("binds actual authenticated request owner, not public body/header or service argument", async () => {
    pocket.getPerformanceHistory.mockClear();
    const order: string[] = [];
    pocket.recordGeneration.mockImplementation(async (_ownerId, record) => {
      order.push("account");
      return record.generationId;
    });
    const context = vi.spyOn(maxCoreControlTransport, "request").mockImplementation(async () => {
      order.push("awareness");
      return {
        snapshot_id: "canonical-public",
        awareness: "Public live signals",
        expires_at: Date.now() / 1000 + 60,
      };
    });
    const sent: any[] = [];
    const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      order.push("maxcore");
      sent.push(init);
      return new Response(JSON.stringify({ job_id: "job-1" }), { headers: { "content-type": "application/json" } });
    });
    let server: Server | undefined;
    try {
      const app = express();
      app.use(express.json(), maxcoreOwnerContext);
      // Isolated auth fixture: public callers cannot choose this identity.
      app.post("/generate", (req, _res, next) => { req.user = { id: "session-owner" } as any; next(); }, async (req, res) => {
        const result = await MaxCoreAIClient.generate("/generate/audio", req.body, "spoofed-service-owner");
        res.json(result);
      });
      server = app.listen(0, "127.0.0.1");
      await new Promise<void>(resolve => server!.once("listening", resolve));
      const address = server.address() as { port: number };
      await new Promise<void>((resolve, reject) => {
        const req = request(`http://127.0.0.1:${address.port}/generate`, {
          method: "POST", headers: { "Content-Type": "application/json", "X-MaxCore-User-Id": "victim" },
        }, res => {
          res.resume();
          res.on("end", () => res.statusCode === 200 ? resolve() : reject(new Error(`HTTP ${res.statusCode}`)));
        });
        req.on("error", reject);
        req.end(JSON.stringify({ userId: "victim", owner_id: "victim", text: "music", trusted_owner: "victim" }));
      });
      const forwarded = sent.find(entry => entry.method === "POST");
      expect(forwarded.headers["X-MaxCore-User-Id"]).toBe("session-owner");
      expect(JSON.parse(forwarded.headers["X-MaxBooster-Generation-Metadata"])).toMatchObject({
        request_id: expect.any(String),
        domain: "music_career",
        intent: "music_creation",
        modality: "audio",
        endpoint: "/api/generate/audio",
      });
      expect(order).toEqual(["account", "awareness", "maxcore"]);
      const pythonHeaders = modelAuthHeaders({
        authorization: forwarded.headers.Authorization,
        "x-maxcore-user-id": forwarded.headers["X-MaxCore-User-Id"],
      }, "127.0.0.1", "private-channel")!;
      expect(pythonHeaders["X-MaxCore-User-Id"]).toBe("session-owner");
      expect(modelOwnedBody(JSON.parse(forwarded.body), pythonHeaders))
        .toEqual({ text: "music", userId: "session-owner", user_id: "session-owner", owner_id: "session-owner",
          awareness: { snapshot_id: "canonical-public", awareness: "Public live signals", expires_at: expect.any(Number) },
          maxbooster_cognitive_context: {
            status: "empty",
            retrievedAt: expect.any(String),
            retrievalMethod: "owner_scoped_postgres_full_text_and_product_projects",
            evidence: [],
            personalPerformance: {
              status: "empty",
              sampleCount: 0,
              hookWeights: {},
              source: "owner_pdim",
            },
          } });
      expect(searchCognitiveGraphContext).toHaveBeenCalledWith("session-owner", "music", 6);
      expect(searchUserProjects).toHaveBeenCalledWith("session-owner", "music", 3);
      expect(pocket.getPerformanceHistory).toHaveBeenCalledWith("session-owner", 200);
      expect(MaxCoreAIClient.releaseGenerationJob("session-owner", "job-1")).toBe(true);
    } finally {
      context.mockRestore();
      transport.mockRestore();
      if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    }
  });
});
