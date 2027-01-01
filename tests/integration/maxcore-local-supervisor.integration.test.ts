/**
 * Integration test: starts the REAL local MaxCore subsystem (imported Node
 * api-server supervising the Python model server) on alternate ports and
 * asserts the Python-backed health endpoint becomes healthy, then verifies
 * clean shutdown. Requires the nested workspace to be installed (the
 * supervisor bootstraps it automatically on a clean checkout).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function unusedPort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}
const PORT = await unusedPort();
const MODEL_PORT = await unusedPort();
const privateState = mkdtempSync(join(tmpdir(), "maxcore-supervisor-fixture-"));

process.env.MAXCORE_LOCAL = "1";
process.env.MAXCORE_LOCAL_PORT = String(PORT);
process.env.MODEL_API_PORT = String(MODEL_PORT);
process.env.MODEL_API_HEALTH_PORT = String(await unusedPort());
process.env.LOCAL_PDIM_PORT = String(await unusedPort());
process.env.LOCAL_PDIM_STORE_FILE = join(privateState, "pdim.json");
process.env.MAXCORE_PRIVATE_STATE_DIR = privateState;
process.env.MAXCORE_MODEL_STATE_DIR = join(privateState, "models");
process.env.SESSION_SECRET =
  process.env.SESSION_SECRET || "integration-test-secret-0123456789abcdef";

// Use the same configuration reconciliation as production before importing
// clients. This process owns its PDIM instance and token; it never borrows the
// separately running application's storage credentials or files.
await import("../../server/lib/pdimEnvFix.js");
const pdim = await import("../../server/lib/localPdimServer.js");
const supervisor = await import(
  "../../server/services/maxcoreLocalSupervisor.js"
);
const { getMaxcoreGenerationHeaders } = await import(
  "../../server/services/maxcoreConnector.js"
);

async function waitForHealthy(deadlineMs: number): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
        headers: getMaxcoreGenerationHeaders(),
        signal: AbortSignal.timeout(3_000),
      });
      if (r.ok) {
        const body = (await r.json()) as { status?: string };
        if (body?.status === "healthy") return true;
      }
    } catch {
      /* not up yet */
    }
    await new Promise((res) => setTimeout(res, 2_000));
  }
  return false;
}

async function waitForHealth(deadlineMs: number, done: (body: Record<string, unknown>) => boolean) {
  const deadline = Date.now() + deadlineMs;
  let body: Record<string, unknown> = {};
  do {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
        headers: getMaxcoreGenerationHeaders(), signal: AbortSignal.timeout(5_000),
      });
      body = r.ok ? (await r.json()) as Record<string, unknown> : { status: `http_${r.status}` };
    } catch (error) {
      body = { status: String(error) };
    }
    if (done(body)) return body;
    await new Promise((res) => setTimeout(res, 3_000));
  } while (Date.now() < deadline);
  console.error("[maxcore-local-supervisor] health stayed:", JSON.stringify(body).slice(0, 2000));
  return body;
}

async function waitForReady(deadlineMs: number): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (await supervisor.checkMaxcoreLocalReady()) return true;
    // The supervisor keeps an answer for a short while; ask again after it.
    await new Promise((res) => setTimeout(res, 3_000));
  }
  // Say why, so that a failed run can be read without running it again.
  const reply = await fetch(`http://127.0.0.1:${PORT}/api/system/readiness`, {
    headers: getMaxcoreGenerationHeaders(), signal: AbortSignal.timeout(5_000),
  }).then((r) => r.text()).catch((error) => String(error));
  console.error("[maxcore-local-supervisor] not ready:", reply.slice(0, 4000));
  return false;
}

