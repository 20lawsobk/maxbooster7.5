import {
  getToolostApiEnvironment,
  type ToolostApiEnvironment,
} from "./toolostEnvironment.js";
import type { ToolostConnection } from "../../shared/schema.js";

interface ToolostRuntimeEnvironment extends NodeJS.ProcessEnv {
  TOOLOST_ENVIRONMENT?: string;
  TOOLOST_REDIRECT_URI?: string;
  SANDBOX_TOOLOST_REDIRECT_URL?: string;
}

/**
 * The platform's own Too Lost account (the administrator's, a label account)
 * is refused to an account that has no paid access. Routes answer it as 403.
 */
export class SharedDistributorAccessError extends Error {
  readonly statusCode = 403;
  readonly code = "PAID_SUBSCRIPTION_REQUIRED";
  constructor() {
    super("Paid subscription required");
    this.name = "SharedDistributorAccessError";
  }
}

/** What a route answers when the shared distributor account was refused; false for any other error. */
export function refusedSharedDistributor(
  error: unknown,
  res: { status(code: number): { json(body: unknown): unknown } },
): boolean {
  if (!(error instanceof SharedDistributorAccessError)) return false;
  res.status(403).json({ error: error.message, code: error.code, upgradeUrl: "/pricing" });
  return true;
}

/**
 * The platform's own distributor account serves paying accounts only: an
 * administrator, an account whose plan is paid and current, or one excused
 * from paying by a payment pause (now, or for good because it was made during
 * one). The same plan rules as the other paid areas of the app; if the answer
 * cannot be found out, the account is not served.
 */
async function mayUseSharedDistributor(userId: string): Promise<boolean> {
  const [{ storage }, { paidFeatureRefusal }, { paymentWaiverFor }] = await Promise.all([
    import("../storage.js"),
    import("../middleware/auth.js"),
    import("./paymentWaiver.js"),
  ]);
  const account = await storage.getUser(userId);
  if (!account) return false;
  if (account.subscriptionStatus === "suspended" || account.subscriptionStatus === "banned") return false;
  if (account.role === "admin") return true;
  if (paidFeatureRefusal(account as Parameters<typeof paidFeatureRefusal>[0], new Date()) === null) return true;
  return Boolean(await paymentWaiverFor(account));
}

/**
 * Which Too Lost account serves this user: their own if they linked one,
 * otherwise the platform's (the most recently linked administrator account),
 * which only the administrator has to sign in to. Null when neither exists.
 * Throws SharedDistributorAccessError when only the platform's account exists
 * and this account has no paid access.
 */
export async function resolveToolostConnection(userId: string): Promise<{
  connection: ToolostConnection;
  source: "user" | "admin";
} | null> {
  const { storage } = await import("../storage.js");
  const environment = getToolostApiEnvironment();
  const own = await storage.getToolostConnection(userId, environment);
  if (own) return { connection: own, source: "user" };
  const shared = await storage.getAdminToolostConnection(environment);
  if (!shared) return null;
  if (shared.connectedByUserId !== userId && !(await mayUseSharedDistributor(userId))) {
    throw new SharedDistributorAccessError();
  }
  return { connection: shared, source: "admin" };
}

/**
 * The Too Lost release IDs this server recorded when it submitted these
 * releases. On the platform's own account, which holds every artist's
 * releases, these are the only ones a user may be shown: an artist name or a
 * UPC is something a user can type, so neither proves a release is theirs.
 */
export function sharedCatalogReleaseIds(
  releases: ReadonlyArray<{ metadata?: unknown }>,
): Set<string> {
  const ids = new Set<string>();
  for (const release of releases) {
    const id = (release.metadata as Record<string, unknown> | null | undefined)?.toolostReleaseId;
    if (typeof id === "string" && id) ids.add(id);
  }
  return ids;
}

/** Shared authenticated distributor selection for HTTP and background callers.
 * Credentials remain owned by the authorizing account; release ownership is
 * checked by each caller before using this connection.
 */
export async function getDistributionToolostService(userId: string) {
  const choice = await resolveToolostConnection(userId);
  if (!choice) {
    throw new Error(
      "Too Lost is not connected. Connect a Too Lost distribution account before submitting releases.",
    );
  }
  const { toolostService } = await import("./toolost-service.js");
  return toolostService.forUser(choice.connection.connectedByUserId);
}

/** Account-wide financial totals must never use the shared delivery account. */
export async function getOwnedToolostService(userId: string) {
  const [{ storage }, { toolostService }] = await Promise.all([
    import("../storage.js"),
    import("./toolost-service.js"),
  ]);
  const connection = await storage.getToolostConnection(userId, getToolostApiEnvironment());
  if (!connection || connection.connectedByUserId !== userId) return null;
  return toolostService.forUser(userId);
}

export function getToolostRedirectUri(
  env: ToolostRuntimeEnvironment = process.env,
): string {
  const environment: ToolostApiEnvironment = getToolostApiEnvironment(env);
  const variable =
    environment === "sandbox"
      ? "SANDBOX_TOOLOST_REDIRECT_URL"
      : "TOOLOST_REDIRECT_URI";
  const configured = env[variable]?.trim();

  if (!configured) {
    throw new Error(
      `Too Lost OAuth callback URL is not configured for the selected API environment (${variable}).`,
    );
  }

  if (environment === "sandbox") {
    let callback: URL;
    try {
      callback = new URL(configured);
    } catch {
      throw new Error(
        `Too Lost sandbox OAuth callback URL (${variable}) must be a valid HTTPS URL.`,
      );
    }
    const callbackPath = callback.pathname.replace(/\/+$/, "");
    if (callback.protocol !== "https:") {
      throw new Error(
        `Too Lost sandbox OAuth callback URL (${variable}) must use HTTPS.`,
      );
    }
    if (callbackPath !== "/api/distribution/toolost/callback") {
      throw new Error(
        `Too Lost sandbox OAuth callback URL (${variable}) must use /api/distribution/toolost/callback.`,
      );
    }
    if (callback.hash) {
      throw new Error(
        `Too Lost sandbox OAuth callback URL (${variable}) cannot include a fragment.`,
      );
    }
  }

  return configured;
}