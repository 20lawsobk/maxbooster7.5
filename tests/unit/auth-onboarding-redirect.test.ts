import { describe, expect, it } from "vitest";
import {
  getPostLoginRedirect,
  getSafeLoginRedirect,
} from "../../client/src/lib/authRedirect";

describe("post-login onboarding redirect", () => {
  it("sends incomplete accounts to onboarding before requested destinations", () => {
    expect(getPostLoginRedirect(false, "/marketplace")).toBe("/onboarding");
  });

  it("preserves safe requested destinations for completed accounts", () => {
    expect(getPostLoginRedirect(true, "/marketplace")).toBe("/marketplace");
  });

  it("keeps the dashboard fallback when completion status is absent", () => {
    expect(getPostLoginRedirect(undefined, "/dashboard")).toBe("/dashboard");
  });

  it("rejects unsafe login redirects", () => {
    expect(getSafeLoginRedirect("//example.invalid")).toBe("/dashboard");
    expect(getSafeLoginRedirect("/safe/path")).toBe("/safe/path");
  });
});
