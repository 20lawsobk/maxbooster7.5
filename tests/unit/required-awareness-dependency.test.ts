/** The trend report is optional: whatever goes wrong with it, the person's own
 * request still goes out, unchanged and once. Uses actual client/control transport and
 * generation helper with only its HTTP/config/logger boundaries owned fixtures.
 * npx vitest run --config vitest.config.ts tests/unit/required-awareness-dependency.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../server/config/index.js", () => ({ config: { maxcoreGenerationKey: "owned-awareness-key" } }));
vi.mock("../../server/services/maxcoreConnector.js", () => ({
  getMaxcoreOrigin: () => "https://owned-awareness.example.test",
  getMaxcoreOriginOrDefault: () => "https://owned-awareness.example.test",
  getMaxcoreGenerationKey: () => "owned-awareness-key",
  getMaxcoreGenerationHeaders: () => ({ Authorization: "Bearer owned-awareness-key" }),
  getMaxcoreAdminHeaders: () => ({}),
}));
vi.mock("../../server/services/cognitiveGenerationContext.js", () => ({
  prepareCognitiveGenerationRequest: async (body: Record<string, unknown>) => body,
}));
const generationLearning = vi.hoisted(() => ({
  begin: vi.fn(async (ownerId: string | undefined, endpoint: string) => ownerId ? ({
    generationId: "gen_test_awareness",
    metadata: {
      schema_version: 1,
      request_id: "gen_test_awareness",
      domain: "social_media",
      intent: "custom_request",
      modality: endpoint.endsWith("/audio") ? "audio" : "text",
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
vi.mock("../../server/services/generationLearningCapture.js", () => ({
  beginGenerationRequest: generationLearning.begin,
  captureGenerationResponse: generationLearning.capture,
  failGenerationRequest: generationLearning.fail,
  captureGenerationPoll: generationLearning.poll,
  pendingGenerationJobId: generationLearning.pending,
}));

type ClientState = {
  _cbProbing: boolean;
  _cbOpenUntil: number;
  admission: { stats: () => { active: number; queued: number } };
};
const methods = ["generate", "infer"] as const;
const statuses = [400, 401, 403, 404, 405, 408, 422, 429, 500, 502, 503, 504];

describe("a missing trend report never stops generation", () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllGlobals());

  async function client(fetchMock: ReturnType<typeof vi.fn>) {
    vi.stubGlobal("fetch", fetchMock);
    const { MaxCoreAIClient } = await import("../../server/services/maxcoreClient.js");
    const { MaxCoreControlError } = await import("../../server/services/maxcoreControlTransport.js");
    const state = MaxCoreAIClient as unknown as ClientState;
    // An expired circuit reserves exactly one half-open probe in the real
    // client. The failed snapshot must release that reservation and its slot.
    state._cbOpenUntil = Date.now() - 1;
    return { MaxCoreAIClient, MaxCoreControlError, state };
  }

  for (const method of methods) {
    const output = { caption: "owned output" };
    const contextUrl = "https://owned-awareness.example.test/api/awareness/unified/context";
    const answer = (context: () => Response | Promise<Response>) =>
      vi.fn().mockImplementation(async (url) => String(url) === contextUrl
        ? context()
        : new Response(JSON.stringify(output), { headers: { "content-type": "application/json" } }));
    const expectOneUnchangedRequest = (
      fetchMock: ReturnType<typeof vi.fn>, endpoint: string, state: ClientState, body: Record<string, unknown>,
    ) => {
      const target = `https://owned-awareness.example.test/api${endpoint}`;
      const calls = fetchMock.mock.calls.map(([url, init]) => ({ url: String(url), init }));
      expect(calls.filter(({ url }) => url === contextUrl)).toHaveLength(1);
      const generation = calls.filter(({ url }) => url === target);
      expect(generation).toHaveLength(1);
      const sent = JSON.parse(generation[0].init.body);
      expect(sent).toMatchObject(body);
      expect(sent.awareness).toBe(undefined);
      expect(state.admission.stats().active).toBe(0);
      expect(state.admission.stats().queued).toBe(0);
      expect(state._cbProbing).toBe(false);
    };

    it.each(statuses)(`${method} continues when the trend report answers HTTP %s`, async status => {
      const fetchMock = answer(() => new Response(JSON.stringify({ detail: `owned snapshot HTTP ${status}` }),
        { status, headers: { "content-type": "application/json" } }));
      const { MaxCoreAIClient, state } = await client(fetchMock);
      expect(await MaxCoreAIClient[method]("/platform/social/generate", { topic: "owned brief" }, "owned-user")).toEqual(output);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
        modality: "social",
        include_connected_context: true,
      });
      expectOneUnchangedRequest(fetchMock, "/platform/social/generate", state, { topic: "owned brief" });
    });

    it.each(["network", "timeout", "html", "invalid-json"])(`${method} continues after a trend report %s failure`, async failure => {
      const fetchMock = answer(() => {
        if (failure === "network" || failure === "timeout") {
          const error = new Error(`owned snapshot ${failure}`); error.name = failure === "timeout" ? "TimeoutError" : "Error";
          throw error;
        }
        return new Response(failure === "html" ? "<h1>Not a receipt</h1>" : "{broken-json",
          { headers: { "content-type": failure === "html" ? "text/html" : "application/json" } });
      });
      const { MaxCoreAIClient, state } = await client(fetchMock);
      expect(await MaxCoreAIClient[method]("/generate/content", { topic: "owned brief" })).toEqual(output);
      expectOneUnchangedRequest(fetchMock, "/generate/content", state, { topic: "owned brief" });
    });

    it.each(["warming", "expired", "missing-id", "blank-id", "empty-text", "empty-object"])(`${method} never sends an unusable %s report along`, async failure => {
      const receipt: Record<string, unknown> = { ready: true, snapshot_id: "owned-public-receipt", awareness: "Public observations", expires_at: Date.now() / 1000 + 60 };
      if (failure === "warming") Object.assign(receipt, { ready: false, snapshot_id: null, awareness: "" });
      if (failure === "expired") receipt.expires_at = 1;
      if (failure === "missing-id") delete receipt.snapshot_id;
      if (failure === "blank-id") receipt.snapshot_id = "  ";
      if (failure === "empty-text") receipt.awareness = "  ";
      if (failure === "empty-object") receipt.awareness = {};
      const fetchMock = answer(() => new Response(JSON.stringify(receipt), { headers: { "content-type": "application/json" } }));
      const { MaxCoreAIClient, state } = await client(fetchMock);
      expect(await MaxCoreAIClient[method]("/generate/audio", { prompt: "owned beat" })).toEqual(output);
      expectOneUnchangedRequest(fetchMock, "/generate/audio", state, { prompt: "owned beat" });
    });

    it(`${method} reports the real failure when generation itself is refused`, async () => {
      const fetchMock = vi.fn().mockImplementation(async (url) => new Response("{}", {
        status: String(url) === contextUrl ? 503 : 422, headers: { "content-type": "application/json" } }));
      const { MaxCoreAIClient, MaxCoreControlError } = await client(fetchMock);
      const error = await MaxCoreAIClient[method]("/generate/content", {}).catch(value => value);
      expect(error).toBeInstanceOf(MaxCoreControlError);
      expect(error.status).toBe(422);
    });

    it.each(["/generate/content", "/generate/image", "/generate/audio"])(`${method} attaches a valid trend report and preserves the caller body for %s`, async endpoint => {
      const receipt = { ready: true, snapshot_id: "owned-canonical-receipt", awareness: { contextString: "Actual public context" }, expires_at: Date.now() / 1000 + 60 };
      const output = { source: "owned transport output", generated: ["unchanged"] };
      const fetchMock = vi.fn().mockImplementation(async url => new Response(JSON.stringify(String(url).endsWith("/api/awareness/unified/context") ? receipt : output),
        { headers: { "content-type": "application/json" } }));
      const { MaxCoreAIClient, state } = await client(fetchMock);
      const body = { topic: "owned brief", awareness: { direction: "caller only" } }, original = structuredClone(body);
      expect(await MaxCoreAIClient[method](endpoint, body, "owned-user")).toEqual(output);
      expect(body).toEqual(original);
      const urls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(urls.filter(url => url.endsWith("/api/awareness/unified/context"))).toHaveLength(1);
      expect(urls.filter(url => url.endsWith(endpoint))).toHaveLength(1);
      const generationCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith(endpoint));
      expect(JSON.parse(generationCall![1].body).awareness).toEqual({ ...receipt, caller_context: original.awareness });
      expect(state.admission.stats().active).toBe(0);
      expect(state.admission.stats().queued).toBe(0);
      expect(state._cbProbing).toBe(false);
    });
  }

  it("does not request or replace awareness for unrelated private analytics endpoints", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    const { prepareGenerationAwareness } = await import("../../server/services/generationAwareness.js");
    const body = { points: [{ date: "2026-10-20", value: 10 }] };
    expect(await prepareGenerationAwareness("/api/analytics/insights", body)).toBe(body);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([400, 401, 403, 404])("preserves generic operation HTTP%s; the trend rule never rewrites public/domain policy", async status => {
    const { createMaxCoreControlTransport } = await import("../../server/services/maxcoreControlTransport.js");
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: "owned domain response" }),
      { status, headers: { "content-type": "application/json" } }));
    const transport = createMaxCoreControlTransport(fetchMock);
    const error = await transport.request("/api/owned-domain-operation", { method: "POST", authScope: "generation", body: { valid: "caller input" } }).catch(value => value);
    expect(error).toMatchObject({ status, details: { detail: "owned domain response" } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
