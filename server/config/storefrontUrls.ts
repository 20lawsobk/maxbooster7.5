/**
 * A store's page on the app itself.
 *
 * The Replit deployment is the one origin that is always reachable, so this
 * link always works. It is what a store is given whenever its own address on
 * the store domain ({name}.BASE_DOMAIN) is off, not connected yet or not
 * answering; services/storeAddress.ts decides which of the two is handed out.
 * Nothing here reads BASE_DOMAIN or builds a {name}.domain link.
 */
export const STOREFRONT_APP_ORIGIN = "https://maxbooster.replit.app";

export function getStorefrontPathUrl(slug: string): string {
  return `${STOREFRONT_APP_ORIGIN}/storefront/${encodeURIComponent(slug)}`;
}
