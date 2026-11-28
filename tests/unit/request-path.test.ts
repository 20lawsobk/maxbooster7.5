import type { Request } from "express";
import { describe, expect, it } from "vitest";
import { getFullRequestPath } from "../../server/lib/requestPath";
import { shouldSkipRateLimiting } from "../../server/middleware/scalableRateLimiter";

describe("getFullRequestPath", () => {
  it("restores the prefix removed by Express-mounted middleware", () => {
    expect(getFullRequestPath({ baseUrl: "/api", path: "/auth/me" })).toBe(
      "/api/auth/me",
    );
    expect(getFullRequestPath({ baseUrl: "/api/auth", path: "/me" })).toBe(
      "/api/auth/me",
    );
  });

  it("preserves paths in app-level middleware", () => {
    expect(getFullRequestPath({ baseUrl: "", path: "/api/health" })).toBe(
      "/api/health",
    );
  });

  it("keeps mounted session routes exempt without exempting marketplace traffic", () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalLoadTestMode = process.env.LOAD_TEST_MODE;
    const originalDisableRateLimit = process.env.DISABLE_RATE_LIMIT;
    process.env.NODE_ENV = "production";
    delete process.env.LOAD_TEST_MODE;
    delete process.env.DISABLE_RATE_LIMIT;
    try {
      expect(
        shouldSkipRateLimiting({
          baseUrl: "/api",
          path: "/auth/me",
        } as Request),
      ).toBe(true);
      expect(
        shouldSkipRateLimiting({
          baseUrl: "/api",
          path: "/marketplace/beats",
        } as Request),
      ).toBe(false);
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
      if (originalLoadTestMode === undefined)
        delete process.env.LOAD_TEST_MODE;
      else process.env.LOAD_TEST_MODE = originalLoadTestMode;
      if (originalDisableRateLimit === undefined)
        delete process.env.DISABLE_RATE_LIMIT;
      else process.env.DISABLE_RATE_LIMIT = originalDisableRateLimit;
    }
  });
});
