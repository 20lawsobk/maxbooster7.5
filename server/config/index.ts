/**
 * Max Booster — Self-Confinement Config
 *
 * Single entry point for all runtime configuration.
 * Exports a typed `config` object so the rest of the app never reads
 * process.env directly — making Max Booster 100% independent of the
 * host environment's injection order.
 *
 * Re-exports the full Zod-validated `env` and the environment helpers
 * from defaults.ts so callers only need one import.
 */

export { env } from "./env.js";
export {
  isProduction,
  isDevelopment,
  isReplitDeployment,
  isReplitWorkspace,
  getBaseUrl,
} from "./defaults.js";
import { platformZone } from "./appAddress.js";
import { dnsNodeLocalHealthPort, loopbackUrl, runtimePorts } from "./ports.js";
import {
  selectStripePublishableKey,
  selectStripeSecretKey,
} from "../../shared/stripeCredentials.js";
import { isProductionEnv } from "../lib/envHelpers.js";
import { selectApplicationDatabaseUrl } from "./databaseTarget.js";
import { publicMaxcoreBaseUrl, publicPdimExecUrl } from "./serviceUrls.js";

// ─── Unified config object (self-confinement spec) ───────────────────────────

const p = process.env;

// ─── MaxCore local-subsystem resolution ──────────────────────────────────────
// MaxCore is an internal, supervised subsystem. MAXCORE_LOCAL=0 may disable
// it for isolated checks, but must never restore a remote URL.
const _maxcoreLocalEnabled = p.MAXCORE_LOCAL !== "0";
const _maxcoreLocalPort = runtimePorts.maxcoreApi;
const _maxcoreAnalyticsFixtureOnly =
  _maxcoreLocalEnabled &&
  p.MAXCORE_ANALYTICS_FIXTURE_ONLY === "1" &&
  p.READINESS_ISOLATED_PG === "1" &&
  p.READINESS_EGRESS_GUARD === "1" &&
  p.MAXBOOSTER_ANALYTICS_FIXTURE_ORIGIN === `http://127.0.0.1:${_maxcoreLocalPort}` &&
  Boolean(p.MAXBOOSTER_ANALYTICS_FIXTURE_TOKEN);
// Local process credentials are separate from user-configured external keys.
import { createHmac, randomBytes } from "node:crypto";
// Generated before child/worker forks; all local transports inherit one owner
// secret. It is not an admin or training credential.
if (_maxcoreLocalEnabled && !p.PDIM_LOCAL_CHANNEL_TOKEN) {
  p.PDIM_LOCAL_CHANNEL_TOKEN = randomBytes(32).toString("hex");
}
function _maxcoreDerivedKey(scope: "gen" | "admin"): string {
  if (!_maxcoreLocalEnabled || !p.SESSION_SECRET) return "";
  return (
    "mclocal-" +
    createHmac("sha256", p.SESSION_SECRET).update(`maxcore-${scope}`).digest("hex").slice(0, 40)
  );
}

