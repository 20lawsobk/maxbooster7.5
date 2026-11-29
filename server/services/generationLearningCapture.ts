import { randomUUID } from "node:crypto";
import { logger } from "../logger.js";
import { userPocketService } from "./userPocketDimensionService.js";

type GenerationModality = "text" | "image" | "audio" | "video";

const generationRoutes: Readonly<Record<string, GenerationModality>> = {
  "/api/content/generate": "text",
  "/api/generate/content": "text",
  "/api/generate/text": "text",
  "/api/platform/social/generate": "text",
  "/api/platform/ads/generate": "text",
  "/api/generate/image": "image",
  "/api/generate/audio": "audio",
  "/api/generate/video": "video",
  "/api/generate/campaign": "text",
  "/api/campaigns": "text",
  "/api/generate-video": "video",
  "/api/video/generate-ai": "video",
  "/api/video/extend": "video",
  "/api/platform/video/generate": "video",
  "/api/platform/daw/generate": "audio",
};

function boundedText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(/bearer\s+\S+/gi, "[redacted]")
    .replace(/(?:api[_-]?key|token|secret|password)\s*[:=]\s*\S+/gi, "[redacted]")
    .replace(/\b(?:ghp_|gho_|sk_(?:live|test)_|sk-)[A-Za-z0-9_-]+/g, "[redacted]")
    .trim();
  return cleaned ? cleaned.slice(0, limit) : undefined;
}

function textFromResponse(response: unknown): string | undefined {
  if (!response || typeof response !== "object" || Array.isArray(response)) return undefined;
  const result = response as Record<string, unknown>;
  const direct = ["text", "content", "script", "caption", "body"]
    .map((key) => boundedText(result[key], 8000))
    .find(Boolean);
  if (direct) return direct;
  if (!Array.isArray(result.outputs)) return undefined;
  return result.outputs
    .map((item) => {
      if (!item || typeof item !== "object") return undefined;
      const output = item as Record<string, unknown>;
      return boundedText(output.content ?? output.text ?? output.caption, 8000);
    })
    .filter((value): value is string => Boolean(value))
    .join("\n\n")
    .slice(0, 8000) || undefined;
}

function outputReference(response: unknown): string | undefined {
  if (!response || typeof response !== "object" || Array.isArray(response)) return undefined;
  const result = response as Record<string, unknown>;
  for (const key of ["job_id", "asset_id", "artifact_id", "id", "url", "filename"]) {
    const value = result[key];
    if (typeof value !== "string" || !value.trim()) continue;
    if (key === "url") {
      try {
        return new URL(value).pathname.slice(0, 500);
      } catch {
        return value.split(/[?#]/, 1)[0].slice(0, 500);
      }
    }
    return value.slice(0, 500);
  }
  return undefined;
}

function endpointPath(endpoint: string): string {
  return endpoint.split("?", 1)[0];
}

function getPlatform(body: Record<string, unknown>): string | undefined {
  if (typeof body.platform === "string") return body.platform.slice(0, 80);
  if (Array.isArray(body.slots)) {
    const slot = body.slots.find(
      (item) => item && typeof item === "object" &&
        typeof (item as Record<string, unknown>).platform === "string",
    ) as Record<string, unknown> | undefined;
    if (slot) return String(slot.platform).slice(0, 80);
  }
  return undefined;
}

function getPrompt(body: Record<string, unknown>): string {
  for (const key of ["prompt", "topic", "idea", "instruction", "intent", "goal"]) {
    const value = boundedText(body[key], 4000);
    if (value) return value;
  }
  return "";
}

export async function captureGenerationResponse<T>(
  userId: string | undefined,
  endpoint: string,
  request: Record<string, unknown>,
  response: T,
): Promise<T> {
  const path = endpointPath(endpoint);
  const modality = generationRoutes[path] ??
    (path === "/api/multimodal/generate" &&
      ["text", "image", "audio", "video"].includes(String(request.outputModality))
      ? String(request.outputModality) as GenerationModality
      : undefined);
  if (!userId || !modality || !response || typeof response !== "object" || Array.isArray(response)) {
    return response;
  }

  const data = response as Record<string, unknown>;
  const suppliedGenerationId =
    (typeof data.maxbooster_generation_id === "string" && data.maxbooster_generation_id) ||
    (typeof data.generation_id === "string" && data.generation_id) ||
    (typeof data.job_id === "string" && data.job_id);
  const generationId =
    suppliedGenerationId && /^[A-Za-z0-9._:-]{1,128}$/.test(suppliedGenerationId)
      ? suppliedGenerationId
      : randomUUID();
  const status = typeof data.status === "string"
    ? data.status.slice(0, 40)
    : typeof data.job_id === "string" ? "pending" : "completed";

  let persistedGenerationId: string | undefined;
  try {
    persistedGenerationId = await userPocketService.recordGeneration(userId, {
      generationId,
      prompt: getPrompt(request),
      type: modality,
      platform: getPlatform(request),
      status,
      outputText: textFromResponse(response),
      outputRef: outputReference(response),
      genre: boundedText(request.genre, 80),
      mood: boundedText(request.mood, 80),
    });
  } catch (error) {
    logger.warn(
      { errorType: error instanceof Error ? error.name : "NonError", endpoint: path },
      "Could not persist generated content to the owner PDIM pocket",
    );
  }

  return persistedGenerationId
    ? { ...data, maxbooster_generation_id: persistedGenerationId } as T
    : response;
}

export async function captureGenerationPoll(
  userId: string | undefined,
  endpoint: string,
  response: unknown,
): Promise<void> {
  if (!userId || !response || typeof response !== "object" || Array.isArray(response)) return;
  const match = endpointPath(endpoint).match(/\/(video|audio)-job\/([A-Za-z0-9_-]{1,128})$/);
  if (!match) return;

  const data = response as Record<string, unknown>;
  if (typeof data.status !== "string") return;
  const status = data.status.toLowerCase();
  if (
    ![
      "done",
      "completed",
      "succeeded",
      "error",
      "failed",
      "cancelled",
      "canceled",
      "timed_out",
      "timeout",
      "expired",
    ].includes(status)
  ) return;

  try {
    await userPocketService.updateGeneration(userId, match[2], {
      status,
      outputText: textFromResponse(response),
      outputRef: outputReference(response),
      completedAt: new Date().toISOString(),
    });
  } catch (error) {
    logger.warn(
      { errorType: error instanceof Error ? error.name : "NonError", endpoint: endpointPath(endpoint) },
      "Could not update completed generation in the owner PDIM pocket",
    );
  }
}
