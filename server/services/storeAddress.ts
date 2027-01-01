/**
 * A store's public address.
 *
 * Every store has a page on the app itself (…/storefront/{slug}); that link
 * always works. On the store domain (the STOREFRONT_SUBDOMAIN setting, written
 * "*.domain"; BASE_DOMAIN when that is not set) a store with a
 * name also has an address of its own, {name}.{domain}, for example
 * artist-store.stores.example. A link is handed out in that form only for a
 * store whose address is known to reach this app right now. A store domain
 * that is not connected yet, or that stops answering, therefore never
 * produces a dead link: the link is the store's page on the app, and it
 * switches to the store's own address (and back) by itself.
 *
 * "Known to reach this app" is measured, not assumed. The app asks its own
 * small check route through the address and compares the host name the app
 * saw with the one that was asked. When the whole domain (*.domain) is
 * connected, one check covers every store; otherwise each store's own address
 * is checked, which is how a single address connected by hand is picked up.
 */
import { platformDomain } from "../config/appAddress.js";
import { getStorefrontPathUrl } from "../config/storefrontUrls.js";
import { logger } from "../logger.js";

/** The route the app asks through a store address. It says which host the app saw. */
export const STORE_ADDRESS_CHECK_PATH = "/api/health/store-address";
/** A name under the store domain that stands for "any name": it is no store's. */
export const WHOLE_DOMAIN_LABEL = "address-check";

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const OK_FOR_MS = 10 * 60_000;
const RETRY_AFTER_MS = 3 * 60_000;
const ASK_TIMEOUT_MS = 6_000;
const MAX_REMEMBERED = 5_000;
const MAX_AT_ONCE = 4;
const MAX_WAITING = 200;

export interface StoreForAddress {
  slug: string;
  subdomain?: string | null;
  isSubdomainActive?: boolean | null;
}

/**
 * The name a store has under the store domain: the name it was given, while
 * that name is switched on. A store with no such name has no address of its
 * own (its slug is not one: the router sends a visitor by store name only, so
 * a slug used as an address would open the wrong page).
 */
export function storeLabel(store: StoreForAddress): string | null {
  const own = store.isSubdomainActive ? String(store.subdomain ?? "").trim().toLowerCase() : "";
  return own && LABEL.test(own) && own !== WHOLE_DOMAIN_LABEL ? own : null;
}

/** What the check route answers: the host name this app saw the request arrive on. */
export function storeAddressCheckAnswer(hostname: unknown): { app: "max-booster"; host: string } {
  return { app: "max-booster", host: String(hostname ?? "").trim().toLowerCase().replace(/:\d+$/, "") };
}

/** Asks the check route through an address. True only when this app answered and saw that very host. */
export async function askThroughAddress(host: string): Promise<boolean> {
  const reply = await fetch(`https://${host}${STORE_ADDRESS_CHECK_PATH}`, {
    redirect: "manual",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
  });
  if (reply.status !== 200) return false;
  const answer = (await reply.json()) as { app?: unknown; host?: unknown };
  return answer?.app === "max-booster" && answer.host === host;
}

/** STOREFRONT_URL_FORMAT=slug keeps every link on the app, whatever answers. */
function pageLinksOnly(): boolean {
  return String(process.env.STOREFRONT_URL_FORMAT ?? "").trim().toLowerCase() === "slug";
}

interface Check { ok: boolean; at: number; misses: number }

export class StoreAddresses {
  private readonly checks = new Map<string, Check>();
  private readonly running = new Set<string>();
  private readonly waiting: string[] = [];
  private checkedFor: string | null = null;

  constructor(private readonly given: {
    domain?: () => string | null;
    pageLinksOnly?: () => boolean;
    ask?: (host: string) => Promise<boolean>;
    now?: () => number;
  } = {}) {}

  /** The store domain, or null when store addresses are off. */
  domain(): string | null {
    if ((this.given.pageLinksOnly ?? pageLinksOnly)()) return null;
    const domain = (this.given.domain ?? platformDomain)();
    // What was learned about another domain says nothing about this one.
    if (domain !== this.checkedFor) {
      this.checks.clear();
      this.waiting.length = 0;
      this.checkedFor = domain;
    }
    return domain;
  }

