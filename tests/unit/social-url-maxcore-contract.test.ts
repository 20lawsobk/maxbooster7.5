import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import vm from "node:vm";
import ts from "typescript";
import {
  createVideoJobPollHandler,
  rejectInvalidMusicVideoSceneRequest,
} from "../../server/routes/socialMediaJobHandlers.js";
import { cleanupMediaUploadFiles } from "../../server/services/mediaUploadCleanup.js";

const mocks = vi.hoisted(() => ({
  generate: vi.fn(),
}));

vi.mock("../../server/services/maxcoreClient.js", () => ({
  MaxCoreAIClient: { generate: mocks.generate },
}));

import {
  classifySocialUrlGenerationFailure,
  SOCIAL_URL_MAXCORE_ENDPOINT,
  buildSocialUrlMaxCoreRequest,
  generateSocialUrlWithMaxCore,
  isSocialUrlSourceRejection,
  normalizeSocialUrlMaxCoreResponse,
} from "../../server/services/socialUrlMaxCoreTransport.js";
import { MaxCoreControlError } from "../../server/services/maxcoreControlTransport.js";
import { AIUnavailableError } from "../../server/lib/aiSource.js";

describe("social URL to MaxCore transport contract", () => {
  beforeEach(() => vi.resetAllMocks());

  it("keeps the exact URL as topic and forwards every mounted UI control", () => {
    expect(
      buildSocialUrlMaxCoreRequest({
        url: "  https://artist.example/releases/night-drive?ref=social  ",
        platform: "threads",
        userId: "user-42",
        tone: "inspirational",
        format: "video",
        targetAudience: "electronic music fans",
        hashtagStrategy: "niche",
        captionLength: "short",
        callToActionStrength: "high",
        genre: "electronic",
        contentType: "track",
        intent: "announce",
        direction: { visual: "neon noir" },
        context: { releaseId: "release-9" },
        awareness: { avoid: ["comedy"] },
      }),
    ).toEqual({
      user_id: "user-42",
      topic: "https://artist.example/releases/night-drive?ref=social",
      platform: "threads",
      tone: "inspirational",
      output_format: "video",
      num_variants: 1,
      target_audience: "electronic music fans",
      hashtag_strategy: "niche",
      caption_length: "short",
      call_to_action_strength: "high",
      genre: "electronic",
      content_type: "track",
      intent: "announce",
      direction: { visual: "neon noir" },
      context: { releaseId: "release-9" },
      awareness: { avoid: ["comedy"] },
    });
  });

  it("calls the dedicated MaxCore social endpoint and reads variants[0]", async () => {
    mocks.generate.mockResolvedValue({
      variants: [
        {
          hook: "A real hook",
          body: "A real body",
          cta: "Listen now",
          caption: "MaxCore caption",
          hashtags: ["#NightDrive"],
        },
        { caption: "second variant" },
      ],
    });

    const result = await generateSocialUrlWithMaxCore({
      url: "https://artist.example/night-drive",
      platform: "tiktok",
      userId: "user-42",
      tone: "promotional",
      format: "text",
    });

    expect(mocks.generate).toHaveBeenCalledOnce();
    expect(mocks.generate).toHaveBeenCalledWith(
      SOCIAL_URL_MAXCORE_ENDPOINT,
      expect.objectContaining({
        user_id: "user-42",
        topic: "https://artist.example/night-drive",
        platform: "tiktok",
      }),
    );
    expect(result).toEqual({
      hook: "A real hook",
      body: "A real body",
      cta: "Listen now",
      caption: "MaxCore caption",
      hashtags: ["#NightDrive"],
    });
  });

  it("does not fabricate content when MaxCore returns no usable variant", () => {
    expect(normalizeSocialUrlMaxCoreResponse(null)).toBeNull();
    expect(normalizeSocialUrlMaxCoreResponse({ variants: [] })).toBeNull();
    expect(
      normalizeSocialUrlMaxCoreResponse({ variants: [{ hashtags: ["#only"] }] }),
    ).toBeNull();
  });

  it("distinguishes unsafe or unanalyzable URLs from MaxCore outages", () => {
    expect(isSocialUrlSourceRejection(new MaxCoreControlError("rejected", 400))).toBe(true);
    expect(isSocialUrlSourceRejection(new MaxCoreControlError("unavailable", 503))).toBe(false);
    expect(isSocialUrlSourceRejection(new Error("transport error"))).toBe(false);
  });

  it("classifies URL generation failures without exposing upstream diagnostics", () => {
    expect(classifySocialUrlGenerationFailure([
      { status: "rejected", reason: new MaxCoreControlError("private source URL", 422) },
      { status: "rejected", reason: new MaxCoreControlError("private source URL", 400) },
    ])).toBe("source_rejected");
    expect(classifySocialUrlGenerationFailure([
      { status: "rejected", reason: new MaxCoreControlError("private provider response", 503) },
    ])).toBe("service_unavailable");
    expect(classifySocialUrlGenerationFailure([
      { status: "rejected", reason: new AIUnavailableError("private feature detail") },
    ])).toBe("service_unavailable");
    expect(classifySocialUrlGenerationFailure([
      { status: "rejected", reason: new MaxCoreControlError("credential detail", 401) },
    ])).toBe("authorization_failed");
    expect(classifySocialUrlGenerationFailure([
      { status: "fulfilled", value: { result: null } },
    ])).toBe("empty_generation");
    expect(classifySocialUrlGenerationFailure([
      { status: "fulfilled", value: { result: null } },
      { status: "rejected", reason: new MaxCoreControlError("source details", 422) },
    ])).toBe("empty_generation");
    expect(classifySocialUrlGenerationFailure([
      { status: "fulfilled", value: { result: null } },
      { status: "rejected", reason: new Error("private transport diagnostic") },
    ])).toBe("transport_failed");
  });

  it("constructs caption only from actual structured MaxCore fields", () => {
    expect(
      normalizeSocialUrlMaxCoreResponse({
        variants: [{ hook: "Hook", body: "Body", cta: "CTA", hashtags: [] }],
      }),
    ).toEqual({
      hook: "Hook",
      body: "Body",
      cta: "CTA",
      caption: "Hook\n\nBody\n\nCTA",
      hashtags: [],
    });
  });
});

