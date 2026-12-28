import { contentAwarenessService, type ContentAwarenessContext } from "./contentAwarenessService.js";

/** Live public context comes exclusively from Core's context endpoint. */
export interface GenerationEnrichment {
  awarenessBlock: string;
  hasData: boolean;
  receipt: ContentAwarenessContext | null;
}
export async function buildGenerationEnrichment(params: {
  userId: string;
  artistProfileId?: string;
  platforms: string[];
  context?: string;
}): Promise<GenerationEnrichment> {
  const receipt = await contentAwarenessService.getContextForMode(
    "content", params.platforms.length === 1 ? params.platforms[0] : "general",
  );
  const payload = generationAwarenessPayload(receipt, params.context);
  return { awarenessBlock: payload.awareness as string, hasData: receipt !== null, receipt };
}

/** Preserve live provenance and caller direction without overwriting either. */
export function generationAwarenessPayload(
  receipt: ContentAwarenessContext | null,
  callerAwareness?: unknown,
  extraContext?: unknown,
): Record<string, unknown> {
  // A multi-step plan can outlast its snapshot. Later steps then continue
  // without trends instead of failing work that is already half done.
  if (receipt && !isFreshGenerationAwareness(receipt)) receipt = null;
  const live = receipt === null ? "" : receipt.contextString ?? (typeof receipt.awareness === "string"
    ? receipt.awareness : JSON.stringify(receipt.awareness));
  const caller = callerAwareness === undefined ? "" : typeof callerAwareness === "string"
    ? callerAwareness : JSON.stringify(callerAwareness);
  return {
    ...receipt,
    awareness: [live, caller && caller !== live ? caller : ""].filter(Boolean).join("\n"),
    trends_available: receipt !== null,
    ...(extraContext !== undefined ? { extra_context: extraContext } : {}),
  };
}

export function isFreshGenerationAwareness(receipt: ContentAwarenessContext): boolean {
  return typeof receipt.expires_at === "number" && Number.isFinite(receipt.expires_at) &&
    receipt.expires_at * 1000 > Date.now();
}