  /**
   * Is this name's own address known to reach the app right now? Never waits:
   * an address that has not been checked yet counts as no and is checked in
   * the background, so the answer is there the next time it is asked.
   */
  serving(label: string): boolean {
    if (!this.domain() || !LABEL.test(label)) return false;
    if (this.known(WHOLE_DOMAIN_LABEL)) return true;
    // Single addresses are asked only once it is known that the whole domain is not connected.
    if (!this.checks.has(WHOLE_DOMAIN_LABEL)) return false;
    return this.known(label);
  }

  /** The link to hand out for a store: its own address when that is serving, else its page on the app. */
  url(store: StoreForAddress): string {
    const label = storeLabel(store);
    const domain = this.domain();
    return label && domain && this.serving(label)
      ? `https://${label}.${domain}`
      : getStorefrontPathUrl(store.slug);
  }

  /** For the screens and for whoever runs the app: the domain, and whether the whole of it is connected. */
  status(): { domain: string | null; wholeDomainServing: boolean; checkedAt: string | null } {
    const domain = this.domain();
    const whole = domain ? this.checks.get(WHOLE_DOMAIN_LABEL) : undefined;
    if (domain) this.refresh(WHOLE_DOMAIN_LABEL);
    return {
      domain,
      wholeDomainServing: whole?.ok === true,
      checkedAt: whole ? new Date(whole.at).toISOString() : null,
    };
  }

  /** Checks one address now and waits for the answer (the first check at start-up, and tests). */
  async check(label: string): Promise<boolean> {
    const domain = this.domain();
    if (!domain || !LABEL.test(label)) return false;
    let ok = false;
    try {
      ok = await (this.given.ask ?? askThroughAddress)(`${label}.${domain}`);
    } catch {
      ok = false; // no such name, no certificate, no answer in time: not serving
    }
    if (this.domain() !== domain) return false; // the setting changed while asking
    const before = this.checks.get(label);
    // One missed answer does not take a working address away; two in a row do.
    const forgiven = !ok && before?.ok === true && before.misses < 1;
    const next: Check = {
      ok: ok || forgiven,
      at: this.now(),
      misses: ok ? 0 : (before?.ok ? before.misses + 1 : 0),
    };
    this.checks.delete(label);
    this.checks.set(label, next);
    if (this.checks.size > MAX_REMEMBERED) {
      const oldest = this.checks.keys().next().value;
      if (oldest !== undefined) this.checks.delete(oldest);
    }
    if (label === WHOLE_DOMAIN_LABEL && next.ok) {
      // The whole domain answers for every store: what single addresses said before is superseded.
      for (const other of [...this.checks.keys()]) if (other !== WHOLE_DOMAIN_LABEL) this.checks.delete(other);
    }
    if (label === WHOLE_DOMAIN_LABEL && before?.ok !== next.ok) {
      logger.info(next.ok
        ? `[StoreAddress] *.${domain} reaches this app: store links use name.${domain}`
        : `[StoreAddress] *.${domain} does not reach this app: store links stay on the app unless a store's own address answers`);
    }
    return next.ok;
  }

  private now(): number {
    return (this.given.now ?? Date.now)();
  }

  private known(label: string): boolean {
    this.refresh(label);
    return this.checks.get(label)?.ok === true;
  }

  /** Puts an address in line for a check when it has none yet or its last one is old. */
  private refresh(label: string): void {
    const last = this.checks.get(label);
    const goodFor = last?.ok && last.misses === 0 ? OK_FOR_MS : RETRY_AFTER_MS;
    if (last && this.now() - last.at < goodFor) return;
    if (this.running.has(label) || this.waiting.includes(label)) return;
    // The whole-domain check always gets its place; single stores wait their turn.
    if (label === WHOLE_DOMAIN_LABEL) this.waiting.unshift(label);
    else if (this.waiting.length < MAX_WAITING) this.waiting.push(label);
    else return;
    this.pump();
  }

  private pump(): void {
    while (this.running.size < MAX_AT_ONCE && this.waiting.length > 0) {
      const label = this.waiting.shift()!;
      this.running.add(label);
      void this.check(label).catch(() => false).finally(() => {
        this.running.delete(label);
        this.pump();
      });
    }
  }
}

export const storeAddresses = new StoreAddresses();

/** The link to hand out for a store. */
export function storefrontPublicUrl(store: StoreForAddress): string {
  return storeAddresses.url(store);
}