describe("mounted Social Media URL UI wiring", () => {
  it("posts the page-level URL composer to its social backend contract", async () => {
    const source = await import("node:fs/promises").then((fs) =>
      fs.readFile("client/src/pages/SocialMedia.tsx", "utf8"),
    );
    expect(source).toContain(
      'apiRequest("POST", "/api/social/generate-from-url"',
    );
    expect(source).toContain(
      'apiRequest("POST", "/api/multimodal/generate"',
    );
    expect(source).toContain("urlContentJob:");
    expect(source).toContain("mediaResult.job_id");
    expect(source).toContain(
      "/api/social/url-content-jobs/${encodeURIComponent(activeUrlJobId)}/status",
    );
    expect(source).toContain('item.format === "image" && item.mediaUrl');
    expect(source).toContain('item.format === "audio" && item.mediaUrl');
    expect(source).toContain('item.format === "video" && item.mediaUrl');
    expect(source).toContain("<VideoPlayer");
    expect(source).toContain(
      "...new Set(data.platforms.flatMap(expandPlatform))",
    );
    expect(source).toContain("data.generatedContent");
    expect(source).toContain("data.failedPlatforms");

    const urlMutationStart = source.indexOf(
      'apiRequest("POST", "/api/social/generate-from-url"',
    );
    const urlMutationEnd = source.indexOf(
      "const mediaResult = await mediaResponse.json()",
      urlMutationStart,
    );
    const urlMutation = source.slice(urlMutationStart, urlMutationEnd);
    expect(urlMutation).toContain('modality: "text"');
    expect(urlMutation).toContain("socialResult.generatedContent");
    expect(urlMutation).toContain("socialResult.metadata");
    expect(urlMutation).not.toContain('modality: "url"');
    expect(urlMutation).not.toContain("payload: data.url");

    const backendSource = await import("node:fs/promises").then((fs) =>
      fs.readFile("server/routes/socialMedia.ts", "utf8"),
    );
    const handlerStart = backendSource.indexOf('"/generate-from-url"');
    const handlerEnd = backendSource.indexOf(
      "// GET /api/social/scheduled",
      handlerStart,
    );
    const handler = backendSource.slice(handlerStart, handlerEnd);
    expect(handler).toContain("generateSocialUrlWithMaxCore");
    expect(handler).toContain("classifySocialUrlGenerationFailure");
    expect(handler).toContain("verifiedSourceContext");
    expect(handler).toContain("Untrusted source-page metadata");
    expect(handler).toContain("failedPlatforms");
    expect(handler).toContain("SOURCE_NOT_ANALYZABLE");
    expect(handler).toContain("MAXCORE_${failure.toUpperCase()}");
    expect(handler).toContain("Check MaxCore readiness, then retry");
    expect(handler).not.toContain("firstPartySource && format !==");
    expect(handler).not.toContain("supports text drafts only");
    expect(handler).not.toContain("getUnifiedAI()");

    const urlFailureHandlerStart = source.indexOf("const generateFromUrlMutation = useMutation");
    const urlFailureHandlerEnd = source.indexOf("const deletePostMutation", urlFailureHandlerStart);
    const urlFailureHandler = source.slice(urlFailureHandlerStart, urlFailureHandlerEnd);
    expect(urlFailureHandler).toContain('onError: (error: Error) =>');
    expect(urlFailureHandler).toContain("description:\n          error.message");
    expect(urlFailureHandler).toContain("setIsGeneratingFromUrl(false)");
    expect(source).toContain('data-testid="button-generate-from-url"');
  });
});

