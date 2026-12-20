import { getAuthToken, getCsrfTokenFromCookie } from "./queryClient";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);
const RETRYABLE_GATEWAY_STATUSES = new Set([502, 503, 504]);

let installed = false;
let pendingCsrfBootstrap: Promise<string | null> | null = null;

function resolveSameOriginApiPath(
  input: RequestInfo | URL,
  origin: string,
): { pathname: string; isNavigate: boolean } | null {
  if (typeof Request !== "undefined" && input instanceof Request) {
    if (input.mode === "navigate") {
      return { pathname: "", isNavigate: true };
    }
    try {
      const parsed = new URL(input.url, origin);
      if (parsed.origin !== origin) return null;
      return { pathname: parsed.pathname, isNavigate: false };
    } catch {
      return null;
    }
  }

  const raw = input instanceof URL ? input.href : String(input);
  if (!raw || raw.startsWith("blob:") || raw.startsWith("data:")) return null;

  try {
    const parsed = new URL(raw, origin);
    if (parsed.origin !== origin) return null;
    return { pathname: parsed.pathname, isNavigate: false };
  } catch {
    return null;
  }
}

function isBodyReplayable(body: BodyInit | null | undefined): boolean {
  if (body == null) return true;
  if (typeof FormData !== "undefined" && body instanceof FormData) return false;
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) return false;
  return true;
}

export function createApiFetchEnhancer(
  nativeFetch: typeof fetch,
  getOrigin: () => string = () => window.location.origin,
): typeof fetch {
  async function ensureCsrfViaNative(forceRefresh: boolean): Promise<string | null> {
    if (!forceRefresh) {
      const existing = getCsrfTokenFromCookie();
      if (existing) return existing;
    }
    if (pendingCsrfBootstrap) return pendingCsrfBootstrap;

    pendingCsrfBootstrap = (async () => {
      try {
        const res = await nativeFetch("/api/csrf-token", {
          credentials: "include",
          cache: "no-store",
        });
        if (!res.ok) return getCsrfTokenFromCookie();
        const data = (await res.json().catch(() => ({}))) as { csrfToken?: unknown };
        return (
          (typeof data.csrfToken === "string" && data.csrfToken
            ? data.csrfToken
            : null) ?? getCsrfTokenFromCookie()
        );
      } catch {
        return getCsrfTokenFromCookie();
      } finally {
        pendingCsrfBootstrap = null;
      }
    })();

    return pendingCsrfBootstrap;
  }

  return async function enhancedApiFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const origin = getOrigin();
    const resolved = resolveSameOriginApiPath(input, origin);

    // Never touch external origins, static assets, navigation Requests, or /api/csrf-token.
    if (
      !resolved ||
      resolved.isNavigate ||
      !resolved.pathname.startsWith("/api/") ||
      resolved.pathname === "/api/csrf-token"
    ) {
      return init === undefined ? nativeFetch(input) : nativeFetch(input, init);
    }

    const requestObj =
      typeof Request !== "undefined" && input instanceof Request ? input : null;
    const method = (init?.method || requestObj?.method || "GET").toUpperCase();
    const isMutating = !SAFE_METHODS.has(method);

    const headers = new Headers(requestObj ? requestObj.headers : undefined);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers.set(key, value);
      });
    }

    // Attach in-memory JWT fallback unless caller explicitly set Authorization
    // or is calling /api/auth/logout (which manages its own revocation header).
    if (
      !headers.has("authorization") &&
      resolved.pathname !== "/api/auth/logout"
    ) {
      const authToken = getAuthToken();
      if (authToken) {
        headers.set("Authorization", `Bearer ${authToken}`);
      }
    }

    // Ensure CSRF double-submit header on every same-origin /api/ mutation.
    if (isMutating && !headers.has("x-csrf-token")) {
      const csrfToken = await ensureCsrfViaNative(false);
      if (csrfToken) {
        headers.set("x-csrf-token", csrfToken);
      }
    }

    const nextInit: RequestInit = {
      ...init,
      credentials: init?.credentials ?? requestObj?.credentials ?? "include",
      headers,
    };

    const callFetch = () =>
      requestObj ? nativeFetch(requestObj.clone(), nextInit) : nativeFetch(input, nextInit);

    // Idempotent GET/HEAD requests (excluding /api/auth/me which has its own
    // session-probe retry contract) get one quick retry on transient gateway
    // restarts (502/503/504) or transient network blips.
    const canRetryTransientRead =
      (method === "GET" || method === "HEAD") &&
      resolved.pathname !== "/api/auth/me" &&
      !nextInit.signal?.aborted;

    let response: Response;
    try {
      response = await callFetch();
    } catch (err) {
      if (
        canRetryTransientRead &&
        !nextInit.signal?.aborted &&
        err instanceof TypeError
      ) {
        await new Promise((r) => setTimeout(r, 400));
        if (!nextInit.signal?.aborted) {
          return callFetch();
        }
      }
      throw err;
    }

    if (
      canRetryTransientRead &&
      RETRYABLE_GATEWAY_STATUSES.has(response.status) &&
      !nextInit.signal?.aborted
    ) {
      await new Promise((r) => setTimeout(r, 400));
      if (!nextInit.signal?.aborted) {
        return callFetch();
      }
    }

    // Refresh stale CSRF cookie once on a 403 CSRF rejection for replayable mutations.
    if (
      isMutating &&
      response.status === 403 &&
      !requestObj &&
      isBodyReplayable(nextInit.body) &&
      !nextInit.signal?.aborted
    ) {
      const preview = await response.clone().text().catch(() => "");
      if (/csrf/i.test(preview)) {
        const freshToken = await ensureCsrfViaNative(true);
        if (freshToken) {
          headers.set("x-csrf-token", freshToken);
          return nativeFetch(input, nextInit);
        }
      }
    }

    return response;
  };
}

/**
 * Installs the platform-wide same-origin `/api/` fetch enhancer once on `window.fetch`
 * so every page and component — including those calling raw `fetch("/api/...")` —
 * gets consistent credentials, JWT fallback, CSRF bootstrap/retry, and transient
 * read retry.
 */
export function installGlobalApiFetch(): void {
  if (installed || typeof window === "undefined" || typeof window.fetch !== "function") {
    return;
  }
  const nativeFetch = window.fetch.bind(window);
  window.fetch = createApiFetchEnhancer(nativeFetch);
  installed = true;
}
