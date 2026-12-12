/**
 * Public service addresses derived from the application URL.
 *
 * MaxCore and PDIM run as loopback-only children. The app exposes them to
 * other processes through authenticated proxy routes on its own origin, so
 * their public addresses always follow APP_URL instead of a separate host.
 * In-process callers keep using the loopback ports for latency and safety.
 */

import { loopbackUrl, runtimePorts } from "./ports.js";

/** Return the canonical application origin, or an empty string if unset/invalid. */
export function appPublicOrigin(): string {
  const raw = process.env.APP_URL?.trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return "";
    }
    return url.origin;
  } catch {
    return "";
  }
}

/** Public MaxCore base. Callers append `/api/...` as they do for the local origin. */
export function publicMaxcoreBaseUrl(): string {
  const origin = appPublicOrigin();
  return origin
    ? `${origin}/internal/maxcore`
    : loopbackUrl(runtimePorts.maxcoreApi);
}

/** Public PDIM exec endpoint, authenticated by the private channel token. */
export function publicPdimExecUrl(): string {
  const origin = appPublicOrigin();
  return origin
    ? `${origin}/internal/pdim/api/redis/instances/local/exec`
    : `${loopbackUrl(runtimePorts.localPdim)}/api/redis/instances/local/exec`;
}
