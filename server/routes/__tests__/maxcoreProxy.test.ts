import { beforeEach, describe, expect, it, vi } from "vitest";

const connector = vi.hoisted(() => ({
  origin: "http://maxcore.internal",
}));
const learning = vi.hoisted(() => ({
  beginGeneration: vi.fn(),
  failGeneration: vi.fn(),
  captureResponse: vi.fn(async (_owner: string, _endpoint: string, _request: unknown, response: any) => ({
    ...response,
    maxbooster_generation_id: "stored-generation-id",
  })),
  capturePoll: vi.fn(),
  pendingJobId: vi.fn((response: any) =>
    response?.job_id && !["done", "completed", "failed", "error"].includes(response.status)
      ? response.job_id
      : undefined,
  ),
}));
const admission = vi.hoisted(() => ({
  acquire: vi.fn(async () => () => undefined),
  retain: vi.fn(() => true),
}));

vi.mock("../../services/generationAwareness.js", () => {
  const usesGenerationAwareness = (endpoint: string) =>
    endpoint.startsWith("/api/generate/") ||
    [
      "/api/generate-video",
      "/api/video/extend",
      "/api/platform/daw/generate",
    ].includes(endpoint.split("?")[0]);
  return {
    prepareGenerationAwareness: async (endpoint: string, body: Record<string, unknown>) =>
      usesGenerationAwareness(endpoint)
        ? {
            ...body,
            awareness: { snapshot_id: "fresh-test-snapshot", awareness: "test context" },
          }
        : body,
    usesGenerationAwareness,
  };
});
vi.mock("../../services/cognitiveGenerationContext.js", () => ({
  prepareCognitiveGenerationRequest: async (body: Record<string, unknown>) => ({
    ...body,
    maxbooster_cognitive_context: { personalPerformance: { status: "empty" } },
  }),
}));
vi.mock("../../services/generationLearningCapture.js", () => ({
  beginGenerationRequest: learning.beginGeneration,
  failGenerationRequest: learning.failGeneration,
  captureGenerationResponse: learning.captureResponse,
  captureGenerationPoll: learning.capturePoll,
  pendingGenerationJobId: learning.pendingJobId,
}));
vi.mock("../../services/maxcoreClient.js", () => ({
  MaxCoreAIClient: {
    acquireGenerationAdmission: admission.acquire,
    retainGenerationJob: admission.retain,
  },
}));
vi.mock("../../services/maxcoreGenerationLimits.js", () => ({
  applyMaxcoreGenerationLimits: async (_endpoint: string, body: unknown) => body,
}));

vi.mock("../../services/maxcoreConnector.js", () => ({
  absolutizeMaxcoreMediaUrls: (value: unknown) => value,
  getMaxcoreAdminHeaders: () => ({ "X-Admin-Key": "admin" }),
  getMaxcoreGenerationHeaders: () => ({ Authorization: "Bearer service" }),
  getMaxcoreOrigin: () => connector.origin,
  isAllowedMaxcoreMediaPath: () => true,
}));

