import { maxCoreControlTransport } from "./maxcoreControlTransport.js";
import { AIUnavailableError } from "../lib/aiSource.js";

export interface SafetyVerdict {
  allowed: boolean;
  severity: string;
  categories: string[];
}

/**
 * Ask MaxCore's content policy about text that is about to be published.
 *
 * This is a gate, so an unreachable or malformed answer is an error, never a
 * pass. Callers hold the post and try again later.
 */
export async function screenContent(text: string, userId?: string): Promise<SafetyVerdict> {
  const value = text.trim();
  if (!value) return { allowed: true, severity: "none", categories: [] };
  const verdict = await maxCoreControlTransport.request<{
    allowed?: unknown;
    severity?: unknown;
    categories?: unknown;
  }>("/api/safety/screen", {
    method: "POST",
    authScope: "generation",
    userId,
    timeoutMs: 20_000,
    body: { text: value.slice(0, 50_000) },
  });
  if (typeof verdict.allowed !== "boolean") {
    throw new AIUnavailableError("content safety check");
  }
  return {
    allowed: verdict.allowed,
    severity: typeof verdict.severity === "string" ? verdict.severity : "unknown",
    categories: Array.isArray(verdict.categories)
      ? verdict.categories.filter((item): item is string => typeof item === "string")
      : [],
  };
}
