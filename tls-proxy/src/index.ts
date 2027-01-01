/**
 * tls-proxy — Entry Point
 *
 * Max Booster TLS SNI termination proxy.
 * Deploy on the machine with a public address (deploy-gcp.sh).
 *
 * Required environment variables (see .env.example):
 *   DATABASE_URL          — Neon PostgreSQL connection string
 *   BACKEND_HOST          — the host name where the app itself answers (e.g. app.example); never a name on the store domain
 *   DNS_SYNC_SECRET       — the secret shared with the app: signs the name of the store each visitor asked for
 *   ACME_KEY_ENCRYPTION_KEY — (optional) 64 hex chars; falls back to platform_settings
 *
 * Run:
 *   node dist/index.js
 *   DNS_PORT=53 HEALTH_PORT=8080 node dist/index.js
 */

import "dotenv/config";
import { startProxy } from "./sniProxy.js";
import { storeDomain } from "./certStore.js";
import { SHORTEST_SECRET } from "./storeHostNote.js";

const VERSION = "1.0.0";

const BANNER = `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  Max Booster TLS SNI Proxy  v${VERSION}
  Port  : ${process.env.PROXY_PORT || "443"}
  Backend: ${process.env.BACKEND_HOST || "(not set)"}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;

async function main(): Promise<void> {
  console.log(BANNER);

  if (!process.env.DATABASE_URL) {
    console.error("[fatal] DATABASE_URL is required");
    process.exit(1);
  }

  const domain = storeDomain();
  if (!domain) {
    console.error(
      "[fatal] BASE_DOMAIN is required: the store domain this proxy serves (the same value the main app uses)",
    );
    process.exit(1);
  }

  // No host is assumed: the front door does not depend on who hosts the app.
  const backend = (process.env.BACKEND_HOST || "").trim().toLowerCase();
  if (!backend) {
    console.error(
      "[fatal] BACKEND_HOST is required: the host name where the app itself answers",
    );
    process.exit(1);
  }
  if (backend === domain || backend.endsWith(`.${domain}`)) {
    console.error(
      `[fatal] BACKEND_HOST (${backend}) is on the store domain ${domain}: requests would loop back through this proxy`,
    );
    process.exit(1);
  }

  if ((process.env.DNS_SYNC_SECRET || "").length < SHORTEST_SECRET) {
    console.warn(
      "[warn] DNS_SYNC_SECRET is not set: the app cannot be told which store a visitor asked for, so every store would show the app's front page",
    );
  }

  try {
    await startProxy();
    console.log("[proxy] Ready");
  } catch (err) {
    console.error("[fatal] Failed to start proxy:", err);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});
