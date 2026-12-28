import {
  getMaxcoreAdminHeaders,
  getMaxcoreGenerationHeaders,
  getMaxcoreOrigin,
} from "./maxcoreConnector.js";
import { sendThroughRestart } from "../lib/maxcoreRestart.js";

export class MaxCoreControlError extends Error {
  constructor(
    message: string,
    readonly status: number = 503,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "MaxCoreControlError";
  }
}

/** MaxCore answers a wrong request with a list of fields; name them in the log. */
function describeDetail(detail: unknown): string {
  if (Array.isArray(detail)) {
    return detail.slice(0, 5).map((item) => {
      const { loc, msg } = (item ?? {}) as { loc?: unknown; msg?: unknown };
      return `${Array.isArray(loc) ? loc.join(".") : "body"}: ${String(msg ?? "not valid")}`;
    }).join("; ");
  }
  return detail && typeof detail === "object" ? JSON.stringify(detail).slice(0, 300) : String(detail);
}

type FetchTransport = typeof fetch;

export interface MaxCoreControlTransport {
  request<T>(
    endpoint: string,
    options?: {
      method?: "GET" | "POST";
      body?: unknown;
      timeoutMs?: number;
      authScope?: "admin" | "generation";
      userId?: string;
    },
  ): Promise<T>;
}

export function createMaxCoreControlTransport(
  fetchTransport: FetchTransport = fetch,
): MaxCoreControlTransport {
  return {
    async request<T>(
      endpoint: string,
      options: {
        method?: "GET" | "POST";
        body?: unknown;
        timeoutMs?: number;
        authScope?: "admin" | "generation";
        userId?: string;
      } = {},
    ): Promise<T> {
      const origin = getMaxcoreOrigin();
      const authHeaders =
        options.authScope === "generation"
          ? getMaxcoreGenerationHeaders()
          : getMaxcoreAdminHeaders();
      if (!origin || Object.keys(authHeaders).length === 0) {
        throw new MaxCoreControlError(
          "MaxCore control plane is not configured",
        );
      }

      const method = options.method ?? "GET";
      // Every generation call must carry the same validated live receipt, not
      // only calls that happen to go through the HTTP proxy. Service code used
      // to call this transport directly and skip the gate, which made the
      // awareness requirement dependent on the transport a caller picked.
      // The import is lazy because generationAwareness itself uses this
      // transport for the awareness endpoint (that path is not a generation
      // path, so there is no recursion).
      let requestBody = options.body;
      if (
        method === "POST" &&
        requestBody !== undefined &&
        requestBody !== null &&
        typeof requestBody === "object"
      ) {
        const { prepareGenerationAwareness, usesGenerationAwareness } =
          await import("./generationAwareness.js");
        if (usesGenerationAwareness(endpoint)) {
          requestBody = await prepareGenerationAwareness(
            endpoint,
            requestBody as Record<string, unknown>,
          );
        }
      }
      let response: Response;
      try {
        // Work waits for a restart within its own time limit. Status reads fail
        // at once so a page can say what is happening.
        const timeoutMs = options.timeoutMs ?? 60_000;
        response = await sendThroughRestart(() => fetchTransport(`${origin}${endpoint}`, {
          method,
          headers: {
            ...authHeaders,
            "Content-Type": "application/json",
            ...(options.userId
              ? { "X-MaxCore-User-Id": options.userId }
              : {}),
          },
          body:
            method === "POST" && requestBody !== undefined
              ? JSON.stringify(requestBody)
              : undefined,
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "manual",
        }), method === "POST" ? Math.min(timeoutMs, 60_000) : 0);
      } catch (error) {
        throw new MaxCoreControlError(
          `MaxCore control request failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }

      const contentType = response.headers.get("content-type") ?? "";
      let data: unknown;
      try {
        data = contentType.includes("json")
          ? await response.json()
          : await response.text();
      } catch {
        throw new MaxCoreControlError(
          `MaxCore returned an unreadable response for ${endpoint}`,
          502,
        );
      }

      if (!response.ok) {
        const upstreamMessage =
          data && typeof data === "object" && "detail" in data
            ? describeDetail((data as { detail: unknown }).detail)
            : `HTTP ${response.status}`;
        throw new MaxCoreControlError(
          `MaxCore rejected ${endpoint}: ${upstreamMessage}`,
          response.status >= 400 && response.status < 600
            ? response.status
            : 502,
          data,
        );
      }
      if (!contentType.includes("json") || !data || typeof data !== "object") {
        throw new MaxCoreControlError(
          `MaxCore returned a non-JSON contract for ${endpoint}`,
          502,
        );
      }
      return data as T;
    },
  };
}

export const maxCoreControlTransport = createMaxCoreControlTransport();