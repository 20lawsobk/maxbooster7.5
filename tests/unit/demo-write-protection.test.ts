import { describe, expect, it, vi } from "vitest";

vi.mock("../../server/services/jwtAuthService.js", () => ({
  jwtAuthService: {},
}));
vi.mock("../../server/storage.js", () => ({ storage: {} }));
vi.mock("../../server/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn() },
}));
vi.mock("../../server/middleware/authAssurance.js", () => ({
  enforceAssurance: vi.fn(),
  markVerifiedJwtFactor: vi.fn(),
}));
vi.mock("../../server/middleware/auth.js", () => ({
  hasPaidFeatureAccess: () => true,
}));

import { blockDemoWrite } from "../../server/auth";

function request(method: string, originalUrl: string, email = "demo@maxbooster.ai") {
  return {
    method,
    originalUrl,
    user: { email },
    body: {},
  } as any;
}

function response() {
  const result = {
    status: vi.fn(),
    json: vi.fn(),
  };
  result.status.mockReturnValue(result);
  return result;
}

describe("demo account write protection", () => {
  it("rejects a demo user's visitor-initiated write", async () => {
    const req = request("POST", "/api/studio/projects");
    const res = response();
    const next = vi.fn();

    await blockDemoWrite(req, res as any, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      isDemo: true,
      message: expect.stringContaining("read-only"),
    }));
    expect(next).not.toHaveBeenCalled();
  });

  it("does not apply demo restrictions to an ordinary account", async () => {
    const req = request("POST", "/api/studio/projects", "artist@example.test");
    const res = response();
    const next = vi.fn();

    await blockDemoWrite(req, res as any, next);

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });
});
