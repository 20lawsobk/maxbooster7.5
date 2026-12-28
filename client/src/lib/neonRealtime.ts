import { createRealtimeClient } from "@neon/realtime/client";

let realtimeClient: ReturnType<typeof createRealtimeClient> | undefined;

export function getNeonRealtimeClient() {
  const url = String(import.meta.env.VITE_NEON_REALTIME_URL ?? "").trim();
  if (!url) return undefined;
  realtimeClient ??= createRealtimeClient({ url });
  return realtimeClient;
}
