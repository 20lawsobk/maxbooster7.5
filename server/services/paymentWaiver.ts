/**
 * One question for every paywall: is this account excused from paying right
 * now? It is while an administrator has paused payment, and for good if the
 * account was made during such a pause (see paymentPauseRules.ts).
 *
 * A paywall asks this only when it is about to refuse, so accounts that pay
 * cost nothing extra. If the answer cannot be found out, nobody is excused:
 * a fault here must never open a paywall.
 */
import { logger } from "../logger.js";
import type { PaymentWaiver } from "./paymentPauseRules.js";

export type { PaymentWaiver } from "./paymentPauseRules.js";

type Account = { createdAt?: unknown; subscriptionStatus?: string | null } | null | undefined;

export async function paymentWaiverFor(account: Account): Promise<PaymentWaiver> {
  if (!account) return null;
  try {
    const { paymentBypassService } = await import("./paymentBypassService.js");
    return await paymentBypassService.waiverFor(account);
  } catch (error) {
    logger.warn({ err: error }, "[PaymentBypass] Could not tell whether payment is waived; treating it as required");
    return null;
  }
}

/** The same question by account id, for code that holds no account record. */
export async function paymentWaiverForUserId(userId: string): Promise<PaymentWaiver> {
  try {
    const [{ db }, { users }, { eq }] = await Promise.all([
      import("../db.js"), import("@shared/schema"), import("drizzle-orm"),
    ]);
    const [account] = await db.select({ createdAt: users.createdAt, subscriptionStatus: users.subscriptionStatus })
      .from(users).where(eq(users.id, userId)).limit(1);
    return await paymentWaiverFor(account);
  } catch (error) {
    logger.warn({ err: error }, "[PaymentBypass] Could not read the account to tell whether payment is waived");
    return null;
  }
}

/**
 * The plan a sign-up made right now starts with. While an administrator has
 * paused payment, the new account is marked paid for good (lifetime, active),
 * the way the administrator account is, so it stays free after the pause ends
 * wherever a plan is checked. Outside a pause, or if the pause cannot be read,
 * nothing is added: the account starts unpaid, and the waiver above still
 * covers an account whose creation time falls inside a pause.
 */
export async function planForNewAccount(): Promise<
  { subscriptionTier: "lifetime"; subscriptionStatus: "active" } | Record<string, never>
> {
  try {
    const { paymentBypassService } = await import("./paymentBypassService.js");
    return (await paymentBypassService.isPaymentBypassed())
      ? { subscriptionTier: "lifetime", subscriptionStatus: "active" }
      : {};
  } catch (error) {
    logger.warn({ err: error }, "[PaymentBypass] Could not tell whether payment is paused for a new account; it starts unpaid");
    return {};
  }
}
