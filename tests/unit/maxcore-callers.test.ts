import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compareMaxcoreCallers } from "../../scripts/check-maxcore-callers.mjs";

const FRONT = "external/maxcore/artifacts/api-server/src/routes/model-proxy.ts";
const ENGINE = "external/maxcore/artifacts/ai-training-server/server.py";
const roots: string[] = [];

function project(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "maxcore-callers-"));
  roots.push(root);
  const base = {
    "server/routes/maxcoreProxy.ts": "export {};",
    "external/maxcore/artifacts/ai-training-server/ai_model/empty.py": "",
    "external/maxcore/artifacts/api-server/src/config/model-auth.ts":
      'export const STRICT_BODY_PATHS: ReadonlySet<string> = new Set(["/api/measured/career"]);',
    [FRONT]: [
      'for (const kind of ["career", "choose"] as const) {',
      '  router.post(`/measured/${kind}`, async (req, res) => { await proxyRequest(req, res, `/api/measured/${kind}`); });',
      "}",
      'router.post("/generate/content", async (req, res) => {',
      '  normalizeBody(req, [["subjectLine", "topic"]], [["platform", "general"]]);',
      '  await proxyRequest(req, res, "/api/generate/content");',
      "});",
      'router.get("/audio-job/:jobId", async (req, res) => { await proxyRequest(req, res, `/api/audio-job/${req.params.jobId}`); });',
    ].join("\n"),
    [ENGINE]: [
      "class Base(BaseModel):",
      '    model_config = {"extra": "allow"}',
      '    awareness: str = ""',
      "",
      "class ContentRequest(Base):",
      "    topic: str",
      "    platform: str",
      "    tone: Optional[str] = None",
      "    count: int = Field(",
      "        1, ge=1,",
      "    )",
      "    owner: str = Field(min_length=1)",
      "",
      "class CareerRequest(BaseModel):",
      '    model_config = ConfigDict(extra="forbid")',
      "    snapshot: dict",
      "",
      '@app.post("/api/generate/content")',
      "async def content(req: ContentRequest, _key=Depends(auth)):",
      "    pass",
      "",
      '@app.post("/api/measured/career")',
      "async def career(req: CareerRequest):",
      "    pass",
      "",
      '@app.post("/api/measured/choose")',
      "async def choose(req: dict):",
      "    pass",
      "",
      '@app.get("/api/audio-job/{job_id}")',
      "async def job(job_id: str):",
      "    pass",
      "",
    ].join("\n"),
    ...files,
  };
  for (const [name, text] of Object.entries(base)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return compareMaxcoreCallers(root).problems.map(({ kind, detail }) => `${kind}: ${detail}`);
}

afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe("callers and MaxCore agree", () => {
  it("has no mismatch in this project", () => {
    const result = compareMaxcoreCallers();
    expect(result.problems).toEqual([]);
    // A check that stops finding callers would pass for the wrong reason.
    expect(result.calls).toBeGreaterThan(150);
    expect(result.frontRoutes).toBeGreaterThan(150);
    expect(result.engineRoutes).toBeGreaterThan(150);
  });

  it("accepts a correct call, including renames, defaults and optional parts", () => {
    expect(project({ "server/a.ts": `
      const extra = flag ? { tone: "warm" } : {};
      await MaxCoreAIClient.infer("/generate/content", { subjectLine: "x", owner: "me", ...extra });
      await maxCoreControlTransport.request("/api/measured/career", { method: "POST", body: { snapshot } });
      await MaxCoreAIClient.poll(\`/api/audio-job/\${id}\`);
      await MaxCoreAIClient.get(\`/audio-job/\${id}\${query}\`);
    ` })).toEqual([]);
  });

  it("finds an address that refuses the owner the front layer adds", () => {
    const list = "external/maxcore/artifacts/api-server/src/config/model-auth.ts";
    expect(project({ [list]: "export const STRICT_BODY_PATHS = new Set([]);" })).toEqual([
      "owner-refused: /api/measured/career refuses the owner fields that the front layer adds (CareerRequest); list it in STRICT_BODY_PATHS",
    ]);
  });

  it("finds a missing required field", () => {
    expect(project({ "server/a.ts": 'await MaxCoreAIClient.generate("/api/generate/content", { tone: "x" });' }))
      .toEqual(["missing-field: /api/generate/content needs topic, owner (ContentRequest)"]);
  });

  it("finds a field MaxCore would ignore, and one it would refuse", () => {
    expect(project({ "server/a.ts": `
      await MaxCoreAIClient.infer("/api/generate/content", { topic, owner, voice_id: 1 });
      await maxCoreControlTransport.request("/api/measured/career", { method: "POST", body: { snapshot, limits: 1 } });
    ` })).toEqual([
      "ignored-field: /api/generate/content never reads voice_id (ContentRequest)",
      "refused-field: /api/measured/career refuses limits (CareerRequest)",
    ]);
  });

  it("finds an address that does not exist at either door", () => {
    expect(project({
      "server/a.ts": 'await MaxCoreAIClient.get("/api/nowhere");',
      "server/routes/maxcoreProxy.ts": 'router.delete("/api/audio-job/:jobId", auth, proxyToMaxCore);',
    })).toEqual([
      "no-such-address: GET /api/nowhere is not served by MaxCore's front layer",
      "no-such-address: DELETE /api/audio-job/:jobId is not served by MaxCore's front layer",
    ]);
    expect(project({
      [FRONT]: 'router.post("/lost", async (req, res) => { await proxyRequest(req, res, "/api/lost"); });',
    })).toEqual(["forwarded-nowhere: POST /api/lost forwards to /api/lost, which the engine does not have"]);
  });
});
