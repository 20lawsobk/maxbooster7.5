import { randomUUID } from "node:crypto";
import { logger } from "../logger.js";
import { userPocketService } from "./userPocketDimensionService.js";
import {
  isOutputModality,
  type OutputModality,
} from "@shared/types/multimodalGeneration.js";

const generationRoutes: Readonly<Record<string, OutputModality>> = {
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

const REQUEST_FIELDS = new Set([
  "prompt", "topic", "idea", "description", "instruction", "intent", "goal",
  "tone", "genre", "mood", "platform", "platforms", "artistProfileId",
  "artist_name", "targetAudience", "direction", "content_themes", "constraints",
  "style", "negative_prompt", "duration", "bpm", "key", "target_bpm",
  "target_key", "format", "outputModality", "seed", "awareness",
]);
const PRIVATE_OR_BULKY_KEY =
  /(?:authorization|api[_-]?key|token|secret|password|owner|user[_-]?id|base64|audio[_-]?data|image[_-]?data|signed[_-]?url|cookie)/i;

function safeRequestValue(
  value: unknown,
  budget: { remaining: number },
  depth = 0,
): unknown {
  if (budget.remaining <= 0 || depth > 4) return undefined;
  if (typeof value === "string") {
    const safe = boundedText(value, Math.min(1_000, budget.remaining));
    if (!safe) return undefined;
    budget.remaining -= Buffer.byteLength(safe);
    return safe;
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    budget.remaining -= 16;
    return value;
  }
  if (Array.isArray(value)) {
    const result: unknown[] = [];
    for (const item of value.slice(0, 24)) {
      const safe = safeRequestValue(item, budget, depth + 1);
      if (safe !== undefined) result.push(safe);
      if (budget.remaining <= 0) break;
    }
    return result;
  }
  if (!value || typeof value !== "object") return undefined;

  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
    if (PRIVATE_OR_BULKY_KEY.test(key) || key.length > 80) continue;
    const safe = safeRequestValue(item, budget, depth + 1);
    if (safe !== undefined) result[key] = safe;
    if (budget.remaining <= 0) break;
  }
  return result;
}

function accountRequest(request: Record<string, unknown>): Record<string, unknown> {
  const selected = Object.fromEntries(
    Object.entries(request).filter(([key]) => REQUEST_FIELDS.has(key)),
  );
  const safe = safeRequestValue(selected, { remaining: 2_500 });
  if (!safe || typeof safe !== "object" || Array.isArray(safe)) return {};
  if (Buffer.byteLength(JSON.stringify(safe)) > 4_096) {
    throw new RangeError("Generation request record exceeds its account storage limit");
  }
  return safe as Record<string, unknown>;
}

function generationStatus(response: Record<string, unknown>): string {
  if (typeof response.status === "string") return response.status.slice(0, 40);
  return typeof response.job_id === "string" ? "pending" : "completed";
}

function accountFields(
  request: Record<string, unknown>,
  response?: Record<string, unknown>,
) {
  return {
    prompt: getPrompt(request),
    request: accountRequest(request),
    platform: getPlatform(request),
    outputText: response ? textFromResponse(response) : undefined,
    outputRef: response ? outputReference(response) : undefined,
    status: response ? generationStatus(response) : "queued",
    genre: boundedText(request.genre, 80),
    mood: boundedText(request.mood, 80),
  };
}

function modalityFor(
  path: string,
  request: Record<string, unknown>,
): OutputModality | undefined {
  if (generationRoutes[path]) return generationRoutes[path];
  if (path !== "/api/multimodal/generate") return undefined;
  if (isOutputModality(request.outputModality)) return request.outputModality;
  const constraints = request.constraints;
  if (
    constraints &&
    typeof constraints === "object" &&
    !Array.isArray(constraints) &&
    isOutputModality((constraints as Record<string, unknown>).outputModality)
  ) {
    return (constraints as Record<string, unknown>).outputModality as OutputModality;
  }
  return undefined;
}

/** Persist user-owned request metadata before any MaxCore work is dispatched. */
export async function beginGenerationRequest(
  userId: string | undefined,
  endpoint: string,
  request: Record<string, unknown>,
): Promise<string | undefined> {
  const path = endpointPath(endpoint);
  const modality = modalityFor(path, request);
  if (!userId || !modality) return undefined;

  const generationId = randomUUID();
  return await userPocketService.recordGeneration(userId, {
    generationId,
    ...accountFields(request),
    type: modality,
  });
}

/** Update an account-owned request when admission or MaxCore work fails. */
export async function failGenerationRequest(
  userId: string | undefined,
  generationId: string,
  failure: "capacity_unavailable" | "maxcore_rejected_request" | "maxcore_generation_unavailable",
): Promise<void> {
  if (!userId) return;
  await userPocketService.updateGeneration(userId, generationId, {
    status: "failed",
    failure,
    completedAt: new Date().toISOString(),
  });
}

export async function captureGenerationResponse<T>(
  userId: string | undefined,
  endpoint: string,
  request: Record<string, unknown>,
  response: T,
  accountGenerationId?: string,
): Promise<T> {
  const path = endpointPath(endpoint);
  const modality = modalityFor(path, request);
  if (!userId || !modality || !response || typeof response !== "object" || Array.isArray(response)) {
    return response;
  }

  const data = response as Record<string, unknown>;
  if (accountGenerationId) {
    const fields = accountFields(request, data);
    const updated = await userPocketService.updateGeneration(
      userId,
      accountGenerationId,
      fields,
    );
    if (!updated) {
      await userPocketService.recordGeneration(userId, {
        generationId: accountGenerationId,
        ...fields,
        type: modality,
      });
    }
    return { ...data, maxbooster_generation_id: accountGenerationId } as T;
  }

  const suppliedGenerationId =
    (typeof data.maxbooster_generation_id === "string" && data.maxbooster_generation_id) ||
    (typeof data.generation_id === "string" && data.generation_id) ||
    (typeof data.job_id === "string" && data.job_id);
  const generationId =
    suppliedGenerationId && /^[A-Za-z0-9._:-]{1,128}$/.test(suppliedGenerationId)
      ? suppliedGenerationId
      : randomUUID();
  let persistedGenerationId: string | undefined;
  try {
    persistedGenerationId = await userPocketService.recordGeneration(userId, {
      generationId,
      ...accountFields(request, data),
      type: modality,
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
    const updates = {
      status,
      outputText: textFromResponse(response),
      outputRef: outputReference(response),
      completedAt: new Date().toISOString(),
    };
    const updated = await userPocketService.updateGenerationByOutputRef(
      userId,
      match[2],
      updates,
    );
    if (!updated) await userPocketService.updateGeneration(userId, match[2], updates);
  } catch (error) {
    logger.warn(
      { errorType: error instanceof Error ? error.name : "NonError", endpoint: endpointPath(endpoint) },
      "Could not update completed generation in the owner PDIM pocket",
    );
  }
}