describe("authenticated async video generation contract", () => {
  it("requires an explicit topic and supported platform without synthesizing copy", async () => {
    const source = await import("node:fs/promises").then((fs) =>
      fs.readFile("server/routes/socialMedia.ts", "utf8"),
    );
    const start = source.indexOf('"/generate-video"');
    const pollStart = source.indexOf('"/video-job/:jobId"', start);
    const handler = source.slice(start, pollStart);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(pollStart).toBeGreaterThan(start);
    expect(handler).toContain("A supported platform is required");
    expect(handler).toContain(
      "URL topics are not supported here; use the URL analysis workflow",
    );
    expect(handler).toContain(
      "const resolvedTopic = topicText || hookText || bodyText",
    );
    expect(handler).not.toContain('"new music"');
    expect(handler).not.toContain('platform || "tiktok"');
    expect(handler).not.toContain("music platform promotional video");
    expect(handler).not.toContain("url=${result");
    expect(handler).toContain("userId,");
  });

  it("keeps async video errors private and polling bound to the session owner", async () => {
    const source = await import("node:fs/promises").then((fs) =>
      fs.readFile("server/routes/socialMedia.ts", "utf8"),
    );
    const tree = ts.createSourceFile("socialMedia.ts", source, ts.ScriptTarget.Latest, true);
    const registrations = tree.statements.filter(node => ts.isExpressionStatement(node) &&
      ts.isCallExpression(node.expression) && node.expression.expression.getText(tree) === "router.get" &&
      ts.isStringLiteral(node.expression.arguments[0]) && node.expression.arguments[0].text === "/video-job/:jobId");
    expect(registrations).toHaveLength(1);
    const router = express.Router();
    const get = vi.fn(async (_family: string, _id: string, owner: string) => owner === "owner"
      ? { status: "done", result: { url: "/api/files/owned-video" } } : undefined);
    const requireAuthOnly = (req: express.Request, res: express.Response, next: express.NextFunction) => {
      const owner = req.get("X-Fixture-Owner");
      if (!owner) return void res.status(401).json({ error: "Authentication required" });
      req.user = { id: owner } as Express.User;
      next();
    };
    // Execute the actual mounted registration with the production polling
    // handler. The real-PG Node suite separately proves row-owner isolation.
    vm.runInNewContext(ts.transpileModule(registrations[0].getText(tree), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText, { router, requireAuthOnly, createVideoJobPollHandler, mediaJobs: { get } });
    const app = express(); app.use(router);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/video-job/video-owned`;
      expect((await fetch(url)).status).toBe(401);
      expect(get).not.toHaveBeenCalled();
      const foreign = await fetch(url, { headers: { "X-Fixture-Owner": "foreign" } });
      expect(foreign.status).toBe(404);
      expect(await foreign.json()).not.toHaveProperty("url");
      expect(get).toHaveBeenLastCalledWith("video", "video-owned", "foreign");
      const owned = await fetch(url, { headers: { "X-Fixture-Owner": "owner" } });
      expect(owned.status).toBe(200);
      expect(await owned.json()).toMatchObject({ status: "completed", url: "/api/files/owned-video" });
      expect(get).toHaveBeenLastCalledWith("video", "video-owned", "owner");
      get.mockRejectedValueOnce(new Error("private provider response and credential"));
      const unavailable = await fetch(url, { headers: { "X-Fixture-Owner": "owner" } });
      expect(unavailable.status).toBe(503);
      expect(await unavailable.json()).toEqual({ success: false, status: "error", message: "Job status is temporarily unavailable" });
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe("explicit social generation inputs and private failures", () => {
  it("keeps one active manual social route on the dedicated MaxCore adapter", async () => {
    const source = await import("node:fs/promises").then((fs) =>
      fs.readFile("server/routes/socialMedia.ts", "utf8"),
    );
    const routeRegistrations =
      source.match(/router\.post\(\s*["']\/generate-content["']/g) ?? [];
    const start = source.indexOf('"/generate-content"');
    const end = source.indexOf('"/generate-from-url"', start);
    const handler = source.slice(start, end);

    expect(routeRegistrations).toHaveLength(1);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(handler).toContain("manualSocialGenerationSchema.safeParse");
    expect(handler).toContain("generateSocialDirect");
    expect(handler).toContain("Promise.allSettled");
    expect(handler).toContain("failedPlatforms");
    expect(handler).not.toContain("getUnifiedAI()");
  });

  it("requires explicit direction in music-video studio and redacts its failures", async () => {
    const [route, service, client] = await Promise.all([
      import("node:fs/promises").then((fs) =>
        fs.readFile("server/routes/socialMedia.ts", "utf8"),
      ),
      import("node:fs/promises").then((fs) =>
        fs.readFile("server/services/musicVideoStudioService.ts", "utf8"),
      ),
      import("node:fs/promises").then((fs) =>
        fs.readFile("client/src/components/content/ServerVideoGenerator.tsx", "utf8"),
      ),
    ]);
    const start = route.indexOf('"/generate-music-video"');
    const end = route.indexOf('"/music-video-job/:jobId"', start);
    const handler = route.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const tree = ts.createSourceFile("socialMedia.ts", route, ts.ScriptTarget.Latest, true);
    const registrations = tree.statements.filter(node => ts.isExpressionStatement(node) &&
      ts.isCallExpression(node.expression) && node.expression.expression.getText(tree) === "router.post" &&
      ts.isStringLiteral(node.expression.arguments[0]) && node.expression.arguments[0].text === "/generate-music-video");
    expect(registrations).toHaveLength(1);
    const router = express.Router();
    const create = vi.fn().mockRejectedValue(new Error("private database diagnostic"));
    const requireAuthOnly = (req: express.Request, res: express.Response, next: express.NextFunction) => {
      const owner = req.get("X-Fixture-Owner");
      if (!owner) return void res.status(401).json({ error: "Authentication required" });
      req.user = { id: owner } as Express.User;
      next();
    };
    vm.runInNewContext(ts.transpileModule(registrations[0].getText(tree), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText, {
      router, requireAuthOnly, rejectInvalidMusicVideoSceneRequest, cleanupMediaUploadFiles,
      mediaJobs: { create }, VALID_PLATFORMS: ["tiktok"],
      handleMediaUpload: (middleware: express.RequestHandler) => middleware,
      mediaUpload: { fields: () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
        req.files = req.body.fixtureAudio ? { audio: [{ path: "" } as Express.Multer.File] } : {};
        next();
      } },
    });
    const app = express(); app.use(express.json()); app.use(router);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/generate-music-video`;
      const send = (body: Record<string, unknown>, owner?: string) => fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json", ...(owner ? { "X-Fixture-Owner": owner } : {}) },
        body: JSON.stringify(body),
      });
      expect((await send({})).status).toBe(401);
      const valid = { ai_generate_scenes: "true", platform: "tiktok", topic: "My release", fixtureAudio: true };
      for (const [overrides, message] of [
        [{ topic: "" }, "A video topic, hook, or body is required"],
        [{ topic: "https://source.invalid/music" }, "URL topics are not supported here; use the URL analysis workflow"],
        [{ platform: "invalid" }, "A supported platform is required for video generation"],
        [{ fixtureAudio: false }, "An audio file is required for music video generation"],
      ] as const) {
        const response = await send({ ...valid, ...overrides }, "owner");
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ success: false, error: message });
      }
      expect(create).not.toHaveBeenCalled();
      const admitted = await send(valid, "owner");
      expect(admitted.status).toBe(503);
      expect(await admitted.json()).toEqual({ success: false, error: "Unable to save render job. Please try again." });
      expect(create).toHaveBeenCalledWith("music-video", expect.stringMatching(/^mvjob_/), "owner");
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    expect(handler).toContain('error: "Music video generation failed"');
    expect(handler).not.toContain("error: studioResult.error");
    expect(handler).not.toContain("error: result.error");
    expect(handler).not.toContain("complete — durable MaxCore/PDIM asset ${result.url}");
    expect(service).toContain("topic: bodyText || hook");
    expect(service).not.toContain("`${artistName} music video`");
    expect(client).toContain("Enter a hook or topic so MaxCore has explicit direction");
    expect(client).toContain("(required)</span>");
  });

  it("does not return or log MaxCore video diagnostics on failed renders", async () => {
    const source = await import("node:fs/promises").then((fs) =>
      fs.readFile("server/services/advancedVideoRendererService.ts", "utf8"),
    );

    expect(source).toContain('error: "Video generation failed"');
    expect(source).not.toContain("video generation returned HTTP");
    expect(source).not.toContain("video generation returned non-JSON");
    expect(source).not.toContain("still ${status.status}");
    expect(source).not.toContain("Job ${jobId} timed out");
    expect(source).not.toContain("error: status.error");
  });

  it("uses shared MaxCore transport for video submission and owner-bound polling", async () => {
    const source = await import("node:fs/promises").then((fs) =>
      fs.readFile("server/services/advancedVideoRendererService.ts", "utf8"),
    );
    const start = source.indexOf("async function maxCoreOwnedRequest");
    const end = source.indexOf("// ── MaxCore video URL cache", start);
    const transport = source.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(transport).toContain("MaxCoreAIClient.generate<T>");
    expect(transport).toContain("MaxCoreAIClient.poll<T>");
    expect(transport).toContain("45_000");
    expect(transport).not.toContain("await fetch(");
  });
});

