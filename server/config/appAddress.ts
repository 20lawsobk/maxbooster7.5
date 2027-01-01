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

/** The settings that say where store addresses live, in the order they are read. */
export const STORE_DOMAIN_SETTINGS = ["STOREFRONT_SUBDOMAIN", "BASE_DOMAIN"] as const;

/**
 * The domain in one of those settings. STOREFRONT_SUBDOMAIN is written as the
 * shape of a store's address, "*.example.com" (the star is the store's name);
 * a plain "example.com" means the same. Null when the value is empty or is
 * not such a domain.
 */
export function storeDomainIn(value: unknown): string | null {
  const name = String(value ?? "").trim().toLowerCase()
    .replace(/^https?:\/\//, "").replace(/[./]+$/, "").replace(/^\*\./, "");
  const usable = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(name) &&
    !/(?:^|\.)(?:replit\.(?:app|dev)|repl\.co|invalid)$/.test(name);
  return usable ? name : null;
}

/**
 * The domain that store addresses ({name}.domain) and nameservers live on.
 * It is read from STOREFRONT_SUBDOMAIN, and from BASE_DOMAIN when that is not
 * set (or does not hold a domain). It is off (null) when neither names one,
 * so removing the settings switches these features off and putting one back
 * switches them on.
 */
export function platformDomain(settings: Settings = process.env): string | null {
  for (const setting of STORE_DOMAIN_SETTINGS) {
    const domain = storeDomainIn(read(settings, setting));
    if (domain) return domain;
  }
  return null;
}

/**
 * The names of the platform's two nameservers: the NS1 and NS2 settings, else
 * ns1 and ns2 on the store domain. Null when store addresses are off.
 */
export function platformNameservers(settings: Settings = process.env): [string, string] | null {
  const domain = platformDomain(settings);
  if (!domain) return null;
  const name = (setting: string, fallback: string) =>
    (read(settings, setting).toLowerCase().replace(/\.$/, "") || fallback);
  return [name("NS1", `ns1.${domain}`), name("NS2", `ns2.${domain}`)];
}

/**
 * The same domain for code that always needs a name. ".invalid" is reserved
 * and can never be registered, so the placeholder matches no real visitor.
 */
export function platformZone(settings: Settings = process.env): string {
  return platformDomain(settings) ?? "stores.invalid";
}

/**
 * The public IPv4 address that store names and artists' own domains are
 * pointed at (the DNS_SERVER_IP setting): the address the host shows for
 * custom domains (on Replit: Publishing → Domains), or the platform's own
 * proxy machine when there is one. Null unless it is set. No address is
 * written into the code: a host can change the one it hands out, and a domain
 * pointed at a stale address reaches somebody else.
 */
export function platformAddress(settings: Settings = process.env): string | null {
  const address = read(settings, "DNS_SERVER_IP");
  const parts = address.split(".");
  const usable = parts.length === 4 && address !== "0.0.0.0" &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
  return usable ? address : null;
}

/**
 * The same address for code that always needs a value. 0.0.0.0 is "no
 * address": nothing is reached there, and a domain is never counted as
 * pointing at the platform because of it (callers ask platformAddress()).
 */
export function platformAddressOrNone(settings: Settings = process.env): string {
  return platformAddress(settings) ?? "0.0.0.0";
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

/** The Help page with Max open: how people and machines reach support. */
export function supportLink(question = "I need support", settings: Settings = process.env): string {
  return appUrl(`/help?ask=${encodeURIComponent(question)}`, settings);
}

/** /.well-known/security.txt (RFC 9116). It must always expire in the future. */
export function securityTxt(now = new Date(), settings: Settings = process.env): string {
  return [
    `Contact: ${supportLink("I want to report a security issue", settings)}`,
    `Expires: ${new Date(now.getTime() + 180 * 86_400_000).toISOString()}`,
    "Preferred-Languages: en",
    `Policy: ${appUrl("/security", settings)}`,
    "",
  ].join("\n");
}

export const DOMAINS_OFF =
  "Store addresses are switched off because no store domain is set. Your store link still works.";

export const DOMAIN_MACHINE_OFF =
  "Connecting your own domain is switched off right now. Your store link still works.";

export const DNS_SYSTEM_NOT_ANSWERING =
  "Connecting your own domain is not available yet: Max Booster's own DNS system is not answering. Your store link still works.";

export const REGISTRATION_OFF =
  "Registering a new domain is not available here. You can still use your store's own address.";

/**
 * True only when new domains are really registered for artists: a registry
 * connection is chosen (REGISTRAR_PROVIDER=epp) and its sign-in is set. The
 * built-in list on its own only writes a name down inside Max Booster; the
 * name is not bought anywhere, so it is never offered as a registration.
 */
export function domainRegistration(settings: Settings = process.env): boolean {
  return read(settings, "REGISTRAR_PROVIDER").toLowerCase() === "epp" &&
    Boolean(read(settings, "EPP_HOST") && read(settings, "EPP_USERNAME") && read(settings, "EPP_PASSWORD"));
}

/** Express guard: refuse to "register" a domain that would not really be registered. */
export function requireDomainRegistration(
  req: { method: string },
  res: { status(code: number): { json(body: unknown): unknown } },
  next: () => void,
): void {
  if (req.method === "POST" && !domainRegistration()) {
    res.status(503).json({ ok: false, error: REGISTRATION_OFF, code: "REGISTRATION_OFF" });
    return;
  }
  next();
}

/**
 * Express guard: refuse the setup steps that point a domain at the platform's
 * address (or prove that it points there) while that address is not set. They
 * need the platform domain as well.
 */
export function requirePlatformMachine(
  req: { method: string },
  res: { status(code: number): { json(body: unknown): unknown } },
  next: () => void,
): void {
  if (req.method === "POST" && !platformDomain()) {
    res.status(503).json({ ok: false, error: DOMAINS_OFF, code: "PLATFORM_DOMAIN_OFF" });
    return;
  }
  if (req.method === "POST" && !platformAddress()) {
    res.status(503).json({ ok: false, error: DOMAIN_MACHINE_OFF, code: "PLATFORM_ADDRESS_OFF" });
    return;
  }
  next();
}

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
