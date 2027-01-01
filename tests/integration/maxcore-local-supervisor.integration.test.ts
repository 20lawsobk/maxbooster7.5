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
