import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiFetchEnhancer } from "../../client/src/lib/installApiFetch";
import { clearAuthToken, setAuthToken } from "../../client/src/lib/queryClient";

describe("createApiFetchEnhancer (platform-wide same-origin /api/ fetch)", () => {
  const ORIGIN = "https://maxbooster.replit.app";

  beforeEach(() => {
    clearAuthToken();
    // Minimal document.cookie stub for Node test environment
    (globalThis as unknown as { document?: { cookie: string } }).document = { cookie: "" };
  });

  afterEach(() => {
    clearAuthToken();
    delete (globalThis as unknown as { document?: { cookie: string } }).document;
    vi.restoreAllMocks();
  });

  it("leaves external URLs and non-/api/ URLs completely untouched", async () => {
    const nativeFetch = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    const enhanced = createApiFetchEnhancer(nativeFetch, () => ORIGIN);

    await enhanced("https://api.spotify.com/v1/me");
    await enhanced("/assets/app-abc123.js");

    expect(nativeFetch).toHaveBeenNthCalledWith(1, "https://api.spotify.com/v1/me");
    expect(nativeFetch).toHaveBeenNthCalledWith(2, "/assets/app-abc123.js");
  });

  it("defaults credentials to include and attaches Bearer token on same-origin /api/ GETs", async () => {
    setAuthToken("jwt-test-token");
    const nativeFetch = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    const enhanced = createApiFetchEnhancer(nativeFetch, () => ORIGIN);

    await enhanced("/api/workspaces");

    expect(nativeFetch).toHaveBeenCalledTimes(1);
    const [, init] = nativeFetch.mock.calls[0];
    expect(init.credentials).toBe("include");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer jwt-test-token");
  });

  it("auto-bootstraps CSRF token for same-origin /api/ mutations when cookie is missing", async () => {
    const nativeFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ csrfToken: "fresh-csrf-1" }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const enhanced = createApiFetchEnhancer(nativeFetch, () => ORIGIN);

    const res = await enhanced("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "Track 1" }),
    });

    expect(res.status).toBe(200);
    expect(nativeFetch).toHaveBeenCalledTimes(2);
    expect(nativeFetch.mock.calls[0][0]).toBe("/api/csrf-token");
    expect(new Headers(nativeFetch.mock.calls[1][1].headers).get("x-csrf-token")).toBe(
      "fresh-csrf-1",
    );
  });

  it("refreshes CSRF token and retries once on a 403 CSRF rejection", async () => {
    (globalThis as unknown as { document: { cookie: string } }).document.cookie =
      "csrf-token=stale-token";
    const nativeFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("Invalid CSRF token", { status: 403 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ csrfToken: "rotated-csrf-2" }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ saved: true }), { status: 200 }));
    const enhanced = createApiFetchEnhancer(nativeFetch, () => ORIGIN);

    const res = await enhanced("/api/settings", {
      method: "PATCH",
      body: JSON.stringify({ theme: "dark" }),
    });

    expect(res.status).toBe(200);
    expect(nativeFetch).toHaveBeenCalledTimes(3);
    expect(nativeFetch.mock.calls[1][0]).toBe("/api/csrf-token");
    expect(new Headers(nativeFetch.mock.calls[2][1].headers).get("x-csrf-token")).toBe(
      "rotated-csrf-2",
    );
  });

  it("retries idempotent /api/ GETs once on transient 503, but never retries 404 or /api/auth/me", async () => {
    const nativeFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("restarting", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    const enhanced = createApiFetchEnhancer(nativeFetch, () => ORIGIN);

    const recovered = await enhanced("/api/contracts");
    expect(recovered.status).toBe(200);

    const notFound = await enhanced("/api/contracts/missing");
    expect(notFound.status).toBe(404);

    const authMe = await enhanced("/api/auth/me");
    expect(authMe.status).toBe(503);

    // 2 calls for /api/contracts (503 -> 200), 1 for 404, 1 for /api/auth/me
    expect(nativeFetch).toHaveBeenCalledTimes(4);
  });

  it("never passes a second init argument to navigate Request objects", async () => {
    const nativeFetch = vi.fn().mockResolvedValue(new Response("<html></html>", { status: 200 }));
    const enhanced = createApiFetchEnhancer(nativeFetch, () => ORIGIN);
    const navReq = { url: `${ORIGIN}/dashboard`, mode: "navigate", method: "GET" } as unknown as Request;
    Object.setPrototypeOf(navReq, Request.prototype);

    await enhanced(navReq);

    expect(nativeFetch).toHaveBeenCalledTimes(1);
    expect(nativeFetch.mock.calls[0]).toHaveLength(1);
  });
});
