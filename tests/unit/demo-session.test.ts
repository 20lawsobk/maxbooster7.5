import { describe, expect, it, vi } from "vitest";

vi.mock("../../client/src/lib/queryClient", () => ({
  getCsrfTokenFromCookie: () => null,
}));

import { startDemoSession } from "../../client/src/lib/demoSession";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

describe("public live-demo session bootstrap", () => {
  it("creates a CSRF-protected demo session and accepts only the demo identity", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ csrfToken: "csrf-for-test" }))
      .mockResolvedValueOnce(json({ id: "shared-demo", isDemo: true }));
    const authenticate = async <T,>(request: () => Promise<T>) => request();

    const result = await startDemoSession(authenticate, fetcher as typeof fetch);

    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "/api/csrf-token",
      "/api/auth/demo",
    ]);
    expect(fetcher.mock.calls[1][1]).toMatchObject({
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "x-csrf-token": "csrf-for-test",
      },
    });
    expect(result.data).toEqual({ id: "shared-demo", isDemo: true });
  });

  it("fails clearly when session setup fails and does not claim a demo session", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ csrfToken: "csrf-for-test" }))
      .mockResolvedValueOnce(json({ message: "Demo login failed" }, 500));
    const authenticate = async <T,>(request: () => Promise<T>) => request();

    await expect(
      startDemoSession(authenticate, fetcher as typeof fetch),
    ).rejects.toThrow("Demo login failed");
  });

  it("does not continue when authoritative session verification rejects", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ csrfToken: "csrf-for-test" }))
      .mockResolvedValueOnce(json({ id: "shared-demo", isDemo: true }));
    const authenticate = async <T,>(request: () => Promise<T>) => {
      await request();
      throw new Error("The active session could not be verified");
    };

    await expect(
      startDemoSession(authenticate, fetcher as typeof fetch),
    ).rejects.toThrow("active session could not be verified");
  });
});
