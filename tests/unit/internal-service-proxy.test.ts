import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import {
  createServer,
  type AddressInfo,
  type Server,
} from "node:http";
import {
  createPrivateProxyRouter,
  validateMaxcoreProxyRequest,
  validatePdimProxyRequest,
} from "../../server/routes/internalProxy.js";
import {
  publicMaxcoreBaseUrl,
  publicPdimExecUrl,
} from "../../server/config/serviceUrls.js";

const TOKEN = "test-private-channel-token";
const previousToken = process.env.PDIM_LOCAL_CHANNEL_TOKEN;

let upstream: Server;
let proxy: Server;
let base = "";

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

beforeAll(async () => {
  process.env.PDIM_LOCAL_CHANNEL_TOKEN = TOKEN;

  upstream = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.setHeader("set-cookie", "private=1; HttpOnly");
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          authorization: req.headers.authorization,
          user: req.headers["x-maxcore-user-id"],
          body,
        }),
      );
    });
  });
  const upstreamPort = await listen(upstream);

  const app = express();
  app.use(express.json());
  app.use(
    "/internal/maxcore",
    createPrivateProxyRouter({
      target: `http://127.0.0.1:${upstreamPort}`,
      timeoutMs: 2_000,
      label: "MaxCore",
      validate: validateMaxcoreProxyRequest,
    }),
  );
  app.use(
    "/internal/pdim",
    createPrivateProxyRouter({
      target: `http://127.0.0.1:${upstreamPort}`,
      timeoutMs: 2_000,
      label: "PDIM",
      validate: validatePdimProxyRequest,
    }),
  );

  proxy = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => proxy.once("listening", resolve));
  base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await close(proxy);
  await close(upstream);
  if (previousToken === undefined) delete process.env.PDIM_LOCAL_CHANNEL_TOKEN;
  else process.env.PDIM_LOCAL_CHANNEL_TOKEN = previousToken;
});

describe("public service proxy authentication", () => {
  it("rejects requests without the private channel token", async () => {
    const res = await fetch(`${base}/internal/maxcore/api/health`);
    expect(res.status).toBe(401);
  });

  it("rejects a wrong token", async () => {
    const res = await fetch(`${base}/internal/maxcore/api/health`, {
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(res.status).toBe(401);
  });
});

describe("MaxCore public proxy", () => {
  it("forwards the path, query, body and owner header", async () => {
    const res = await fetch(
      `${base}/internal/maxcore/api/predict/engagement?platform=tiktok`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          "x-maxcore-user-id": "user-1",
        },
        body: JSON.stringify({ hello: "world" }),
      },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    const data = (await res.json()) as Record<string, unknown>;
    expect(data.url).toBe("/api/predict/engagement?platform=tiktok");
    expect(data.body).toBe('{"hello":"world"}');
    expect(data.user).toBe("user-1");
    expect(data.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("rejects paths outside /api", async () => {
    const res = await fetch(`${base}/internal/maxcore/admin/reload`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(404);
  });
});

describe("PDIM public proxy", () => {
  it("accepts only POST on the exec endpoint", async () => {
    const get = await fetch(
      `${base}/internal/pdim/api/redis/instances/local/exec`,
      { headers: { authorization: `Bearer ${TOKEN}` } },
    );
    expect(get.status).toBe(405);

    const wrong = await fetch(`${base}/internal/pdim/api/redis/instances/other/exec`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(wrong.status).toBe(404);
  });

  it("forwards a PDIM command to the local endpoint", async () => {
    const res = await fetch(
      `${base}/internal/pdim/api/redis/instances/local/exec`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ cmd: "PING", args: [] }),
      },
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as Record<string, unknown>;
    expect(data.url).toBe("/api/redis/instances/local/exec");
    expect(data.body).toBe('{"cmd":"PING","args":[]}');
  });
});

describe("public service URLs", () => {
  const previousAppUrl = process.env.APP_URL;

  afterEach(() => {
    if (previousAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = previousAppUrl;
  });

  it("derives both public URLs from APP_URL", () => {
    process.env.APP_URL = "https://app.example";
    expect(publicMaxcoreBaseUrl()).toBe("https://app.example/internal/maxcore");
    expect(publicPdimExecUrl()).toBe(
      "https://app.example/internal/pdim/api/redis/instances/local/exec",
    );
  });

  it("keeps the loopback fallback for an invalid APP_URL", () => {
    process.env.APP_URL = "https://user:pass@app.example";
    expect(publicMaxcoreBaseUrl()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(publicPdimExecUrl()).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/api\/redis\/instances\/local\/exec$/,
    );
  });
});
