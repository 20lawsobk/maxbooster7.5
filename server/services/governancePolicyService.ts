import { db } from "../db.js";
import { systemSettings } from "../../shared/schema.js";
import { isAdminOnlyMode } from "../../shared/adminAccessPolicy.mjs";
import { isRegularE2eUser } from "./regularE2eAccountPolicy.js";
import { privateGuestAccess } from "./privateGuestAccess.js";
export { isAdminOnlyMode } from "../../shared/adminAccessPolicy.mjs";
import { inArray } from "drizzle-orm";
import { sharedRead } from "../lib/freshRead.js";
import type { RequestHandler } from "express";

export class GovernancePolicyUnavailableError extends Error {
  readonly statusCode = 503;
  constructor() { super("Governance policy unavailable"); }
}

export class RegistrationDisabledError extends Error {
  readonly statusCode = 403;
  constructor() { super("New registrations are disabled"); }
}

async function readStoredGovernancePolicy() {
  const keys = ["maintenanceMode", "userRegistrationEnabled", "apiRateLimit"];
  const rows = await db.select().from(systemSettings)
    .where(inArray(systemSettings.key, keys.map(key => `platform.${key}`)));
  const policy = { maintenanceMode: false, userRegistrationEnabled: false, apiRateLimit: 1000 };
  for (const row of rows) {
    const key = row.key.replace("platform.", "") as keyof typeof policy;
    const value = typeof row.value === "string" ? JSON.parse(row.value) : row.value;
    if (key === "apiRateLimit") {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1_000_000) throw new Error("Invalid API rate-limit policy");
      policy.apiRateLimit = value;
    } else {
      if (typeof value !== "boolean") throw new Error(`Invalid ${key} policy`);
      policy[key] = value;
    }
  }
  return policy;
}

const readTogether = sharedRead(readStoredGovernancePolicy);

/** Deliberately uncached: successful writes are visible across workers.
 * Visitors who ask at the same moment share one read, which starts after they asked. */
export async function readGovernancePolicy(): Promise<{
  maintenanceMode: boolean; userRegistrationEnabled: boolean; apiRateLimit: number;
}> {
  try { return { ...await readTogether() }; }
  catch { throw new GovernancePolicyUnavailableError(); }
}

export const enforceMaintenance: RequestHandler = async (req, res, next) => {
  if (
    isAdminOnlyMode() &&
    req.user?.role !== "admin" &&
    !isRegularE2eUser(req.user) &&
    // The one account an entry of the owner's private access list admits.
    !(await privateGuestAccess.admits(req.user))
  ) {
    return res.status(403).json({
      error: "Administrator access only",
      code: "ADMIN_ONLY_MODE",
    });
  }
  try {
    const policy = await readGovernancePolicy();
    // Recovery access requires authenticated admin, never a client header.
    if (policy.maintenanceMode && req.user?.role !== "admin") {
      res.setHeader("Retry-After", "60");
      return res.status(503).json({ error: "Platform maintenance in progress" });
    }
    next();
  } catch {
    return res.status(503).json({ error: "Governance policy unavailable" });
  }
};

/**
 * Refuses a sign-up while registration is closed. The one exception, and only
 * for a caller that hands over the sign-up's first name: the sign-up the
 * owner's private access list is waiting for (that first name, on that day,
 * while its account has not been made yet).
 */
export async function assertRegistrationEnabled(signUp?: { firstName?: unknown }) {
  if (signUp && await privateGuestAccess.signUpOpen(signUp.firstName)) return;
  if (isAdminOnlyMode() || !(await readGovernancePolicy()).userRegistrationEnabled) {
    throw new RegistrationDisabledError();
  }
}