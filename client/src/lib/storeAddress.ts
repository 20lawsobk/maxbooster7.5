/**
 * A store's link, as the screens show and share it.
 *
 * Every store has a page on the app; that link always works. On the store
 * domain every store also has an address of its own, {name}.{domain}. The
 * server hands that address out (as publicUrl) only while it is known to
 * reach the app, so the screens never make one up: the own address is used as
 * the link only when the server sent exactly it.
 */
export const STORE_PAGE_ORIGIN = "https://maxbooster.replit.app";

const HOST_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface StoreForLink {
  slug: string;
  subdomain?: string | null;
  isSubdomainActive?: boolean | null;
  publicUrl?: string | null;
}

/** The store's page on the app. Always works. */
export function storePageLink(slug: string): string {
  return `${STORE_PAGE_ORIGIN}/storefront/${encodeURIComponent(slug)}`;
}

/**
 * The store's own address on the store domain, connected or not: its active
 * subdomain, else its slug. Null when store addresses are off or the store
 * has no name that can be a host name.
 */
export function storeOwnAddress(
  store: StoreForLink,
  storeDomain: string | null | undefined,
): string | null {
  const domain = String(storeDomain ?? "").trim().toLowerCase();
  if (!domain) return null;
  const own = store.isSubdomainActive ? String(store.subdomain ?? "").trim().toLowerCase() : "";
  const slug = String(store.slug ?? "").trim().toLowerCase();
  const name = HOST_NAME.test(own) ? own : HOST_NAME.test(slug) ? slug : null;
  return name ? `https://${name}.${domain}` : null;
}

/**
 * The link to show and share: the store's own address when the server says it
 * is live, otherwise the store's page on the app. A saved link of any other
 * shape (an older address, a custom domain) is never passed on.
 */
export function storeLink(
  store: StoreForLink,
  storeDomain: string | null | undefined,
): string {
  const own = storeOwnAddress(store, storeDomain);
  const sent = String(store.publicUrl ?? "").trim().replace(/\/$/, "");
  return own !== null && sent === own ? own : storePageLink(store.slug);
}