describe("MaxCore local subsystem (real spawn)", () => {
  beforeAll(async () => {
    await pdim.startLocalPdimServer();
  });
  afterAll(async () => {
    const pid = supervisor.getMaxcoreLocalStatus().pid;
    supervisor.stopMaxcoreLocal();
    // The creative model keeps writing its lessons and pictures into the
    // private folder until its processes have ended (the supervisor ends the
    // whole group, by force after 8 s), so wait for that first, and let the
    // removal try again while the last files are closed.
    const groupAlive = () => {
      if (!pid) return false;
      try { process.kill(-pid, 0); return true; } catch { return false; }
    };
    for (let waited = 0; groupAlive() && waited < 15_000; waited += 250) {
      await new Promise((res) => setTimeout(res, 250));
    }
    await pdim.stopLocalPdimServer();
    rmSync(privateState, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }, 60_000);

  it(
    "launches real Python and storage, and becomes ready to answer",
    { timeout: 480_000 },
    async () => {
      await supervisor.startMaxcoreLocal();

      const status = supervisor.getMaxcoreLocalStatus();
      expect(status.enabled).toBe(true);
      expect(status.error).toBeNull();
      expect(status.running).toBe(true);
      expect(status.pid).toBeGreaterThan(0);

      // The private model directory is empty on purpose. Health only says that
      // the process is alive; being ready to answer comes after the model has
      // started, so readiness is waited for instead of asked once.
      expect(await waitForHealthy(210_000)).toBe(true);
      expect(await waitForReady(90_000)).toBe(true);
      // The live writer and the renderers answer at once. The creative model
      // ships with the code and takes over after its own short exam, unless it
      // is switched off; it must really load in a real start.
      const studio = process.env.MAXCORE_STUDIO !== "off";
      const health = await waitForHealth(studio ? 150_000 : 0, (body) => body.model_loaded === studio);
      expect(health).toMatchObject({ status: "healthy", model_loaded: studio });
      const storage = await fetch(process.env.STORAGE_HTTP_URL!, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.PDIM_LOCAL_CHANNEL_TOKEN}` },
        body: JSON.stringify({ cmd: "PING", args: [] }), signal: AbortSignal.timeout(5_000),
      });
      expect(storage.status).toBe(200);
      expect(await storage.json()).toBe("PONG");
    },
  );

  it("answers the creative studio's addresses through MaxCore's front door", { timeout: 180_000 }, async () => {
    // These only exist with the creative model; it was waited for above.
    if (process.env.MAXCORE_STUDIO === "off") return;
    const base = `http://127.0.0.1:${PORT}`;
    const owner = { ...getMaxcoreGenerationHeaders(), "X-MaxCore-User-Id": "journey-owner-1" };
    const ask = async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`${base}${path}`, { headers: owner, signal: AbortSignal.timeout(45_000), ...init });
      const text = await response.text();
      let body: any = null;
      try { body = JSON.parse(text); } catch { /* a page, not JSON */ }
      return { status: response.status, body, text, type: response.headers.get("content-type") ?? "" };
    };
    const said = (answer: { status: number; text: string }) => `${answer.status} ${answer.text.slice(0, 300)}`;

    // What a song and a film can be asked for (the model's own lists).
    const songs = await ask("/api/audio/options");
    expect(songs.status, said(songs)).toBe(200);
    expect(songs.body.styles.length, said(songs)).toBeGreaterThan(20);
    const films = await ask("/api/video/options");
    expect(films.status, said(films)).toBe(200);
    expect(Array.isArray(films.body.moves), said(films)).toBe(true);
    // A query string reaches the engine: two templates a page, not the default fifty.
    const templates = await ask("/api/video/templates?size=2");
    expect(templates.status, said(templates)).toBe(200);
    expect(templates.body.templates.length, said(templates)).toBe(2);
    expect(templates.body.size, said(templates)).toBe(2);

    // What each caller keeps, by the owner the front door passes on.
    const voices = await ask("/api/voice/mine");
    expect(voices.status, said(voices)).toBe(200);
    expect(voices.body, said(voices)).toMatchObject({ voices: [], like: [] });
    const personas = await ask("/api/voice/personas");
    expect(personas.status, said(personas)).toBe(200);
    expect(personas.body, said(personas)).toEqual({ personas: [] });
    const profile = await ask("/api/audio/profile");
    expect(profile.status, said(profile)).toBe(404); // none made yet, and it says so
    const script = await ask("/api/voice/like/script");
    expect(script.status, said(script)).toBe(200);
    expect(script.body.lines[0], said(script)).toBe(script.body.consent);

    // A persona is kept for its owner and for nobody else, and can be forgotten.
    const kept = await ask("/api/voice/personas", {
      method: "POST", headers: { ...owner, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Journey persona", flow: "sing" }),
    });
    expect(kept.status, said(kept)).toBe(200);
    expect((await ask("/api/voice/personas")).body.personas).toHaveLength(1);
    const other = await ask("/api/voice/personas", { headers: { ...owner, "X-MaxCore-User-Id": "journey-owner-2" } });
    expect(other.body, said(other)).toEqual({ personas: [] });
    const forgotten = await ask(`/api/voice/personas/${encodeURIComponent("Journey persona")}`, { method: "DELETE" });
    expect(forgotten.status, said(forgotten)).toBe(200);
    expect((await ask("/api/voice/personas")).body).toEqual({ personas: [] });

    // The models in one list, and the film stock.
    const models = await ask("/api/studio/models");
    expect(models.status, said(models)).toBe(200);
    expect(models.body.success, said(models)).toBe(true);
    const stock = await ask("/api/awareness/stock/wanted");
    expect(stock.status, said(stock)).toBe(200);
    expect(Array.isArray(stock.body.wanted), said(stock)).toBe(true);

    // The administrator's addresses refuse the ordinary credential.
    const lead = await ask("/api/awareness/stock/admin/lead?q=ocean", { method: "POST",
      headers: { ...owner, "Content-Type": "application/json" }, body: "{}" });
    expect(lead.status, said(lead)).toBeGreaterThanOrEqual(400);
    expect([404, 405], said(lead)).not.toContain(lead.status); // the address is known; only the right is missing

    // A review link is its own permission: no credential goes with it, and a
    // link nobody made is refused by the engine itself, not by the front door.
    const link = await fetch(`${base}/api/video/review/not-a-link-000000/here`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ guest: "guest-000001", at: 0 }), signal: AbortSignal.timeout(45_000),
    });
    expect(link.status, await link.text()).toBe(404);
    // The film of a link is served by the link too (its stored address answers
    // the owner alone), so the same holds for it, on a page link as on a review link.
    for (const film of ["/api/video/review/not-a-link-000000/film", "/api/video/page/not-a-link-000000/film/v1"]) {
      const gone = await fetch(`${base}${film}`, { headers: { Range: "bytes=0-99" }, signal: AbortSignal.timeout(45_000) });
      expect(gone.status, `${film}: ${await gone.text()}`).toBe(404);
    }
    // Without a credential the studio itself stays closed.
    const closed = await fetch(`${base}/api/voice/mine`, { signal: AbortSignal.timeout(45_000) });
    expect(closed.status).toBe(401);
  });

  it("stops cleanly and the port is released", { timeout: 30_000 }, async () => {
    supervisor.stopMaxcoreLocal();
    // The imported api-server SIGTERM handler stops Python + workers; the
    // supervisor escalates to a process-group SIGKILL after 8s.
    const deadline = Date.now() + 20_000;
    let closed = false;
    while (Date.now() < deadline && !closed) {
      try {
        await fetch(`http://127.0.0.1:${PORT}/healthz`, {
          signal: AbortSignal.timeout(1_000),
        });
      } catch {
        closed = true;
      }
      if (!closed) await new Promise((res) => setTimeout(res, 1_000));
    }
    expect(closed).toBe(true);
    expect(supervisor.getMaxcoreLocalStatus().running).toBe(false);
  });
});
