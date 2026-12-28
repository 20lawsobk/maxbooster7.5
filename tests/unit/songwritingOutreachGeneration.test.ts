import { describe, expect, it, vi } from "vitest";

const { measuredMock, selectArmMock, maxCoreGenerateMock } =
  vi.hoisted(() => ({
    measuredMock: vi.fn(),
    selectArmMock: vi.fn(),
    maxCoreGenerateMock: vi.fn(),
  }));

vi.mock("../../server/db", () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));
vi.mock("../../server/middleware/auth.js", () => ({
  requireAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/lib/queryCache.js", () => ({
  queryCache: { getOrCompute: vi.fn(), invalidate: vi.fn() },
  createCacheKey: vi.fn(),
}));
vi.mock("../../server/services/maxcoreControlTransport.js", () => ({
  maxCoreControlTransport: { request: measuredMock },
}));
vi.mock("../../server/services/adaptiveGenerationEngine.js", () => ({
  selectArm: selectArmMock,
}));
vi.mock("../../server/services/maxcoreClient.js", () => ({
  MaxCoreAIClient: { generate: maxCoreGenerateMock },
}));
vi.mock("../../server/services/awarenessContext.js", () => ({
  getAwarenessContext: vi.fn().mockResolvedValue({
    contextString: "Verified current industry context.",
  }),
}));

import songwritingRouter from "../../server/routes/songwriting";
import outreachRouter from "../../server/routes/outreach";

function handler(router: any, pathname: string, method: "post") {
  const layer = router.stack.find(
    (candidate: any) =>
      candidate.route?.path === pathname && candidate.route?.methods?.[method],
  );
  if (!layer) throw new Error(`${method.toUpperCase()} ${pathname} is missing`);
  return layer.route.stack.at(-1).handle;
}

function responseMock() {
  const response: any = {
    statusCode: 200,
    body: undefined,
    status: vi.fn((status: number) => {
      response.statusCode = status;
      return response;
    }),
    json: vi.fn((body: unknown) => {
      response.body = body;
      return response;
    }),
  };
  return response;
}

describe("MaxCore songwriting and outreach outputs", () => {
  const assist = async (body: Record<string, unknown>) => {
    const response = responseMock();
    await handler(songwritingRouter, "/ai-assist", "post")({ user: { id: "artist-1" }, body }, response);
    return response;
  };

  it("returns line ideas, true rhymes and a progression for any mood", async () => {
    selectArmMock.mockImplementationOnce(({ candidates }: { candidates: string[] }) => ({
      chosen: candidates[0],
    }));
    measuredMock.mockResolvedValueOnce({ suggestions: ["If blue had a color, it would be the one you wore"] });
    const response = await assist({ prompt: "blue", genre: "pop", mood: "sun-drenched", existing: "First line" });

    expect(response.statusCode).toBe(200);
    expect(response.body.suggestions).toEqual(["If blue had a color, it would be the one you wore"]);
    expect(response.body.rhymes).toContain("true");
    expect(response.body.rhymeMatch).toBe("sound");
    expect(response.body.chordProgression).toBeTruthy();
    expect(response.body).not.toHaveProperty("notice");
    expect(measuredMock).toHaveBeenCalledWith("/api/measured/songwriting", expect.objectContaining({
      userId: "artist-1",
      body: { prompt: "blue", genre: "pop", mood: "sun-drenched", existing: "First line" },
    }));
  });

  it("keeps rhymes and chords, and says what is missing, when MaxCore is away", async () => {
    selectArmMock.mockRejectedValueOnce(new Error("offline"));
    measuredMock.mockRejectedValueOnce(new Error("offline"));
    const response = await assist({ prompt: "blue", mood: "sun-drenched" });

    expect(response.statusCode).toBe(200);
    expect(response.body.suggestions).toEqual([]);
    expect(response.body.notice).toMatch(/try again/i);
    expect(response.body.rhymes).toContain("true");
    expect(response.body.chordProgression).toContain("–");
  });

  it("generates an outreach pitch through MaxCore for the authenticated owner", async () => {
    maxCoreGenerateMock.mockResolvedValueOnce({
      text: "A concise, personalized pitch based on the supplied track details.",
    });
    const response = responseMock();

    await handler(outreachRouter, "/generate-pitch", "post")(
      {
        user: { id: "artist-2" },
        body: {
          recipientName: "Indie Music Blog",
          recipientType: "blog",
          trackTitle: "Night Drive",
          trackGenre: "electronic",
          artistName: "Example Artist",
        },
      },
      response,
    );

    expect(response.statusCode).toBe(200);
    expect(response.body.pitchBody).toContain("personalized pitch");
    expect(maxCoreGenerateMock).toHaveBeenCalledWith(
      "/generate/text",
      expect.objectContaining({
        prompt: expect.stringContaining("Night Drive"),
        contextString: "Verified current industry context.",
      }),
      "artist-2",
    );
  });

  it("does not report an empty MaxCore outreach response as generated content", async () => {
    maxCoreGenerateMock.mockResolvedValueOnce({ text: " " });
    const response = responseMock();

    await handler(outreachRouter, "/generate-pitch", "post")(
      {
        user: { id: "artist-2" },
        body: {
          recipientName: "Indie Music Blog",
          recipientType: "blog",
          trackTitle: "Night Drive",
        },
      },
      response,
    );

    expect(response.statusCode).toBe(503);
    expect(response.body.error).toMatch(/temporarily unavailable/i);
  });
});
