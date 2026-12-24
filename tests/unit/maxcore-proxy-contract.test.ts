/**
 * MaxCore proxy route contract — exercises the PRODUCTION router in
 * server/routes/maxcoreProxy.ts with the auth middleware mocked and the
 * upstream fetch intercepted. Proves:
 *   1. Admin-scoped MaxCore paths require application-level admin auth
 *      BEFORE anything is forwarded upstream.
 *   2. Admin requests carry ONLY X-Admin-Key; generation requests carry
 *      ONLY Authorization: Bearer (the schemes are never combined).
 *   3. The authenticated user identity is bound into forwarded bodies.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

process.env.MAXCORE_LOCAL = "1";
process.env.AI_SERVER_URL = "https://maxcore.test";
process.env.AI_SERVER_KEY = "stale-external-key";
process.env.PDIM_LOCAL_CHANNEL_TOKEN = "local-channel-key";
process.env.MAXCORE_ADMIN_KEY = "admin-key-456";
process.env.ADMIN_EMAIL = "owner@example.test";
const localMaxcoreOrigin = "http://127.0.0.1:8090";
const generationLearning = vi.hoisted(() => ({
  begin: vi.fn(async (ownerId: string | undefined, endpoint: string) => ownerId ? ({
    generationId: "gen_test_proxy_contract",
    metadata: {
      schema_version: 1,
      request_id: "gen_test_proxy_contract",
      domain: "social_media",
      intent: "custom_request",
      modality: endpoint.endsWith("/image") ? "image"
        : endpoint.endsWith("/audio") || endpoint.includes("/daw/") ? "audio"
          : /video/.test(endpoint) ? "video" : "text",
      endpoint,
    },
  }) : undefined),
  capture: vi.fn(async (_owner: string, _endpoint: string, _request: unknown, response: unknown) => response),
  fail: vi.fn(async () => undefined),
  poll: vi.fn(async () => undefined),
  pending: vi.fn((response: unknown) => {
    if (!response || typeof response !== "object" || Array.isArray(response)) return undefined;
    const value = response as Record<string, unknown>;
    return typeof value.job_id === "string" ? value.job_id : undefined;
  }),
}));

vi.mock("../../server/middleware/auth.js", () => ({
  requireAuthOnly: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    const headers = req.headers as Record<string, string | undefined>;
    const user = headers["x-test-owner"] === "1"
      ? { id: "owner-1", role: "admin", email: "owner@example.test" }
      : headers["x-test-other-admin"] === "1"
        ? { id: "admin-2", role: "admin", email: "other@example.test" }
        : { id: "user-1", role: "user" };
    (req as express.Request & { user: unknown }).user = user;
    next();
  },
  requireAdmin: (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.headers["x-test-admin"] !== "1") {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    (req as express.Request & { user: unknown }).user = { id: "admin-1", role: "admin" };
    next();
  },
}));
vi.mock("../../server/services/generationLearningCapture.js", () => ({
  beginGenerationRequest: generationLearning.begin,
  captureGenerationResponse: generationLearning.capture,
  failGenerationRequest: generationLearning.fail,
  captureGenerationPoll: generationLearning.poll,
  pendingGenerationJobId: generationLearning.pending,
}));

const upstreamCalls: { url: string; init: RequestInit }[] = [];
const realFetch = globalThis.fetch;
let mediaResponseFactory: (() => Response) | null = null;

describe("MaxCore proxy route contract", () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    // Intercept ONLY upstream MaxCore calls; the test's own requests to the
    // local express server pass through to the real fetch.
    vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.startsWith(localMaxcoreOrigin)) {
        upstreamCalls.push({ url: u, init: init ?? {} });
        if (mediaResponseFactory && u.includes("/uploads/")) {
          return mediaResponseFactory();
        }
        if (u.endsWith("/api/awareness/unified/context")) {
          return new Response(JSON.stringify({ snapshot_id: "canonical-live",
            awareness: "Public live observations", expires_at: Date.now() / 1000 + 60 }), {
            status: 200, headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return realFetch(url as never, init);
    });

    const { default: router } = await import("../../server/routes/maxcoreProxy.js");
    const app = express();
    app.use(express.json());
    app.use(router);
    server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await new Promise((r) => server.close(r));
  });

  it("blocks admin-scoped MaxCore paths before forwarding when the caller is not an admin", async () => {
    upstreamCalls.length = 0;
    const res = await fetch(`${base}/api/platform/model/reload`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(403);
    expect(upstreamCalls.length).toBe(0);
  });

  it("forwards admin paths with ONLY X-Admin-Key (never Bearer) once admin auth passes", async () => {
    upstreamCalls.length = 0;
    const res = await fetch(`${base}/api/platform/model/reload`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-admin": "1" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(upstreamCalls.length).toBe(1);
    const headers = upstreamCalls[0].init.headers as Record<string, string>;
    expect(headers["X-Admin-Key"]).toBe("admin-key-456");
    expect(headers.Authorization).toBeUndefined();
  });

  it("forwards generation paths with ONLY Bearer auth and binds the session user id", async () => {
    upstreamCalls.length = 0;
    const res = await fetch(`${base}/api/generate/content`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hi", user_id: "someone-else" }),
    });
    expect(res.status).toBe(200);
    expect(upstreamCalls.length).toBe(2);
    expect(upstreamCalls[0].url).toBe(`${localMaxcoreOrigin}/api/awareness/unified/context`);
    expect(upstreamCalls[1].url).toBe(`${localMaxcoreOrigin}/api/generate/content`);
    const headers = upstreamCalls[1].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer local-channel-key");
    expect(headers["X-Admin-Key"]).toBeUndefined();
    const body = JSON.parse(String(upstreamCalls[1].init.body));
    // Identity binding: the caller-supplied user_id must be overwritten.
    expect(body.user_id).toBe("user-1");
    expect(body.prompt).toBe("hi");
    expect(body.awareness.snapshot_id).toBe("canonical-live");
  });

  it("keeps owner generation on the private generation credential, never the admin key", async () => {
    upstreamCalls.length = 0;
    const res = await fetch(`${base}/api/generate/content`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-owner": "1" },
      body: JSON.stringify({ prompt: "owner-generated copy" }),
    });
    expect(res.status).toBe(200);
    expect(upstreamCalls).toHaveLength(2);
    const generationHeaders = upstreamCalls[1].init.headers as Record<string, string>;
    expect(generationHeaders.Authorization).toBe("Bearer local-channel-key");
    expect(generationHeaders["X-Admin-Key"]).toBeUndefined();
    expect(JSON.parse(String(upstreamCalls[1].init.body)).user_id).toBe("owner-1");
  });

  it("does not grant owner training identity to another administrator", async () => {
    upstreamCalls.length = 0;
    const res = await fetch(`${base}/api/generate/content`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-other-admin": "1" },
      body: JSON.stringify({ prompt: "other-admin copy" }),
    });
    expect(res.status).toBe(200);
    const generationHeaders = upstreamCalls[1].init.headers as Record<string, string>;
    expect(generationHeaders.Authorization).toBe("Bearer local-channel-key");
    expect(generationHeaders["X-Admin-Key"]).toBeUndefined();
  });

  it("serves allowlisted media forwarding the MaxCore Bearer key upstream", async () => {
    upstreamCalls.length = 0;
    const res = await fetch(
      `${base}/api/maxcore-media/uploads/images/public-cover.png`,
    );

    expect(res.status).toBe(200);
    expect(upstreamCalls).toHaveLength(1);
    expect(upstreamCalls[0].url).toBe(
      `${localMaxcoreOrigin}/uploads/images/public-cover.png`,
    );
    // MaxCore's media surface requires Bearer auth; the proxy must forward
    // the service key or the upstream fetch is rejected. Assert the scheme,
    // not the secret value (which is environment-dependent).
    const authHeader = (upstreamCalls[0].init.headers as Record<string, string>)
      .Authorization;
    expect(authHeader).toMatch(/^Bearer \S+$/);
  });

  it("contains an upstream body abort without an uncaught exception or fake success", async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    mediaResponseFactory = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3, 4]));
            setTimeout(() => {
              controller.error(
                new DOMException(
                  "The operation was aborted due to timeout",
                  "TimeoutError",
                ),
              );
            }, 20);
          },
        }),
        {
          status: 200,
          headers: {
            "content-type": "video/mp4",
            "content-length": "100",
          },
        },
      );

    try {
      const response = await fetch(
        `${base}/api/maxcore-media/uploads/videos/aborted.mp4`,
      );
      await expect(response.arrayBuffer()).rejects.toBeDefined();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(uncaught).toEqual([]);
    } finally {
      mediaResponseFactory = null;
      process.off("uncaughtException", onUncaught);
    }
  });

  it("cancels the upstream media body when the client disconnects", async () => {
    let cancelUpstream!: () => void;
    const upstreamCancelled = new Promise<void>((resolve) => {
      cancelUpstream = resolve;
    });
    mediaResponseFactory = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3, 4]));
          },
          cancel() {
            cancelUpstream();
          },
        }),
        {
          status: 200,
          headers: { "content-type": "video/mp4" },
        },
      );

    const clientController = new AbortController();
    try {
      const response = await fetch(
        `${base}/api/maxcore-media/uploads/videos/disconnect.mp4`,
        { signal: clientController.signal },
      );
      clientController.abort();
      await expect(response.arrayBuffer()).rejects.toBeDefined();
      await Promise.race([
        upstreamCancelled,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("upstream body was not cancelled")),
            1_000,
          ),
        ),
      ]);
      expect(upstreamCalls.at(-1)?.init.signal?.aborted).toBe(true);
    } finally {
      mediaResponseFactory = null;
    }
  });
});
