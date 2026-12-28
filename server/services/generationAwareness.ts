import type {
  AwarenessMode,
  UnifiedAwarenessReceipt,
} from "./awarenessContext.js";
import { maxCoreControlTransport } from "./maxcoreControlTransport.js";
import { logger } from "../logger.js";
import metadataContract from "../../external/maxcore/artifacts/ai-training-server/ai_model/generation/metadata_contract.json";

const generationModes = metadataContract.route_awareness_modes as Readonly<
  Record<string, AwarenessMode>
>;

export function usesGenerationAwareness(endpoint: string): boolean {
  return Object.hasOwn(generationModes, endpoint.split("?")[0]);
}

/**
 * Attach MaxCore's current trend report when there is one.
 *
 * Trends make a result more timely; they are not needed to make one. Without a
 * fresh report the request goes out unchanged, so an outage at the trend search
 * never stops a post, song or video. Nothing old or invented takes its place,
 * and MaxCore answers with `trends_used: false`.
 */
export async function prepareGenerationAwareness(
  endpoint: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const mode = generationModes[endpoint.split("?")[0]];
  if (!mode) return body;
  let receipt: UnifiedAwarenessReceipt;
  try {
    receipt = await maxCoreControlTransport.request<UnifiedAwarenessReceipt>(
      "/api/awareness/unified/context", {
        method: "POST", authScope: "generation", timeoutMs: 5_000,
        body: {
          modality: mode,
          platform: typeof body.platform === "string" ? body.platform : undefined,
          // Trusted server-to-server call: the receipt is never returned to a
          // public user, so the admin's connected-account context may enrich it.
          include_connected_context: true,
        },
      },
    );
  } catch (cause) {
    return withoutTrends(body, endpoint, cause);
  }
  const context = typeof receipt?.awareness === "string"
    ? receipt.awareness
    : receipt?.awareness && typeof receipt.awareness === "object"
      ? receipt.awareness.contextString
      : undefined;
  if (!receipt || receipt.ready === false ||
      typeof receipt.snapshot_id !== "string" || !receipt.snapshot_id.trim() ||
      typeof context !== "string" || !context.trim() ||
      typeof receipt.expires_at !== "number" ||
      !Number.isFinite(receipt.expires_at) || receipt.expires_at * 1000 <= Date.now()) {
    return withoutTrends(body, endpoint);
  }
  return {
    ...body,
    awareness: {
      ...receipt,
      // Keep caller material separate from the authoritative public receipt.
      ...(body.awareness !== undefined ? { caller_context: body.awareness } : {}),
    },
  };
}

let lastNoticeAt = 0;

function withoutTrends(
  body: Record<string, unknown>, endpoint: string, cause?: unknown,
): Record<string, unknown> {
  // One line per five minutes: an outage affects every request in the same way.
  if (Date.now() - lastNoticeAt > 300_000) {
    lastNoticeAt = Date.now();
    logger.warn(
      { endpoint: endpoint.split("?")[0], reason: cause instanceof Error ? cause.message : "not ready" },
      "[GenerationAwareness] No current trend report; creating without trends",
    );
  }
  return body;
}
