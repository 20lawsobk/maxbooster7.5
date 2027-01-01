/**
 * Where a screen that needs a subscription sends the person looking at it.
 *
 * An administrator can pause payment for everybody, and an account made during
 * such a pause stays free for good. The server says so in the account it
 * returns from /api/auth/me as `paymentWaived` ("pause" or "pause_account",
 * otherwise null). The answer to a sign-in does not carry that field, so while
 * it is still undefined the screen waits for the account check that follows
 * instead of sending a free account to the pricing page.
 */
export type SubscriptionGate = "ok" | "login" | "pricing" | "wait";

type GateAccount = {
  role?: string | null;
  email?: string | null;
  isDemo?: unknown;
  subscriptionStatus?: string | null;
  paymentWaived?: unknown;
} | null | undefined;

export function subscriptionGate(account: GateAccount): SubscriptionGate {
  if (!account) return "login";
  if (account.role === "admin" || account.isDemo || account.email === "demo@maxbooster.ai") return "ok";
  if (account.subscriptionStatus === "active" || account.subscriptionStatus === "trialing") return "ok";
  if (account.paymentWaived === undefined) return "wait";
  return account.paymentWaived ? "ok" : "pricing";
}
