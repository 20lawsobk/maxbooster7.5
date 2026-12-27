/**
 * Where Max Booster lives and how people reach it.
 *
 * Every address comes from settings. Nothing here falls back to a domain name
 * that could belong to somebody else, or that the business cannot manage.
 */
import { STOREFRONT_APP_ORIGIN } from "./storefrontUrls.js";

type Settings = Readonly<Record<string, unknown>>;
const read = (settings: Settings, name: string) => String(settings[name] ?? "").trim();

/** The app's own web address, without a trailing slash. */
export function appOrigin(settings: Settings = process.env): string {
  for (const name of ["APP_URL", "PUBLIC_APP_URL", "DOMAIN"]) {
    try {
      const url = new URL(read(settings, name));
      if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
    } catch {
      /* not a web address: try the next setting */
    }
  }
  return STOREFRONT_APP_ORIGIN;
}

/** A full link to a page of the app, for emails. */
export function appUrl(path = "/", settings: Settings = process.env): string {
  return new URL(path, `${appOrigin(settings)}/`).href;
}

/**
 * The domain that store addresses ({label}.domain) and nameservers live on.
 * It is off (null) unless BASE_DOMAIN is set, so removing that one setting
 * switches these features off and putting it back switches them on.
 */
export function platformDomain(settings: Settings = process.env): string | null {
  const name = read(settings, "BASE_DOMAIN").toLowerCase()
    .replace(/^https?:\/\//, "").replace(/[./]+$/, "");
  const usable = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(name) &&
    !/(?:^|\.)(?:replit\.(?:app|dev)|repl\.co|invalid)$/.test(name);
  return usable ? name : null;
}

/**
 * The same domain for code that always needs a name. ".invalid" is reserved
 * and can never be registered, so the placeholder matches no real visitor.
 */
export function platformZone(settings: Settings = process.env): string {
  return platformDomain(settings) ?? "stores.invalid";
}

/** True for https://domain and https://{label}.domain of the platform domain. */
export function isPlatformOrigin(origin: string, settings: Settings = process.env): boolean {
  const domain = platformDomain(settings);
  if (!domain) return false;
  try {
    const url = new URL(origin);
    return url.origin === origin && url.protocol === "https:" && !url.port &&
      (url.hostname === domain || url.hostname.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

/** The web addresses Replit gave to this app, and only this app. */
export function ownReplitOrigins(settings: Settings = process.env): string[] {
  const names = `${read(settings, "REPLIT_DOMAINS")},${read(settings, "REPLIT_DEV_DOMAIN")}`;
  return [STOREFRONT_APP_ORIGIN, ...names.split(",").map((name) => name.trim())
    .filter(Boolean).map((name) => `https://${name}`)];
}

/** The verified sender address, or "" when none is set (then nothing is sent). */
export function senderEmail(settings: Settings = process.env): string {
  return read(settings, "RESEND_FROM_EMAIL") || read(settings, "SENDGRID_FROM_EMAIL");
}

/** The mailbox customers write to (SUPPORT_EMAIL), or null when none is set. */
export function supportEmail(settings: Settings = process.env): string | null {
  const address = read(settings, "SUPPORT_EMAIL");
  return /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(address) ? address : null;
}

/** A link that reaches support: an email address, or else the Help page. */
export function supportLink(settings: Settings = process.env): string {
  const address = supportEmail(settings);
  return address ? `mailto:${address}` : appUrl("/help", settings);
}

/** /.well-known/security.txt (RFC 9116). It must always expire in the future. */
export function securityTxt(now = new Date(), settings: Settings = process.env): string {
  return [
    `Contact: ${supportLink(settings)}`,
    `Expires: ${new Date(now.getTime() + 180 * 86_400_000).toISOString()}`,
    "Preferred-Languages: en",
    `Policy: ${appUrl("/security", settings)}`,
    "",
  ].join("\n");
}

export const DOMAINS_OFF =
  "Custom store addresses are switched off because no platform domain is connected. Your store link still works.";

/** Express guard: refuse domain setup steps that need a platform domain. */
export function requirePlatformDomain(
  req: { method: string },
  res: { status(code: number): { json(body: unknown): unknown } },
  next: () => void,
): void {
  if (req.method === "POST" && !platformDomain()) {
    res.status(503).json({ ok: false, error: DOMAINS_OFF, code: "PLATFORM_DOMAIN_OFF" });
    return;
  }
  next();
}
