import { useEffect, useState } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type {
  MaterializedLiveQuerySubscription,
  SealedLiveQuery,
} from "@neon/realtime/client";
import { getNeonRealtimeClient } from "@/lib/neonRealtime";

// The server's own answer carries each item's category, priority and button, which
// the live rows do not. So a live change reloads these lists instead of copying rows.
const NOTIFICATION_LISTS = ["/api/notifications", "/api/notifications/unread-count"];
const SEALED_QUERY_REFRESH_MARGIN_MS = 10_000;
const RETRY_DELAY_MS = 15_000;

export function useNeonRealtimeNotifications(
  userId: string | undefined,
  queryClient: QueryClient,
): boolean {
  const [isLive, setIsLive] = useState(false);

  useEffect(() => {
    const realtime = getNeonRealtimeClient();
    if (!userId || !realtime) {
      setIsLive(false);
      return;
    }
    setIsLive(false);

    let stopped = false;
    let retryScheduled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let subscription:
      | MaterializedLiveQuerySubscription<Record<string, unknown>>
      | undefined;

    const getSealedQuery = async (): Promise<SealedLiveQuery<Record<string, unknown>>> => {
      const response = await fetch("/api/notifications/live", {
        method: "GET",
        credentials: "include",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        throw new Error(`Notification live-query request failed (${response.status}).`);
      }
      return (await response.json()) as SealedLiveQuery<Record<string, unknown>>;
    };

    const scheduleRenewal = (sealed: SealedLiveQuery<Record<string, unknown>>) => {
      clearTimeout(timer);
      const delay = Math.max(0, sealed.expiresAt - Date.now() - SEALED_QUERY_REFRESH_MARGIN_MS);
      timer = setTimeout(() => void renew(), delay);
    };

    const scheduleRestart = () => {
      if (stopped || retryScheduled) return;
      retryScheduled = true;
      clearTimeout(timer);
      const previous = subscription;
      subscription = undefined;
      previous?.unsubscribe();
      timer = setTimeout(() => {
        retryScheduled = false;
        void start();
      }, RETRY_DELAY_MS);
    };

    const renew = async () => {
      const current = subscription;
      if (stopped || !current) return;
      try {
        const sealed = await getSealedQuery();
        if (stopped || subscription !== current) return;
        await current.renew(sealed);
        scheduleRenewal(sealed);
      } catch {
        setIsLive(false);
        scheduleRestart();
      }
    };

    const start = async () => {
      if (stopped || subscription) return;
      try {
        const sealed = await getSealedQuery();
        if (stopped) return;
        const current = realtime.subscribe(sealed);
        subscription = current;
        current.onChange((snapshot) => {
          if (stopped) return;
          if (snapshot.status === "live") {
            setIsLive(true);
            for (const list of NOTIFICATION_LISTS) {
              void queryClient.invalidateQueries({ queryKey: [list] });
            }
          } else {
            setIsLive(false);
            if (snapshot.status === "error") scheduleRestart();
          }
        });
        scheduleRenewal(sealed);
      } catch {
        setIsLive(false);
        scheduleRestart();
      }
    };

    void start();
    return () => {
      stopped = true;
      clearTimeout(timer);
      subscription?.unsubscribe();
    };
  }, [userId, queryClient]);

  return isLive;
}
