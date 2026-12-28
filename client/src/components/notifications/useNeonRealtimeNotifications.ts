import { useEffect, useState } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type {
  MaterializedLiveQuerySubscription,
  SealedLiveQuery,
} from "@neon/realtime/client";
import { getNeonRealtimeClient } from "@/lib/neonRealtime";
import type { Notification } from "./types";

const NOTIFICATIONS_QUERY_KEY = ["/api/notifications"];
const SEALED_QUERY_REFRESH_MARGIN_MS = 10_000;
const RETRY_DELAY_MS = 15_000;
type RealtimeNotification = Omit<Notification, "createdAt"> & {
  createdAt: string | Date | null;
};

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
      | MaterializedLiveQuerySubscription<RealtimeNotification>
      | undefined;

    const getSealedQuery = async (): Promise<SealedLiveQuery<RealtimeNotification>> => {
      const response = await fetch("/api/notifications/live", {
        credentials: "include",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        throw new Error(`Notification live-query request failed (${response.status}).`);
      }
      return (await response.json()) as SealedLiveQuery<RealtimeNotification>;
    };

    const scheduleRenewal = (sealed: SealedLiveQuery<RealtimeNotification>) => {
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
            if (snapshot.data) {
              const notifications = snapshot.data.map((notification) => ({
                ...notification,
                createdAt:
                  notification.createdAt instanceof Date
                    ? notification.createdAt.toISOString()
                    : notification.createdAt,
              }));
              queryClient.setQueryData<Notification[]>(
                NOTIFICATIONS_QUERY_KEY,
                notifications as Notification[],
              );
            }
            void queryClient.invalidateQueries({
              queryKey: ["/api/notifications/unread-count"],
            });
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