export const config = {
  // Core
  port: runtimePorts.app,
  nodeEnv: (p.NODE_ENV as "development" | "production" | "test") || "development",

  // Database — use the primary Neon URL first; retain app-specific and generic
  // URLs as fallbacks for older environments.
  dbUrl: selectApplicationDatabaseUrl(p),

  // MaxCore AI — the imported repo runs as a local supervised subsystem.
  // Disabling it never enables a remote MaxCore deployment.
  maxcoreLocal: {
    enabled: _maxcoreLocalEnabled,
    port: _maxcoreLocalPort,
    modelApiPort: runtimePorts.maxcoreModelApi,
    analyticsFixtureOnly: _maxcoreAnalyticsFixtureOnly,
  },
  // Hot in-process calls stay on loopback. The public address follows APP_URL
  // and is served by the authenticated /internal/maxcore proxy.
  maxcoreUrl: _maxcoreLocalEnabled
    ? `http://127.0.0.1:${_maxcoreLocalPort}`
    : "",
  maxcorePublicUrl: _maxcoreLocalEnabled ? publicMaxcoreBaseUrl() : "",

  // Local DNS node — internal-only supervised child process running the
  // dns-node authoritative nameserver (dns-node/src) for backend testing.
  // NOT publicly reachable: Replit's deployment proxy is HTTP(S)-only and
  // does not pass through raw UDP/TCP:53 traffic, so this can never serve
  // real public DNS. Real production nameservers run on the separate GCP
  // VMs provisioned by deploy-gcp.sh. Disabled by default; opt in with
  // DNS_NODE_LOCAL=1 for internal verification only.
  dnsNodeLocal: {
    enabled: p.DNS_NODE_LOCAL === "1",
    port: runtimePorts.dnsNodeLocal,
    healthPort: dnsNodeLocalHealthPort,
    domain: p.DNS_NODE_LOCAL_DOMAIN || platformZone(p),
  },
  // Internal DNS management API. It is supervised by this app, bound to
  // loopback, and isolated from existing application DNS tables.
  dnsApi: {
    host: "127.0.0.1",
    port: runtimePorts.dnsApi,
    schema: "dns_os",
  },
  // Keep generation and administrative credentials distinct. Local MaxCore
  // generation exclusively uses the inherited private channel token.
  maxcoreGenerationKey: _maxcoreLocalEnabled
    ? p.PDIM_LOCAL_CHANNEL_TOKEN!
    : "",
  maxcoreAdminKey: p.MAXCORE_ADMIN_KEY || _maxcoreDerivedKey("admin"),
  // Legacy peer-training settings are intentionally not consumed. Training
  // belongs to the local supervised MaxCore instance.
  aiTrainingUrl: "",
  aiTrainingKey: "",

  // PDIM / Pocket Dimension. The Redis adapter requires the owned loopback
  // endpoint; the public alias follows APP_URL through /internal/pdim.
  pdimUrl: `${loopbackUrl(runtimePorts.localPdim)}/api/redis/instances/local/exec`,
  pdimPublicUrl: publicPdimExecUrl(),
  pdimToken: p.PDIM_LOCAL_CHANNEL_TOKEN || "",

  // Session / Security
  jwtSecret: p.SESSION_SECRET || "",
  tokenEncryptionKey: p.TOKEN_ENCRYPTION_KEY || "",

  // App identity
  appUrl: p.APP_URL || "",
  baseDomain: p.BASE_DOMAIN || "",
  corsOrigin: p.CORS_ORIGIN || "",

  // Stripe
  stripeSecretKey: selectStripeSecretKey(p, isProductionEnv()) || "",
  stripeWebhookSecret: p.STRIPE_WEBHOOK_SECRET || "",
  stripePublishableKey:
    selectStripePublishableKey(p, isProductionEnv()) || "",

  // Email
  sendgridApiKey: p.SENDGRID_API_KEY || "",
  sendgridFrom: p.SENDGRID_FROM_EMAIL || "",
  resendApiKey: p.RESEND_API_KEY || "",

  // Twilio
  twilioAccountSid: p.TWILIO_ACCOUNT_SID || "",
  twilioAuthToken: p.TWILIO_AUTH_TOKEN || "",
  twilioPhone: p.TWILIO_PHONE_NUMBER || "",
  twilioVerifySid: p.TWILIO_VERIFY_SERVICE_SID || "",

  // Storage
  storageProvider: p.STORAGE_PROVIDER || "pocket-dimension",
  storageBearerToken: p.STORAGE_BEARER_TOKEN || "",
  storageHttpUrl: p.STORAGE_HTTP_URL || "",

  // Redis
  redisUrl: p.REDIS_URL || "",

  // Social OAuth
  google: {
    clientId: p.GOOGLE_CLIENT_ID || "",
    clientSecret: p.GOOGLE_CLIENT_SECRET || "",
  },
  youtube: {
    clientId: p.YOUTUBE_CLIENT_ID || "",
    clientSecret: p.YOUTUBE_CLIENT_SECRET || "",
  },
  twitter: {
    apiKey: p.TWITTER_API_KEY || "",
    apiSecret: p.TWITTER_API_SECRET || "",
    clientId: p.TWITTER_CLIENT_ID || "",
    clientSecret: p.TWITTER_CLIENT_SECRET || "",
  },
  facebook: {
    appId: p.FACEBOOK_APP_ID || "",
    appSecret: p.FACEBOOK_APP_SECRET || "",
  },
  instagram: {
    appId: p.INSTAGRAM_APP_ID || "",
    appSecret: p.INSTAGRAM_APP_SECRET || "",
  },
  tiktok: {
    clientKey: p.TIKTOK_CLIENT_KEY || "",
    clientSecret: p.TIKTOK_CLIENT_SECRET || "",
    env: p.TIKTOK_ENV || "sandbox",
    sandboxClientKey: p.TIKTOK_SANDBOX_CLIENT_KEY || "",
    sandboxClientSecret: p.TIKTOK_SANDBOX_CLIENT_SECRET || "",
    sandboxRedirectUri: p.TIKTOK_SANDBOX_REDIRECT_URI || "",
    sandboxScopes: p.TIKTOK_SANDBOX_SCOPES || "",
  },
  spotify: {
    clientId: p.SPOTIFY_CLIENT_ID || "",
    clientSecret: p.SPOTIFY_CLIENT_SECRET || "",
  },
  threads: {
    appId: p.THREADS_APP_ID || "",
    appSecret: p.THREADS_APP_SECRET || "",
  },
  linkedin: {
    clientId: p.LINKEDIN_CLIENT_ID || "",
    clientSecret: p.LINKEDIN_CLIENT_SECRET || "",
  },

  // Music distribution
  labelgrid: {
    apiUrl: p.LABELGRID_API_URL || "https://api.labelgrid.com",
    apiToken: p.LABELGRID_API_TOKEN || "",
    webhookUrl: p.LABELGRID_WEBHOOK_URL || "",
    env: p.LABELGRID_ENV || "sandbox",
  },

  // Push notifications
  vapid: {
    publicKey: p.VAPID_PUBLIC_KEY || "",
    privateKey: p.VAPID_PRIVATE_KEY || "",
    subject: p.VAPID_SUBJECT || "",
  },
  fcm: {
    projectId: p.FCM_PROJECT_ID || "",
    clientEmail: p.FCM_CLIENT_EMAIL || "",
    serviceAccountKey: p.FCM_SERVICE_ACCOUNT_KEY || "",
  },

  // External AI / search
  exaApiKey: p.EXA_API_KEY || "",
  tavilyApiKey: p.TAVILY_API_KEY || "",

  // Monitoring
  sentryDsn: p.SENTRY_DSN || "",

  // GitHub
  githubToken: p.GITHUB_TOKEN || p.GITHUB_PAT || p.GITHUB_PERSONAL_ACCESS_TOKEN || "",
  githubRepo: p.GITHUB_REPO || "",

  // Admin
  adminEmail: p.ADMIN_EMAIL || "",
  adminUsername: p.ADMIN_USERNAME || "",
  adminPassword: p.ADMIN_PASSWORD || "",

  // Feature flags
  enableSelfEvolution: p.ENABLE_SELF_EVOLUTION === "true",
  autonomousMode: p.AUTONOMOUS_MODE === "true",
  maxConcurrentRequests: Number(p.MAX_CONCURRENT_REQUESTS) || 100,
} as const;

export type Config = typeof config;
