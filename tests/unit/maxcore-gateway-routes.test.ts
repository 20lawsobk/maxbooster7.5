import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * MaxBooster calls the local MaxCore gateway under /api. The gateway mounts
 * model-proxy.ts at /api, so each external route below must exist and forward
 * to the exact Python path. Python routes are a mix of /api-prefixed and bare
 * paths; this table is the contract between the two layers.
 */
const ROUTES = [
  { method: "get", path: "/ready", target: "/api/ready" },
  { method: "post", path: "/platform/ads/plan", target: "/platform/ads/plan" },
  { method: "post", path: "/platform/ads/measure", target: "/platform/ads/measure" },
  { method: "get", path: "/platform/ads/capabilities", target: "/platform/ads/capabilities" },
  {
    method: "post",
    path: "/awareness/unified/admin/refresh",
    target: "/api/awareness/unified/admin/refresh",
  },
  {
    method: "post",
    path: "/awareness/unified/admin/connected-social",
    target: "/api/awareness/unified/admin/connected-social",
  },
  {
    method: "post",
    path: "/generate/scripts/parallel",
    target: "/api/generate/scripts/parallel",
  },
  {
    method: "get",
    path: "/generate/scripts/parallel/status",
    target: "/api/generate/scripts/parallel/status",
  },
  {
    method: "post",
    path: "/generate/scripts/optimize",
    target: "/api/generate/scripts/optimize",
  },
  {
    method: "post",
    path: "/training/fast/start",
    target: "/api/training/fast/start",
  },
  {
    method: "post",
    path: "/training/fast/stop",
    target: "/api/training/fast/stop",
  },
  {
    method: "get",
    path: "/training/fast/status",
    target: "/api/training/fast/status",
  },
] as const;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("MaxCore gateway route contract", () => {
  const source = readFileSync(
    path.join(
      process.cwd(),
      "external/maxcore/artifacts/api-server/src/routes/model-proxy.ts",
    ),
    "utf8",
  );

  it.each(ROUTES)("$method $path forwards to $target", ({ method, path: routePath, target }) => {
    const route = source.match(
      new RegExp(`router\\.${method}\\("${escapeRegex(routePath)}"[\\s\\S]*?\\n\\}\\);`),
    )?.[0];
    expect(route, `missing gateway route ${method.toUpperCase()} ${routePath}`).toBeTruthy();
    expect(route).toContain(`proxyRequest(req, res, "${target}")`);
  });
});
