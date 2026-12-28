import type { Response } from "express";

/**
 * Says what went wrong in terms a customer can use: a wrong request (400), an AI
 * service that is briefly away (503, worth trying again) or our own fault (500).
 * Recognised by name, so it works across separately bundled modules.
 */
export function sendFailure(res: Response, error: unknown): void {
  const failure = (error ?? {}) as { name?: string; status?: number; statusCode?: number; issues?: unknown };
  if (failure.name === "ZodError") {
    res.status(400).json({ error: "Some fields are missing or not valid", details: failure.issues });
    return;
  }
  const status = failure.statusCode ?? failure.status ?? 0;
  if (failure.name === "AIUnavailableError" ||
      (failure.name === "MaxCoreControlError" && (status >= 500 || status === 404))) {
    res.status(503).json({ error: "This feature is briefly unavailable. Please try again in a minute.", code: "AI_UNAVAILABLE" });
    return;
  }
  res.status(500).json({ error: "Failed to process request" });
}
