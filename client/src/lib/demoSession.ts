import { getCsrfTokenFromCookie } from "@/lib/queryClient";

export interface DemoSessionExchange {
  response: Response;
  data: Record<string, unknown>;
}

type Authenticate = <T extends DemoSessionExchange>(
  request: () => Promise<T>,
) => Promise<T>;

async function getRequiredCsrfToken(
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<string> {
  const existingToken = getCsrfTokenFromCookie();
  if (existingToken) return existingToken;

  const response = await fetcher("/api/csrf-token", {
    credentials: "include",
    signal,
  });
  const body: unknown = await response.json().catch(() => null);
  const csrfToken =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as { csrfToken?: unknown }).csrfToken
      : null;
  if (
    !response.ok ||
    typeof csrfToken !== "string" ||
    !csrfToken
  ) {
    throw new Error(
      "Unable to establish the security token required to start the demo. Please retry.",
    );
  }
  return csrfToken;
}

export async function startDemoSession(
  authenticate: Authenticate,
  fetcher: typeof fetch = fetch,
): Promise<DemoSessionExchange> {
  const signal = AbortSignal.timeout(30_000);
  return authenticate(async () => {
    const csrfToken = await getRequiredCsrfToken(fetcher, signal);
    const response = await fetcher("/api/auth/demo", {
      method: "POST",
      credentials: "include",
      signal,
      headers: {
        "Content-Type": "application/json",
        "x-csrf-token": csrfToken,
      },
    });
    const data: unknown = await response.json().catch(() => null);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("The demo returned an invalid response. Please retry.");
    }
    const result = data as Record<string, unknown>;
    if (!response.ok) {
      throw new Error(
        (typeof result.message === "string" && result.message) ||
          (typeof result.error === "string" && result.error) ||
          "The demo account could not be started. Please retry.",
      );
    }
    if (typeof result.id !== "string" || !result.id || result.isDemo !== true) {
      throw new Error("The server did not confirm a demo session. Please retry.");
    }
    return { response, data: result };
  });
}