vi.mock("../../middleware/auth.js", () => ({
  requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireAuthOnly: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock("../../logger.js", () => ({
  logger: { warn: vi.fn(), debug: vi.fn() },
}));

import router from "../maxcoreProxy.js";

type Layer = {
  route?: {
    path: string;
    methods: Record<string, boolean>;
    stack: Array<{ handle: (req: unknown, res: unknown) => unknown }>;
  };
};

function routeHandler(method: string, path: string) {
  const layer = (router as unknown as { stack: Layer[] }).stack.find(
    (candidate) =>
      candidate.route?.path === path &&
      candidate.route.methods[method.toLowerCase()],
  );
  expect(layer, `${method} ${path} should be registered`).toBeDefined();
  return layer!.route!.stack.at(-1)!.handle;
}

function responseDouble() {
  const response = {
    statusCode: 200,
    payload: undefined as unknown,
    headers: {} as Record<string, string>,
    status(code: number) {
      response.statusCode = code;
      return response;
    },
    setHeader(name: string, value: string) {
      response.headers[name] = value;
      return response;
    },
    json(value: unknown) {
      response.payload = value;
      return response;
    },
    send(value: unknown) {
      response.payload = value;
      return response;
    },
    end: vi.fn(),
  };
  return response;
}

describe("MaxCore public proxy contract", () => {
  it("does not let public caller identities authorize private artifact commits", async () => {
    const previous = process.env.PDIM_LOCAL_CHANNEL_TOKEN;
    process.env.PDIM_LOCAL_CHANNEL_TOKEN = "private-test-peer-token";
    try {
      for (const token of ["", "Bearer service", "Bearer admin"]) {
        const res = responseDouble();
        await routeHandler("post", "/api/internal/generated-artifacts/commit")({
          get: () => token, user: { id: "public-owner" },
          body: { owner_id: "victim" },
        }, res);
        expect(res.statusCode).toBe(401);
      }
    } finally {
      if (previous === undefined) delete process.env.PDIM_LOCAL_CHANNEL_TOKEN;
      else process.env.PDIM_LOCAL_CHANNEL_TOKEN = previous;
    }
  });
  beforeEach(() => {
    connector.origin = "http://maxcore.internal";
    vi.restoreAllMocks();
    learning.beginGeneration.mockReset();
    learning.beginGeneration.mockImplementation(async (_owner: string, endpoint: string) => {
      const path = endpoint.split("?", 1)[0];
      if (!path.startsWith("/api/generate/") &&
          !["/api/content/generate", "/api/platform/social/generate",
            "/api/platform/social/autopilot", "/api/platform/ads/generate",
            "/api/platform/ads/autopilot", "/api/platform/ads/audience",
            "/api/platform/ads/optimize", "/api/platform/ads/plan",
            "/api/platform/distribution/plan", "/api/platform/daw/generate",
            "/api/generate-video", "/api/video/generate-ai", "/api/video/extend",
            "/api/platform/video/generate", "/api/campaigns"].includes(path)) {
        return undefined;
      }
      return {
        generationId: "00000000-0000-4000-8000-000000000001",
        metadata: {
          schema_version: 1,
          request_id: "00000000-0000-4000-8000-000000000001",
          domain: "social_media",
          intent: "custom_request",
          modality: path.includes("image")
            ? "image"
            : path.includes("audio") || path.includes("/daw/")
              ? "audio"
              : path.includes("video") ? "video" : "text",
          endpoint: path,
        },
      };
    });
    admission.acquire.mockReset();
    admission.acquire.mockImplementation(async () => () => undefined);
    admission.retain.mockReset();
    admission.retain.mockReturnValue(true);
    learning.failGeneration.mockReset();
    learning.failGeneration.mockResolvedValue(undefined);
    learning.captureResponse.mockClear();
    learning.capturePoll.mockClear();
  });

  it.each([
    ["post", "/api/generate/campaign"],
    ["post", "/api/video/extend"],
    ["post", "/api/platform/ads/optimize"],
    ["post", "/api/audio/mastering-recommendation"],
    ["post", "/api/audio/mixing-recommendation"],
    ["get", "/api/awareness/unified/admin/source-status"],
    ["get", "/api/awareness/unified/ready"],
    ["get", "/api/generation/capabilities"],
    ["get", "/api/admin/maxcore/health"],
    ["get", "/api/admin/maxcore/readiness"],
    ["get", "/api/admin/maxcore/warm/status"],
    ["post", "/api/awareness/unified/profile-discover"],
    ["get", "/api/models/social/state"],
    ["post", "/api/train/feedback"],
    ["post", "/api/generate/scripts/parallel"],
    ["get", "/api/generate/scripts/parallel/status"],
    ["get", "/api/training/status"],
    ["get", "/api/training/fast/status"],
    ["post", "/api/training/fast/start"],
    ["post", "/api/training/fast/stop"],
    ["get", "/api/audio/:jobId/stems"],
    ["post", "/api/audio/upload"],
    // The creative model's studio
    ["post", "/api/audio/apart"],
    ["post", "/api/audio/band"],
    ["post", "/api/audio/chords"],
    ["post", "/api/audio/continue"],
    ["post", "/api/audio/cover"],
    ["get", "/api/audio/options"],
    ["get", "/api/audio/profile"],
    ["post", "/api/audio/profile"],
    ["delete", "/api/audio/profile"],
    ["get", "/api/voice/script"],
    ["get", "/api/voice/like/script"],
    ["post", "/api/voice/build"],
    ["post", "/api/voice/like"],
    ["get", "/api/voice/mine"],
    ["delete", "/api/voice/mine/:name"],
    ["get", "/api/voice/personas"],
    ["post", "/api/voice/personas"],
    ["delete", "/api/voice/personas/:name"],
    ["post", "/api/video/upload"],
    ["post", "/api/video/change"],
    ["post", "/api/video/mark"],
    ["post", "/api/video/scopes"],
    ["post", "/api/video/project"],
    ["get", "/api/video/options"],
    ["get", "/api/video/templates"],
    ["post", "/api/video/projects"],
    ["get", "/api/video/projects/:projectId"],
    ["get", "/api/video/projects/:projectId/compare"],
    ["get", "/api/video/projects/:projectId/feed"],
    ["get", "/api/video/projects/:projectId/timeline"],
    ["post", "/api/video/projects/:projectId/branches"],
    ["post", "/api/video/projects/:projectId/comments"],
    ["post", "/api/video/projects/:projectId/here"],
    ["post", "/api/video/projects/:projectId/page"],
    ["post", "/api/video/projects/:projectId/share"],
    ["post", "/api/video/projects/:projectId/versions"],
    ["get", "/api/video/page/:token"],
    ["get", "/api/video/page/:token/data"],
    ["get", "/api/video/page/:token/feed"],
    ["get", "/api/video/page/:token/film/:version"],
    ["get", "/api/video/review/:token/film"],
    ["post", "/api/video/page/:token/comments"],
    ["post", "/api/video/page/:token/here"],
    ["post", "/api/video/page/:token/left"],
    ["get", "/api/video/review/:token"],
    ["post", "/api/video/review/:token/comments"],
    ["post", "/api/video/review/:token/here"],
    ["get", "/api/awareness/stock"],
    ["get", "/api/awareness/stock/wanted"],
    ["post", "/api/awareness/stock/admin/lead"],
    ["get", "/api/studio/models"],
    ["post", "/api/studio/models/admin/register"],
    ["delete", "/api/studio/models/admin/:name"],
  ])("registers %s %s", (method, path) => {
    routeHandler(method, path);
  });

  it("opens a review link without the visitor's session, running only the page's own scripts", async () => {
    const script = "const film=document.getElementById('film');";
    const transport = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(`<!doctype html><html><body><video id="film"></video><script>${script}</script></body></html>`, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    );
    const res = responseDouble() as ReturnType<typeof responseDouble> & { type: (kind: string) => unknown };
    res.type = (kind: string) => { res.headers["Content-Type"] = kind; return res; };
    await routeHandler("get", "/api/video/review/:token")({
      method: "GET", params: { token: "rv_abcdef123456" },
      path: "/api/video/review/rv_abcdef123456", originalUrl: "/api/video/review/rv_abcdef123456",
      user: { id: "someone-signed-in" }, headers: { cookie: "sid=secret", authorization: "Bearer user-token" },
    }, res);
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://maxcore.internal/api/video/review/rv_abcdef123456");
    const sent = init.headers as Record<string, string>;
    expect(Object.keys(sent).map((key) => key.toLowerCase()))
      .not.toEqual(expect.arrayContaining(["authorization"]));
    expect(sent).not.toHaveProperty("X-MaxCore-User-Id");
    expect(sent).not.toHaveProperty("cookie");
    expect(res.statusCode).toBe(200);
    const { createHash } = await import("node:crypto");
    const hash = createHash("sha256").update(script, "utf8").digest("base64");
    expect(res.headers["Content-Security-Policy"]).toContain(`script-src 'sha256-${hash}'`);
    expect(res.headers["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
    expect(res.headers["Cache-Control"]).toBe("no-store");
  });

  it("streams a link's film with the asked range and without the visitor's session", async () => {
    const transport = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206,
        headers: { "content-type": "video/mp4", "content-length": "4", "content-range": "bytes 0-3/100", "accept-ranges": "bytes" },
      }),
    );
    const { PassThrough } = await import("node:stream");
    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    sink.on("data", (chunk) => chunks.push(chunk));
    const headers: Record<string, string> = {};
    const res = Object.assign(sink, {
      statusCode: 200, headersSent: false,
      status(code: number) { res.statusCode = code; return res; },
      setHeader(name: string, value: string) { headers[name.toLowerCase()] = value; return res; },
      json(value: unknown) { chunks.push(Buffer.from(JSON.stringify(value))); return res; },
    });
    await routeHandler("get", "/api/video/review/:token/film")({
      method: "GET", params: { token: "rv_abcdef123456" }, path: "/api/video/review/rv_abcdef123456/film",
      originalUrl: "/api/video/review/rv_abcdef123456/film", user: { id: "someone-signed-in" },
      headers: { range: "bytes=0-3", cookie: "sid=secret", authorization: "Bearer user-token" },
      once: () => undefined, on: () => undefined, off: () => undefined,
    }, res);
    const [url, init] = transport.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://maxcore.internal/api/video/review/rv_abcdef123456/film");
    expect(init.headers).toEqual({ Accept: "video/*", Range: "bytes=0-3" });
    expect(res.statusCode).toBe(206);
    expect(headers).toMatchObject({ "content-type": "video/mp4", "content-range": "bytes 0-3/100", "cache-control": "private, no-store" });
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  it("refuses a film whose link or version is not one MaxCore makes, without asking MaxCore", async () => {
    const transport = vi.spyOn(globalThis, "fetch");
    for (const params of [{ token: "../../x", version: "v1" }, { token: "pg_abcdef123456", version: "../v1" }]) {
      const res = responseDouble();
      await routeHandler("get", "/api/video/page/:token/film/:version")({
        method: "GET", params, path: "/api/video/page/x/film/y", originalUrl: "/api/video/page/x/film/y", headers: {},
      }, res);
      expect(res.statusCode).toBe(404);
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it("refuses a link whose token is not one MaxCore makes, without asking MaxCore", async () => {
    const transport = vi.spyOn(globalThis, "fetch");
    const res = responseDouble();
    await routeHandler("post", "/api/video/page/:token/comments")({
      method: "POST", params: { token: "../../admin" }, path: "/api/video/page/x/comments",
      originalUrl: "/api/video/page/x/comments", body: { text: "hi" }, headers: {},
    }, res);
    expect(res.statusCode).toBe(404);
    expect(transport).not.toHaveBeenCalled();
  });

  it("sends the administrator credential, not the service one, to remove a studio model", async () => {
    const transport = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ removed: "demo" }), { status: 200, headers: { "content-type": "application/json" } }),
    );
    const res = responseDouble();
    await routeHandler("delete", "/api/studio/models/admin/:name")({
      method: "DELETE", params: { name: "demo" }, path: "/api/studio/models/admin/demo",
      originalUrl: "/api/studio/models/admin/demo", user: { id: "admin-1", role: "admin" }, headers: {},
    }, res);
    const headers = (transport.mock.calls[0] as [string, RequestInit])[1].headers as Record<string, string>;
    expect(headers["X-Admin-Key"]).toBe("admin");
    expect(headers).not.toHaveProperty("Authorization");
  });

  it("does not register MaxCore's retired paid-ad optimizer", () => {
    const matches = (router as unknown as { stack: Layer[] }).stack.filter(
      (candidate) => candidate.route?.path === "/api/optimize/ad",
    );
    expect(matches).toHaveLength(0);
  });

  it("registers the generation capability proxy exactly once", () => {
    const matches = (router as unknown as { stack: Layer[] }).stack.filter(
      (candidate) =>
        candidate.route?.path === "/api/generation/capabilities" &&
        candidate.route.methods.get,
    );
    expect(matches).toHaveLength(1);
  });

  it("forwards authenticated identity and preserves the MaxCore response", async () => {
    const transport = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ score: 91, reasoning: ["model"] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const req = {
      method: "POST",
      originalUrl: "/api/predict/engagement",
      path: "/api/predict/engagement",
      params: {},
      body: {
        owner_id: "victim",
        ownerId: "victim",
        user_id: "victim",
        userId: "victim",
        trusted_owner: "victim",
        auth_context: { owner_id: "victim" },
        platform: "meta",
        campaign: { ctr: 0.02 },
        intent: "improve-retention",
        direction: { preserve: "headline" },
        context: { campaignId: "campaign-4" },
        awareness: { fatigue: "high" },
      },
      user: { id: "user-7", role: "artist" },
      headers: { "x-maxcore-user-id": "victim", authorization: "Bearer attacker" },
    };
    const res = responseDouble();

    await routeHandler("post", "/api/predict/engagement")(req, res);

    expect(transport).toHaveBeenCalledWith(
      "http://maxcore.internal/api/predict/engagement",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "X-MaxCore-User-Id": "user-7",
        }),
        body: JSON.stringify({
          platform: "meta",
          campaign: { ctr: 0.02 },
          intent: "improve-retention",
          direction: { preserve: "headline" },
          context: { campaignId: "campaign-4" },
          awareness: { fatigue: "high" },
          user_id: "user-7",
          userId: "user-7",
        }),
      }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.payload).toEqual({ score: 91, reasoning: ["model"] });
  });

  it("captures a successful generation response in the authenticated owner's pocket", async () => {
    const transport = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ text: "Generated caption" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const path = "/api/generate/text";
    const res = responseDouble();

    await routeHandler("post", path)({
      method: "POST",
      originalUrl: path,
      path,
      params: {},
      body: { prompt: "A launch post", platform: "instagram" },
      user: { id: "owner-1", role: "artist" },
      headers: {},
    }, res);

    expect(learning.captureResponse).toHaveBeenCalledWith(
      "owner-1",
      path,
      expect.objectContaining({
        prompt: "A launch post",
        platform: "instagram",
        user_id: "owner-1",
        userId: "owner-1",
      }),
      { text: "Generated caption" },
      expect.objectContaining({
        generationId: "00000000-0000-4000-8000-000000000001",
      }),
    );
    expect(res.payload).toEqual({
      text: "Generated caption",
      maxbooster_generation_id: "stored-generation-id",
    });
    expect(transport).toHaveBeenCalledOnce();
    expect(admission.acquire).toHaveBeenCalledWith("owner-1");
    const sentHeaders = vi.mocked(transport).mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(JSON.parse(sentHeaders["X-MaxBooster-Generation-Metadata"])).toMatchObject({
      request_id: "00000000-0000-4000-8000-000000000001",
      endpoint: path,
      modality: "text",
    });
  });

  it("keeps fair-admission capacity for a running async MaxCore job", async () => {
    const release = vi.fn();
    admission.acquire.mockResolvedValueOnce(release);
    const transport = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ job_id: "audio-job-1", status: "processing" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const path = "/api/generate/audio";
    const res = responseDouble();

    await routeHandler("post", path)({
      method: "POST",
      originalUrl: path,
      path,
      params: {},
      body: { prompt: "An instrumental loop" },
      user: { id: "owner-1", role: "artist" },
      headers: {},
    }, res);

    expect(admission.retain).toHaveBeenCalledWith(
      "owner-1",
      "audio-job-1",
      release,
    );
    expect(release).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledOnce();
  });

  it("stores the account request before acquiring capacity or contacting MaxCore", async () => {
    const order: string[] = [];
    learning.beginGeneration.mockImplementation(async (_owner: string, endpoint: string) => {
      order.push("account");
      return {
        generationId: "00000000-0000-4000-8000-000000000001",
        metadata: {
          schema_version: 1,
          request_id: "00000000-0000-4000-8000-000000000001",
          domain: "music_industry",
          intent: "distribution",
          modality: "text",
          endpoint,
        },
      };
    });
    admission.acquire.mockImplementation(async () => {
      order.push("admission");
      return () => order.push("release");
    });
    const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      order.push("maxcore");
      return new Response(JSON.stringify({ plan: "distribution" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const path = "/api/platform/distribution/plan";
    const res = responseDouble();
    await routeHandler("post", path)({
      method: "POST",
      originalUrl: path,
      path,
      params: {},
      body: { release: "EP", territories: ["US"] },
      user: { id: "owner-1", role: "artist" },
      headers: {},
    }, res);

    expect(order).toEqual(["account", "admission", "maxcore", "release"]);
    expect(transport).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(200);
  });

  it("fails closed before MaxCore when account-owned request persistence fails", async () => {
    learning.beginGeneration.mockRejectedValueOnce(new Error("account storage unavailable"));
    const transport = vi.spyOn(globalThis, "fetch");
    const path = "/api/generate/text";
    const res = responseDouble();

    await routeHandler("post", path)({
      method: "POST",
      originalUrl: path,
      path,
      params: {},
      body: { topic: "release copy" },
      user: { id: "owner-1", role: "artist" },
      headers: {},
    }, res);

    expect(res.statusCode).toBe(503);
    expect(transport).not.toHaveBeenCalled();
    expect(admission.acquire).not.toHaveBeenCalled();
  });

  it("keeps a failed request in the account when MaxCore is not configured", async () => {
    connector.origin = "";
    const release = vi.fn();
    admission.acquire.mockResolvedValueOnce(release);
    const transport = vi.spyOn(globalThis, "fetch");
    const path = "/api/generate/text";
    const res = responseDouble();

    await routeHandler("post", path)({
      method: "POST",
      originalUrl: path,
      path,
      params: {},
      body: { topic: "release copy" },
      user: { id: "owner-1", role: "artist" },
      headers: {},
    }, res);

    expect(res.statusCode).toBe(503);
    expect(learning.beginGeneration).toHaveBeenCalledOnce();
    expect(learning.failGeneration).toHaveBeenCalledWith(
      "owner-1",
      "00000000-0000-4000-8000-000000000001",
      "maxcore_generation_unavailable",
    );
    expect(transport).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it.each([
    { cohort: "standard", id: "standard-owner", role: "artist" },
    { cohort: "admin", id: "admin-owner", role: "admin" },
  ])("keeps shared text generation available to $cohort accounts without changing owner", async ({ id, role }) => {
    const transport = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ text: "A real MaxCore response." }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const path = "/api/generate/text";
    const res = responseDouble();

    await routeHandler("post", path)({
      method: "POST",
      originalUrl: path,
      path,
      params: {},
      body: { prompt: "Create original release copy", user_id: "forged-owner" },
      user: { id, role },
      headers: { "x-maxcore-user-id": "forged-owner" },
    }, res);

    expect(transport).toHaveBeenCalledWith(
      "http://maxcore.internal/api/generate/text",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer service",
          "X-MaxCore-User-Id": id,
        }),
        body: expect.stringContaining(`"user_id":"${id}"`),
      }),
    );
    const sentHeaders = vi.mocked(transport).mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(sentHeaders["X-Admin-Key"]).toBeUndefined();
    expect(learning.captureResponse).toHaveBeenCalledWith(
      id,
      path,
      expect.objectContaining({ prompt: "Create original release copy" }),
      { text: "A real MaxCore response." },
      expect.objectContaining({ generationId: "00000000-0000-4000-8000-000000000001" }),
    );
    expect(res.payload).toEqual({
      text: "A real MaxCore response.",
      maxbooster_generation_id: "stored-generation-id",
    });
  });

  it("captures terminal authenticated video-job polling responses", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ status: "done", url: "/uploads/video.mp4" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const path = "/api/video-job/job-1";
    const res = responseDouble();

    await routeHandler("get", "/api/video-job/:jobId")({
      method: "GET",
      originalUrl: path,
      path,
      params: { jobId: "job-1" },
      user: { id: "owner-1", role: "artist" },
      headers: {},
    }, res);

    expect(learning.capturePoll).toHaveBeenCalledWith(
      "owner-1",
      path,
      { status: "done", url: "/uploads/video.mp4" },
    );
    expect(res.payload).toEqual({ status: "done", url: "/uploads/video.mp4" });
  });

  it.each([
    ["/api/video-job/:jobId", "/api/video-job/job-1"],
    ["/api/audio-job/:jobId", "/api/audio-job/job-1"],
  ])("captures an authenticated job cancellation at %s", async (route, path) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true, action: "cancelled", job_id: "job-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const res = responseDouble();

    await routeHandler("delete", route)({
      method: "DELETE",
      originalUrl: path,
      path,
      params: { jobId: "job-1" },
      user: { id: "owner-1", role: "artist" },
      headers: {},
    }, res);

    expect(learning.capturePoll).toHaveBeenCalledWith(
      "owner-1",
      path,
      expect.objectContaining({ job_id: "job-1", status: "cancelled" }),
    );
    expect(res.payload).toMatchObject({ action: "cancelled" });
  });

  it("forwards local profile discovery through the authenticated app proxy", async () => {
    const payload = {
      mode: "native_local_profile_observatory",
      indexed_observation_count: 12,
    };
    const transport = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const path = "/api/awareness/unified/profile-discover";
    const res = responseDouble();

    await routeHandler("post", path)({
      method: "POST",
      originalUrl: path,
      path,
      params: {},
      body: { query: "classical violinist", platforms: ["youtube"] },
      user: { id: "admin-7", role: "admin" },
      headers: {},
    }, res);

    expect(transport).toHaveBeenCalledWith(
      "http://maxcore.internal/api/awareness/unified/profile-discover",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer service" }),
      }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.payload).toEqual(payload);
  });

  it("forwards generation capabilities through the authenticated app proxy", async () => {
    const payload = {
      serving: {
        generation_ready: true,
        generation_mode: "live_awareness",
        model_loaded: false,
        awareness_ready: true,
      },
      awareness_conditioning: {
        ready: true,
        modalities: ["text", "image", "audio", "video"],
      },
    };
    const transport = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const path = "/api/generation/capabilities";
    const res = responseDouble();

    await routeHandler("get", path)({
      method: "GET",
      originalUrl: path,
      path,
      params: {},
      user: { id: "artist-7", role: "artist" },
      headers: {},
    }, res);

    expect(transport).toHaveBeenCalledWith(
      "http://maxcore.internal/api/generation/capabilities",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({ Authorization: "Bearer service" }),
      }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.payload).toEqual(payload);
  });

  it.each([
    ["/api/admin/maxcore/health", "/healthz", 200],
    ["/api/admin/maxcore/readiness", "/api/system/readiness", 503],
    ["/api/admin/maxcore/warm/status", "/api/warm/status", 200],
  ])("admin proxy maps %s to the actual MaxCore route and preserves status", async (
    proxyPath,
    serverPath,
    upstreamStatus,
  ) => {
    const payload = { status: "healthy", ready: upstreamStatus === 200 };
    const transport = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(payload), {
        status: upstreamStatus,
        headers: { "content-type": "application/json" },
      }),
    );
    const res = responseDouble();

    await routeHandler("get", proxyPath)({
      method: "GET",
      originalUrl: `${proxyPath}?probe=admin`,
      path: proxyPath,
      params: {},
      user: { id: "admin-7", role: "admin" },
      headers: {},
    }, res);

    expect(transport).toHaveBeenCalledWith(
      `http://maxcore.internal${serverPath}?probe=admin`,
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({ "X-Admin-Key": "admin" }),
      }),
    );
    expect(res.statusCode).toBe(upstreamStatus);
    expect(res.payload).toEqual(payload);
  });

  it("uses the admin MaxCore credential for the protected source-status route", async () => {
    const payload = {
      ready: false,
      source_scan_state: "complete",
      platforms: {},
    };
    const transport = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const path = "/api/awareness/unified/admin/source-status";
    const res = responseDouble();

    await routeHandler("get", path)({
      method: "GET",
      originalUrl: path,
      path,
      params: {},
      body: undefined,
      user: { id: "admin-7", role: "admin" },
      headers: {},
    }, res);

    expect(transport).toHaveBeenCalledWith(
      `http://maxcore.internal${path}`,
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({ "X-Admin-Key": "admin" }),
      }),
    );
    const forwardedHeaders = vi.mocked(transport).mock.calls[0]?.[1]?.headers as
      | Record<string, string>
      | undefined;
    expect(forwardedHeaders?.Authorization).toBeUndefined();
    expect(res.statusCode).toBe(200);
    expect(res.payload).toEqual(payload);
  });

  it("returns an explicit error when MaxCore is unavailable", async () => {
    connector.origin = "";
    const res = responseDouble();
    await routeHandler("post", "/api/predict/engagement")(
      {
        method: "POST",
        originalUrl: "/api/predict/engagement",
        path: "/api/predict/engagement",
        params: {},
        body: {},
        user: { id: "user-7", role: "artist" },
      },
      res,
    );
    expect(res.statusCode).toBe(503);
    expect(res.payload).toEqual(
      expect.objectContaining({ error: "MaxCore not configured" }),
    );
  });
});