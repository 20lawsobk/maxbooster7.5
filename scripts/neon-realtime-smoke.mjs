import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { createRealtimeClient } from "@neon/realtime/client";

const envPath = [".env.local", ".env"]
  .map((name) => path.resolve(name))
  .find((candidate) => existsSync(candidate));
if (!envPath) throw new Error("Missing .env.local or .env; run `neon env pull` first.");

const neonEnv = dotenv.parse(readFileSync(envPath));
const missing = ["DATABASE_URL", "NEON_REALTIME_URL", "NEON_REALTIME_SECRET"].filter(
  (name) => !neonEnv[name]?.trim(),
);
if (missing.length) {
  throw new Error(`Neon Realtime smoke configuration is incomplete: ${missing.join(", ")}`);
}

process.env.NEON_PRIMARY_URL = neonEnv.DATABASE_URL;
process.env.NEON_REALTIME_URL = neonEnv.NEON_REALTIME_URL;
process.env.NEON_REALTIME_SECRET = neonEnv.NEON_REALTIME_SECRET;

const { sealNotificationsForUser } = await import(
  "../server/services/neonRealtimeNotifications.ts"
);
const sealed = await sealNotificationsForUser(`neon-smoke-${randomUUID()}`);
const realtime = createRealtimeClient({ url: neonEnv.NEON_REALTIME_URL });
const subscription = realtime.subscribe(sealed);

try {
  const rows = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Realtime subscription timed out.")), 20_000);
    subscription.onChange((snapshot) => {
      if (snapshot.status === "live") {
        clearTimeout(timeout);
        resolve(snapshot.data?.length ?? 0);
      } else if (snapshot.status === "error") {
        clearTimeout(timeout);
        const error = new Error("Realtime subscription failed.");
        error.code = snapshot.error.code;
        reject(error);
      }
    });
  });
  console.log(`Neon Realtime subscription: live; rows=${rows}`);
} catch (error) {
  const reason = error?.code ? ` (${error.code})` : ` (${error?.name ?? "Error"})`;
  console.error(`Neon Realtime smoke failed${reason}`);
  process.exitCode = 1;
} finally {
  subscription.unsubscribe();
  realtime.close();
}
