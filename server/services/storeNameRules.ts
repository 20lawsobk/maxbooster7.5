/**
 * The rules for a store's name (the first part of name.<store domain>), and
 * the refusal a route answers with. Nothing is looked up here, so any file
 * can use these without pulling in the database; storeName.ts does the rest.
 */
export const STORE_NAME_MIN = 3;
export const STORE_NAME_MAX = 30;

/** Names no store may take: they belong to the platform, to mail and DNS, or would mislead. */
const RESERVED = new Set([
  // the name the app itself asks through to see whether the whole domain is connected
  "address-check",
  "ns", "ns1", "ns2", "ns3", "ns4", "ns5", "ns6", "dns", "mx", "mx1", "mx2", "www", "ftp", "smtp", "pop",
  "pop3", "imap", "mail", "email", "webmail", "autodiscover", "autoconfig", "admin", "administrator", "root", "system", "server", "cpanel",
  "host", "hostmaster", "postmaster", "abuse", "noc", "api", "app", "auth", "login", "signin", "signup",
  "register", "account", "dashboard", "portal", "panel", "control", "manage", "support", "help", "docs",
  "status", "health", "blog", "news", "press", "media", "assets", "cdn", "static", "dev", "staging", "test",
  "beta", "alpha", "demo", "sandbox", "localhost", "store", "shop", "market", "marketplace", "studio", "music",
  "maxbooster", "max-booster", "blawz", "b-lawz", "blawzmusic", "security", "billing", "payments", "checkout",
]);

/** The name as it is stored: trimmed, lower case. */
export function storeNameOf(raw: unknown): string {
  return String(raw ?? "").trim().toLowerCase();
}

/** Why a name cannot be a store's, in words for the artist; null when it can. */
export function storeNameProblem(raw: unknown): string | null {
  const name = storeNameOf(raw);
  if (name.length < STORE_NAME_MIN) return `A store name needs at least ${STORE_NAME_MIN} characters.`;
  if (name.length > STORE_NAME_MAX) return `A store name can have at most ${STORE_NAME_MAX} characters.`;
  if (!/^[a-z0-9-]+$/.test(name)) return "Use letters, numbers and hyphens only.";
  if (name.startsWith("-") || name.endsWith("-")) return "A store name cannot start or end with a hyphen.";
  if (name.includes("--")) return "A store name cannot have two hyphens in a row.";
  if (RESERVED.has(name)) return `"${name}" is reserved and cannot be a store name.`;
  return null;
}

export class StoreNameError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 503, readonly code: string, message: string) {
    super(message);
  }
}

/** Sends a name refusal as the route's answer. True when it did. */
export function refusedStoreName(
  error: unknown,
  res: { status(code: number): { json(body: unknown): unknown } },
): boolean {
  if (!(error instanceof StoreNameError)) return false;
  res.status(error.status).json({ ok: false, error: error.message, code: error.code });
  return true;
}
