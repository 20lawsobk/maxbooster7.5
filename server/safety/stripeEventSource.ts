import type Stripe from "stripe";

/** News about artists' own Stripe accounts. Everything else is about Max Booster's account. */
const ARTIST_EVENTS = new Set(["account.updated", "payout.paid", "payout.failed", "payout.canceled"]);

/**
 * Stripe marks news from an artist's connected account with that account's id.
 * Sales on somebody else's account must never count as sales here, and Max
 * Booster's own bank deposits are not payouts to artists.
 */
export function fromExpectedAccount(event: Pick<Stripe.Event, "type" | "account">): boolean {
  return Boolean(event.account) === ARTIST_EVENTS.has(event.type);
}

/** Stripe gives each webhook its own signing secret: one for our account, one for connected accounts. */
export function webhookSecrets(env: { STRIPE_WEBHOOK_SECRET?: string; STRIPE_CONNECT_WEBHOOK_SECRET?: string } | undefined): string[] {
  return [env?.STRIPE_WEBHOOK_SECRET, env?.STRIPE_CONNECT_WEBHOOK_SECRET].filter((secret): secret is string => Boolean(secret));
}
