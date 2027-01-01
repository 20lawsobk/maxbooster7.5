import { apiRequest, getAuthToken, getCsrfTokenFromCookie } from "@/lib/queryClient";

/**
 * Calls to MaxCore's creative studio through Max Booster's signed-in proxy:
 * recordings of the artist's own (taken apart, a band under them, played on,
 * covered, their chords) and finished films (checked for the machine's mark,
 * handed to another editor, shared for review).
 */

export type StudioResult = Record<string, unknown>;

const DONE = new Set(["done", "completed"]);
const FAILED = new Set(["error", "failed", "cancelled", "canceled", "timed_out", "timeout", "not_found"]);

/** MaxCore's own files are served to the browser through the media proxy. */
export function mediaLink(url: unknown): string | null {
  if (typeof url !== "string" || !url) return null;
  if (url.startsWith("/uploads/")) return `/api/maxcore-media${url}`;
  return /^\/(?!\/)/.test(url) ? url : null;
}

async function readJson(response: Response): Promise<StudioResult> {
  const body: unknown = await response.json().catch(() => ({}));
  return body && typeof body === "object" && !Array.isArray(body) ? (body as StudioResult) : {};
}

function reason(body: StudioResult, fallback: string): string {
  for (const key of ["detail", "error", "message"]) {
    const value = body[key];
    if (typeof value === "string" && value) return value;
  }
  return fallback;
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("Cancelled", "AbortError")); }, { once: true });
});

/**
 * Ask for something, and when MaxCore answers with a background job, wait for
 * it (a job's status is read every two seconds, for at most ten minutes).
 */
export async function askStudio(
  method: "GET" | "POST",
  endpoint: string,
  body?: StudioResult,
  options: { signal?: AbortSignal; onWaiting?: (seconds: number) => void } = {},
): Promise<StudioResult> {
  const response = await apiRequest(method, endpoint, body, { signal: options.signal, maxRetries: 0, timeout: 120_000 });
  const first = await readJson(response);
  if (!response.ok) throw new Error(reason(first, `The studio could not do that (${response.status})`));
  const jobId = first.job_id;
  if (typeof jobId !== "string" || !jobId || DONE.has(String(first.status)) || !("poll_url" in first || first.status === "processing")) {
    return first;
  }
  const started = Date.now();
  while (Date.now() - started < 600_000) {
    await sleep(2_000, options.signal);
    const poll = await fetch(`/api/video-job/${encodeURIComponent(jobId)}`, { credentials: "include", signal: options.signal });
    const state = await readJson(poll);
    if ([401, 403, 404, 410].includes(poll.status)) throw new Error(reason(state, "That job is no longer available"));
    if (FAILED.has(String(state.status))) throw new Error(reason(state, "The studio could not finish it"));
    if (DONE.has(String(state.status))) return state;
    options.onWaiting?.(Math.round((Date.now() - started) / 1000));
  }
  throw new Error("The studio is still working on it; try again in a while.");
}

/** A recording of the artist's own, kept by MaxCore for the recording tools. */
export async function uploadRecording(file: File, signal?: AbortSignal): Promise<string> {
  if (!file.type.startsWith("audio/")) throw new Error("Choose an audio file");
  if (file.size > 100 * 1024 * 1024) throw new Error("Recordings must be no larger than 100 MB");
  let csrf = getCsrfTokenFromCookie();
  if (!csrf) {
    const fresh = await readJson(await fetch("/api/csrf-token", { credentials: "include", signal }));
    csrf = typeof fresh.csrfToken === "string" ? fresh.csrfToken : "";
  }
  const auth = getAuthToken();
  const response = await fetch("/api/audio/upload", {
    method: "POST",
    credentials: "include",
    signal,
    headers: { "Content-Type": file.type, ...(csrf ? { "x-csrf-token": csrf } : {}),
      ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: file,
  });
  const body = await readJson(response);
  const path = body.url ?? body.path;
  if (!response.ok || typeof path !== "string" || !path.startsWith("/uploads/")) {
    throw new Error(reason(body, "The recording could not be uploaded"));
  }
  return path;
}

/** The review address a guest can open, on this site. */
export function reviewLink(made: StudioResult): string | null {
  const url = made.review_url;
  return typeof url === "string" && url.startsWith("/api/video/review/") ? `${window.location.origin}${url}` : null;
}
