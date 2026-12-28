import { createRealtime, rawSql, type SealedLiveQuery } from "@neon/realtime/server";
import { selectApplicationDatabaseUrl } from "../config/databaseTarget.js";

export interface LiveNotificationRow {
  id: string;
  userId: string;
  type: string;
  title: string;
  message: string | null;
  isRead: boolean | null;
  actionUrl: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string | Date | null;
}

export async function sealNotificationsForUser(
  userId: string,
): Promise<SealedLiveQuery<LiveNotificationRow>> {
  if (!userId.trim()) throw new Error("A verified user id is required.");

  const secret = process.env.NEON_REALTIME_SECRET?.trim();
  const realtimeUrl = process.env.NEON_REALTIME_URL?.trim();
  const databaseUrl = selectApplicationDatabaseUrl(process.env);
  if (!secret || !realtimeUrl || !databaseUrl) {
    throw new Error("Neon Realtime is not configured for the selected database.");
  }

  let databaseName: string;
  try {
    databaseName = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
  } catch {
    throw new Error("The selected Neon database URL is invalid.");
  }
  if (!databaseName) throw new Error("The selected Neon database name is missing.");

  const realtime = createRealtime({ secret, db: databaseName });
  const query = rawSql<LiveNotificationRow>(
    `SELECT id,
            user_id AS "userId",
            type,
            title,
            message,
            is_read AS "isRead",
            action_url AS "actionUrl",
            metadata,
            created_at AS "createdAt"
       FROM public.notifications
      WHERE user_id = $1
      ORDER BY created_at DESC, id DESC
      LIMIT 50`,
    [userId],
  );

  return realtime.seal({ query });
}