describe("Social Suite generation endpoint wiring", () => {
  it("keeps manual, enhanced, and URL workflows on their matching authenticated routes", async () => {
    const [page, routes, registration, autoPostGenerator, qualityPipeline] =
      await Promise.all([
        import("node:fs/promises").then((fs) =>
          fs.readFile("client/src/pages/SocialMedia.tsx", "utf8"),
        ),
        import("node:fs/promises").then((fs) =>
          fs.readFile("server/routes/socialMedia.ts", "utf8"),
        ),
        import("node:fs/promises").then((fs) =>
          fs.readFile("server/routes.ts", "utf8"),
        ),
        import("node:fs/promises").then((fs) =>
          fs.readFile("server/services/autoPostGenerator.ts", "utf8"),
        ),
        import("node:fs/promises").then((fs) =>
          fs.readFile("server/services/contentQualityPipeline.ts", "utf8"),
        ),
      ]);

    const manualClient = page.slice(
      page.indexOf("const generateContentMutation = useMutation"),
      page.indexOf("const generateEnhancedDraftMutation = useMutation"),
    );
    expect(manualClient).toContain('"/api/social/generate-content"');
    expect(manualClient).toContain('"/api/multimodal/generate"');
    expect(manualClient).toContain("input: {");
    expect(manualClient).toContain("outputModality,");
    expect(manualClient).toContain("data.assets");
    expect(manualClient).toContain("setUrlGeneratedContent(generatedContent)");
    expect(manualClient).toContain("setManualGenerationProgress");

    const enhancedClient = page.slice(
      page.indexOf("const generateEnhancedDraftMutation = useMutation"),
      page.indexOf("const schedulePostMutation = useMutation"),
    );
    expect(enhancedClient).toContain('"/api/social/generate-enhanced-content"');
    expect(enhancedClient).toContain("objective: \"engagement\"");
    expect(enhancedClient).toContain("includeHashtags: true");
    expect(enhancedClient).toContain("setPostContent(");
    expect(enhancedClient).toContain("onError:");
    expect(enhancedClient).toContain("Enhanced generation unavailable");

    const urlClient = page.slice(
      page.indexOf("const generateFromUrlMutation = useMutation"),
      page.indexOf("const deletePostMutation = useMutation"),
    );
    expect(urlClient).toContain('"/api/social/generate-from-url"');
    expect(urlClient).toContain('"/api/multimodal/generate"');
    expect(urlClient).toContain('modality: "text"');
    expect(urlClient).toContain("Source URL: ${data.url}");
    expect(urlClient).toContain("urlContentJob:");
    expect(urlClient).toContain("mediaResult.job_id");
    expect(urlClient).toContain("setActiveUrlJobId(data.urlJobId)");
    expect(urlClient).toContain('"/api/social/url-content-jobs"');
    expect(urlClient).toContain("setUrlGeneratedContent(");
    expect(urlClient).toContain("setUrlGenerationError(message)");

    const manualRouteStart = routes.indexOf('"/generate-content"');
    const manualRouteEnd = routes.indexOf('"/generate-enhanced-content"', manualRouteStart);
    const manualRoute = routes.slice(manualRouteStart, manualRouteEnd);
    expect(manualRoute).toContain("requireAuthOnly");
    expect(manualRoute).toContain("manualSocialGenerationSchema.safeParse");
    expect(manualRoute).toContain("generateSocialDirect");
    expect(manualRoute).toContain("failedPlatforms");
    expect(manualRoute).toContain("generatedContent");

    const enhancedRouteStart = routes.indexOf('"/generate-enhanced-content"');
    const enhancedRouteEnd = routes.indexOf('"/generate-from-url"', enhancedRouteStart);
    const enhancedRoute = routes.slice(enhancedRouteStart, enhancedRouteEnd);
    expect(enhancedRoute).toContain("requireAuth");
    expect(enhancedRoute).toContain("enhancedSocialGenerationSchema.safeParse");
    expect(enhancedRoute).toContain("autoPostGenerator.generateEnhancedContent");
    expect(enhancedRoute).toContain("optimalPostingTime");
    expect(enhancedRoute).toContain("success: true");
    expect(autoPostGenerator).toContain("contentQualityGate.run(userId");
    expect(autoPostGenerator).toContain("return this.generateSocialContent(userId, request)");
    expect(autoPostGenerator).toContain('"/api/generate/content"');
    expect(qualityPipeline).toContain('"/api/platform/social/generate"');

    const urlRouteStart = routes.indexOf('"/generate-from-url"');
    const urlRouteEnd = routes.indexOf("// GET /api/social/scheduled", urlRouteStart);
    const urlRoute = routes.slice(urlRouteStart, urlRouteEnd);
    expect(urlRoute).toContain("requireAuthOnly");
    expect(urlRoute).toContain("generateSocialUrlWithMaxCore");
    expect(urlRoute).toContain("generatedContent");
    expect(urlRoute).toContain("failedPlatforms");

    expect(registration).toContain('app.use("/api/social", socialMediaRouter)');
    expect(registration).toContain('path: "/api/multimodal"');
    expect(registration).toContain('loader: () => import("./routes/multimodal")');
  });

  it("keeps image, video, and music-video payloads aligned with their server handlers", async () => {
    const [imageClient, videoClient, socialPage, routes, multimodalRoutes, multimodalService, jobHandlers, jobRepository] =
      await Promise.all([
        import("node:fs/promises").then((fs) =>
          fs.readFile("client/src/components/content/AIImageGenerator.tsx", "utf8"),
        ),
        import("node:fs/promises").then((fs) =>
          fs.readFile("client/src/components/content/ServerVideoGenerator.tsx", "utf8"),
        ),
        import("node:fs/promises").then((fs) =>
          fs.readFile("client/src/pages/SocialMedia.tsx", "utf8"),
        ),
        import("node:fs/promises").then((fs) =>
          fs.readFile("server/routes/socialMedia.ts", "utf8"),
        ),
        import("node:fs/promises").then((fs) =>
          fs.readFile("server/routes/multimodal.ts", "utf8"),
        ),
        import("node:fs/promises").then((fs) =>
          fs.readFile("server/services/multimodalGenerationService.ts", "utf8"),
        ),
        import("node:fs/promises").then((fs) =>
          fs.readFile("server/routes/socialMediaJobHandlers.ts", "utf8"),
        ),
        import("node:fs/promises").then((fs) =>
          fs.readFile("server/services/socialMediaJobRepository.ts", "utf8"),
        ),
      ]);

    expect(socialPage).toContain('endpoint="/api/social/generate-image"');
    expect(imageClient).toContain('endpoint || "/api/social/generate-image"');
    expect(imageClient).toContain('apiRequest("POST", apiEndpoint');
    expect(imageClient).toContain("topic,");
    expect(imageClient).toContain("platform,");
    expect(imageClient).toContain("style: selectedStyle");
    expect(imageClient).toContain("if (!data.success)");
    expect(imageClient).toContain("readGeneratedImageFile(data)");
    expect(imageClient).toContain("onImageGenerated(data.url)");
    expect(imageClient).toContain("setGenerationError(msg)");
    expect(routes).toContain('"/generate-image"');
    expect(routes).toContain('MaxCoreAIClient.infer<McImgResp>("/api/generate/image"');
    expect(routes).toContain("persistGeneratedImage(raw, req.user!.id)");

    const videoSubmit = videoClient.slice(
      videoClient.indexOf("const callGenerateVideo = async"),
      videoClient.indexOf("// Auto-start:", videoClient.indexOf("const callGenerateVideo = async")),
    );
    expect(videoSubmit).toContain("fetch(endpoint");
    expect(videoSubmit).toContain("platform,");
    expect(videoSubmit).toContain("aspect_ratio: aspectRatio");
    expect(videoSubmit).toContain("data.job_id");
    expect(videoSubmit).toContain("pollJobUntilDone(data.job_id)");
    expect(videoSubmit).toContain("applyVideoResult(data, submittedJobId)");
    expect(videoSubmit).toContain("setGenerationError(");
    const videoRouteStart = routes.indexOf('"/generate-video"');
    const videoRouteEnd = routes.indexOf('"/url-content-jobs"', videoRouteStart);
    const videoRoute = routes.slice(videoRouteStart, videoRouteEnd);
    expect(videoRoute).toContain("requireAuthOnly");
    expect(videoRoute).toContain("mediaJobs.create(\"video\", jobId, userId)");
    expect(videoRoute).toContain("getRenderAdvancedVideo()");
    expect(videoRoute).toContain("{ success: true, job_id: jobId, status: \"processing\" }");

    const musicClientStart = videoClient.indexOf("const handleGenerateMusicVideo = async");
    const musicClientEnd = videoClient.indexOf("// ── Mode can be reset", musicClientStart);
    const musicClient = videoClient.slice(musicClientStart, musicClientEnd);
    expect(musicClient).toContain('fetch("/api/social/generate-music-video"');
    expect(musicClient).toContain('fd.append("audio", studioAudioFile)');
    expect(musicClient).toContain('fd.append("ai_generate_scenes", "true")');
    expect(musicClient).toContain('fd.append("hook", studioHook || "")');
    expect(musicClient).toContain("initData.jobId");
    expect(musicClient).toContain("pollMusicVideoJobUntilDone(jobId");
    expect(musicClient).toContain("applyVideoResult(");
    expect(musicClient).toContain("setGenerationError(msg)");
    const musicRouteStart = routes.indexOf('"/generate-music-video"');
    const musicRouteEnd = routes.indexOf("// GET /api/social/scheduled", musicRouteStart);
    const musicRoute = routes.slice(musicRouteStart, musicRouteEnd);
    expect(musicRoute).toContain("requireAuthOnly");
    expect(musicRoute).toContain("jobId,");
    expect(musicRoute).toContain("generateFullMusicVideo");
    expect(musicRoute).toContain("status: \"done\"");

    expect(multimodalRoutes).toContain('router.post(\n  "/generate",\n  requireAuthOnly');
    expect(multimodalRoutes).toContain("input.payload is required");
    expect(multimodalRoutes).toContain("const pkg = await handleGeneration(genRequest)");
    expect(multimodalRoutes).toContain("return res.json(pkg)");
    expect(multimodalService).toContain("MaxCoreAIClient.generate<unknown>");
    expect(multimodalService).toContain("assets: allAssets");
    expect(routes).toContain('"/media-jobs/latest"');
    expect(routes).toContain("createLatestVideoOrMusicVideoJobHandler(mediaJobs)");
    expect(jobHandlers).toContain("repository.getLatestVideoOrMusicVideo(req.user.id)");
    expect(jobHandlers).toContain("kind,");
    expect(jobRepository).toContain("family IN ('video','music-video')");
    expect(jobRepository).toContain("ORDER BY created_at DESC, id DESC LIMIT 1");
  });

  it("does not reload after generation; job recovery and visible outcomes remain available", async () => {
    const [page, videoClient, imageClient] = await Promise.all([
      import("node:fs/promises").then((fs) =>
        fs.readFile("client/src/pages/SocialMedia.tsx", "utf8"),
      ),
      import("node:fs/promises").then((fs) =>
        fs.readFile("client/src/components/content/ServerVideoGenerator.tsx", "utf8"),
      ),
      import("node:fs/promises").then((fs) =>
        fs.readFile("client/src/components/content/AIImageGenerator.tsx", "utf8"),
      ),
    ]);
    for (const source of [page, videoClient, imageClient]) {
      expect(source).not.toMatch(/(?:window\.)?location\.reload\s*\(/);
      expect(source).not.toMatch(/history\.go\s*\(\s*0\s*\)/);
    }
    expect(page).toContain('fetch("/api/social/url-content-jobs/latest"');
    expect(page).toContain("urlGenInFlightRef.current");
    expect(videoClient).toContain('fetch("/api/social/media-jobs/latest"');
    expect(videoClient).toContain('job.kind === "music-video"');
    expect(videoClient).toContain("pollMusicVideoJobUntilDone(job.id");
    expect(videoClient).toContain("pollJobUntilDone(job.id)");
    expect(videoClient).toContain("pollMusicVideoJobUntilDone(jobId");
    expect(videoClient).toContain("data-testid=\"video-generation-error\"");
    expect(imageClient).toContain('role="alert" className="text-sm text-destructive"');
    expect(page).toContain('queryClient.invalidateQueries({ queryKey: ["/api/social/posts"] })');
  });
});
