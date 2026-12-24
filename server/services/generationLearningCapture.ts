import { randomUUID } from "node:crypto";
import { logger } from "../logger.js";
import { userPocketService } from "./userPocketDimensionService.js";
import {
  isOutputModality,
  type OutputModality,
} from "@shared/types/multimodalGeneration.js";
import metadataContract from "../../external/maxcore/artifacts/ai-training-server/ai_model/generation/metadata_contract.json";

const generationRoutes = metadataContract.route_modalities as Readonly<
  Record<string, OutputModality>
>;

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

const REQUEST_FIELDS = new Set(metadataContract.account_request.fields);
const PRIVATE_OR_BULKY_KEY = new RegExp(
  metadataContract.account_request.private_key_pattern,
  "i",
);
const DOMAIN_SET = new Set(metadataContract.domains);
const SOCIAL_PLATFORMS = new Set(
  metadataContract.social_platforms.map((platform) => platform.toLowerCase()),
);
const MUSIC_SIGNAL_FIELDS = metadataContract.music_signal_fields;
const ALL_INTENTS = new Set(Object.values(metadataContract.intents).flat());

export interface GenerationMetadataEnvelope {
  schema_version: number;
  request_id: string;
  domain: string;
  intent: string;
  modality: OutputModality;
  endpoint: string;
}

export interface GenerationIntake {
  generationId: string;
  metadata: GenerationMetadataEnvelope;
}

function safeRequestValue(
  value: unknown,
  budget: { remaining: number },
  depth = 0,
): unknown {
  if (budget.remaining <= 0 || depth > metadataContract.account_request.max_depth) return undefined;
  if (typeof value === "string") {
    const safe = boundedText(
      value,
      Math.min(metadataContract.account_request.max_string_bytes, budget.remaining),
    );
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
    for (const item of value.slice(0, metadataContract.account_request.max_array_items)) {
      const safe = safeRequestValue(item, budget, depth + 1);
      if (safe !== undefined) result.push(safe);
      if (budget.remaining <= 0) break;
    }
    return result;
  }
  if (!value || typeof value !== "object") return undefined;

  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)
    .slice(0, metadataContract.account_request.max_object_entries)) {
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
  const safe = safeRequestValue(selected, {
    remaining: metadataContract.account_request.value_budget_bytes,
  });
  if (!safe || typeof safe !== "object" || Array.isArray(safe)) return {};
  if (Buffer.byteLength(JSON.stringify(safe)) > metadataContract.account_request.max_serialized_bytes) {
    throw new RangeError("Generation request record exceeds its account storage limit");
  }
  return safe as Record<string, unknown>;
}

function normalizedDomain(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  const alias = (metadataContract.domain_aliases as Record<string, string>)[normalized];
  const candidate = alias ?? normalized.replace(/ /g, "_");
  return DOMAIN_SET.has(candidate) ? candidate : undefined;
}

function requestDomain(path: string, request: Record<string, unknown>): string {
  for (const field of ["generation_domain", "domain", "industry_domain", "industry"]) {
    const explicit = normalizedDomain(request[field]);
    if (explicit) return explicit;
  }
  const platforms = Array.isArray(request.platforms)
    ? request.platforms
    : [request.platform];
  const hasSocialContext = platforms.some(
    (platform) => typeof platform === "string" &&
      SOCIAL_PLATFORMS.has(platform.trim().toLowerCase()),
  );
  const hasMusicContext = MUSIC_SIGNAL_FIELDS.some((field) => {
    const value = request[field];
    return value !== undefined && value !== null && value !== "" &&
      (!Array.isArray(value) || value.length > 0);
  });
  if (hasSocialContext && hasMusicContext) return "cross_domain";
  if (hasSocialContext) return "social_media";
  if (hasMusicContext) return "music_career";
  return (metadataContract.route_domains as Record<string, string>)[path] ?? "general";
}

function requestIntent(path: string, domain: string, request: Record<string, unknown>): string {
  const explicit = request.intent_category ?? request.request_intent;
  const domainIntents = (metadataContract.intents as Record<string, string[]>)[domain] ?? [];
  if (typeof explicit === "string" && ALL_INTENTS.has(explicit)) {
    return domainIntents.includes(explicit) ? explicit : metadataContract.default_intent;
  }
  const routeIntent = (metadataContract.route_intents as Record<string, string>)[path];
  return routeIntent && domainIntents.includes(routeIntent)
    ? routeIntent
    : metadataContract.default_intent;
}

function generationMetadata(
  path: string,
  request: Record<string, unknown>,
  modality: OutputModality,
  generationId: string,
): GenerationMetadataEnvelope {
  const domain = requestDomain(path, request);
  return {
    schema_version: metadataContract.schema_version,
    request_id: generationId,
    domain,
    intent: requestIntent(path, domain, request),
    modality,
    endpoint: path,
  };
}

function generationStatus(response: Record<string, unknown>): string {
  if (typeof response.status === "string") return response.status.slice(0, 40);
  return typeof response.job_id === "string" ? "pending" : "completed";
}

function accountFields(
  request: Record<string, unknown>,
  response?: Record<string, unknown>,
  metadata?: GenerationMetadataEnvelope,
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
    ...(metadata ? { metadata } : {}),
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
): Promise<GenerationIntake | undefined> {
  const path = endpointPath(endpoint);
  const modality = modalityFor(path, request);
  if (!userId || !modality) return undefined;

  const generationId = randomUUID();
  const metadata = generationMetadata(path, request, modality, generationId);
  const storedId = await userPocketService.recordGeneration(userId, {
    generationId,
    ...accountFields(request, undefined, metadata),
    type: modality,
  });
  if (typeof storedId !== "string" || storedId !== generationId) {
    throw new Error("Generation account record did not preserve its request identifier");
  }
  return {
    generationId,
    metadata,
  };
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
  accountIntake?: GenerationIntake,
): Promise<T> {
  const path = endpointPath(endpoint);
  const modality = modalityFor(path, request);
  if (!userId || !modality || !response || typeof response !== "object" || Array.isArray(response)) {
    return response;
  }

  const data = response as Record<string, unknown>;
  if (accountIntake) {
    const fields = accountFields(request, data, accountIntake.metadata);
    const updated = await userPocketService.updateGeneration(
      userId,
      accountIntake.generationId,
      fields,
    );
    if (!updated) {
      await userPocketService.recordGeneration(userId, {
        generationId: accountIntake.generationId,
        ...fields,
        type: modality,
      });
    }
    return { ...data, maxbooster_generation_id: accountIntake.generationId } as T;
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
