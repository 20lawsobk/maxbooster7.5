import { createHash, randomUUID } from "node:crypto";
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
  if (value.length >= 128 && /^[A-Za-z0-9+/]+={0,2}$/.test(value.trim())) return undefined;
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

function getPrompt(body: Record<string, unknown>, depth = 0): string {
  if (depth > metadataContract.account_request.max_depth) return "";
  for (const key of [
    "prompt", "user_prompt", "prompt_text", "topic", "idea", "instruction", "intent", "goal", "text",
    "payload",
  ]) {
    const value = boundedText(body[key], 4000);
    if (value) return value;
  }
  for (const key of ["input", "request", "request_data"]) {
    const nested = body[key];
    if (typeof nested === "string") {
      const value = boundedText(nested, 4000);
      if (value) return value;
    } else if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const value = getPrompt(nested as Record<string, unknown>, depth + 1);
      if (value) return value;
    }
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
const TERMINAL_GENERATION_STATUSES = new Set([
  "ok", "success", "done", "completed", "succeeded",
  "error", "failure", "failed", "cancelled", "canceled",
  "timed_out", "timeout", "expired",
]);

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

export function pendingGenerationJobId(response: unknown): string | undefined {
  if (!response || typeof response !== "object" || Array.isArray(response)) return undefined;
  const data = response as Record<string, unknown>;
  const jobId = data.job_id;
  if (typeof jobId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(jobId)) return undefined;
  const status = typeof data.status === "string" ? data.status.toLowerCase() : "";
  return status && TERMINAL_GENERATION_STATUSES.has(status) ? undefined : jobId;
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
  const routeDomain =
    (metadataContract.route_domains as Record<string, string>)[path] ?? "general";
  if (hasSocialContext && hasMusicContext) return "cross_domain";
  if (routeDomain === "music_industry") return "music_industry";
  if (routeDomain === "social_media" && hasMusicContext) return "cross_domain";
  if (hasSocialContext) return "social_media";
  if (hasMusicContext) return "music_career";
  return routeDomain;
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

function accountGenerationId(
  userId: string,
  path: string,
  request: Record<string, unknown>,
): string {
  const suppliedId = [
    request.idempotency_key,
    request.request_id,
    request.requestId,
    request.generation_id,
    request.generationId,
    request.id,
  ].find((value) => typeof value === "string" && value.trim().length > 0);
  if (typeof suppliedId !== "string" || suppliedId.length > 128) return randomUUID();
  const digest = createHash("sha256")
    .update(userId)
    .update("\0")
    .update(path)
    .update("\0")
    .update(suppliedId.trim())
    .digest("hex")
    .slice(0, 48);
  return `gen_${digest}`;
}

function generationStatus(response: Record<string, unknown>): string {
  if (typeof response.status === "string") {
    const status = response.status.slice(0, 40);
    switch (status.toLowerCase()) {
      case "ok":
      case "success":
      case "done":
        return "completed";
      case "error":
      case "failure":
        return "failed";
      default:
        return status;
    }
  }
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
  if (path === "/api/multimodal/generate") {
    const constraints = request.constraints;
    if (
      constraints &&
      typeof constraints === "object" &&
      !Array.isArray(constraints)
    ) {
      const outputModality =
        (constraints as Record<string, unknown>).outputModality ??
        (constraints as Record<string, unknown>).output_modality;
      if (isOutputModality(outputModality)) return outputModality;
    }
    if (isOutputModality(request.outputModality)) return request.outputModality;
    return generationRoutes[path];
  }
  return generationRoutes[path];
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

  const generationId = accountGenerationId(userId, path, request);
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
  failure:
    | "capacity_unavailable"
    | "maxcore_rejected_request"
    | "maxcore_generation_unavailable"
    | "generation_capture_failed",
): Promise<void> {
  if (!userId) return;
  await userPocketService.updateGeneration(userId, generationId, {
    status: "failed",
    failure,
    completedAt: new Date().toISOString(),
  });
}

/**
 * Use for trusted internal generators that cannot use MaxCoreAIClient.generate
 * directly. It preserves account-first persistence, shared admission, metadata
 * headers supplied by the caller, and response/failure capture.
 */
export async function runAccountOwnedGeneration<T>(
  userId: string,
  endpoint: string,
  request: Record<string, unknown>,
  dispatch: (intake: GenerationIntake) => Promise<T>,
): Promise<T> {
  const intake = await beginGenerationRequest(userId, endpoint, request);
  if (!intake) {
    throw new Error(`Generation route is missing from the shared metadata contract: ${endpoint}`);
  }

  const { MaxCoreAIClient } = await import("./maxcoreClient.js");
  const release = await MaxCoreAIClient.acquireGenerationAdmission(userId);
  if (!release) {
    await failGenerationRequest(userId, intake.generationId, "capacity_unavailable");
    throw new Error("MaxCore generation capacity is temporarily unavailable");
  }

  let dispatched = false;
  let retainedForJob = false;
  const markFailed = async (
    failure:
      | "maxcore_rejected_request"
      | "maxcore_generation_unavailable"
      | "generation_capture_failed",
  ) => {
    try {
      await failGenerationRequest(userId, intake.generationId, failure);
    } catch (error) {
      logger.error(
        { errorType: error instanceof Error ? error.name : "NonError", endpoint },
        "Could not update the account-owned generation status",
      );
    }
  };

  try {
    const response = await dispatch(intake);
    dispatched = true;
    try {
      const captured = await captureGenerationResponse(
        userId,
        endpoint,
        request,
        response,
        intake,
      );
      const jobId = pendingGenerationJobId(response);
      if (jobId) {
        retainedForJob = MaxCoreAIClient.retainGenerationJob(
          userId,
          jobId,
          release,
        );
      }
      return captured;
    } catch (error) {
      await markFailed("generation_capture_failed");
      throw error;
    }
  } catch (error) {
    if (!dispatched) {
      const isRejected = error instanceof Error && /HTTP 4\d\d/.test(error.message);
      await markFailed(
        isRejected ? "maxcore_rejected_request" : "maxcore_generation_unavailable",
      );
    }
    throw error;
  } finally {
    if (!retainedForJob) release();
  }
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
      "ok",
      "success",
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
  try {
    const { MaxCoreAIClient } = await import("./maxcoreClient.js");
    MaxCoreAIClient.releaseGenerationJob(userId, match[2]);
  } catch (error) {
    logger.warn(
      { errorType: error instanceof Error ? error.name : "NonError", endpoint: endpointPath(endpoint) },
      "Could not release the completed generation admission lease",
    );
  }
}
