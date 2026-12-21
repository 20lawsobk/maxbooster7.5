export interface StripeConnectReadinessAccount {
  details_submitted?: boolean;
  payouts_enabled?: boolean;
  capabilities?: { transfers?: string | null };
  requirements?: {
    currently_due?: string[] | null;
    pending_verification?: string[] | null;
    disabled_reason?: string | null;
  } | null;
}

export function getStripeConnectReadiness(account: StripeConnectReadinessAccount) {
  const missingCapabilities = [
    account.capabilities?.transfers !== "active" ? "transfers" : null,
    !account.payouts_enabled ? "payouts" : null,
  ].filter((capability): capability is string => Boolean(capability));
  const requirementsDue = account.requirements?.currently_due ?? [];
  const pendingVerification = account.requirements?.pending_verification ?? [];
  const disabledReason = account.requirements?.disabled_reason ?? null;
  const verified =
    account.details_submitted === true &&
    missingCapabilities.length === 0 &&
    requirementsDue.length === 0 &&
    !disabledReason;

  const error = verified
    ? undefined
    : disabledReason
      ? `Stripe disabled payouts: ${disabledReason}`
      : requirementsDue.length
        ? "Stripe needs additional information before payouts can be enabled"
        : !account.details_submitted
          ? "Complete Stripe onboarding to enable payouts"
          : pendingVerification.length
            ? "Stripe is reviewing your payout information"
            : `Stripe account is missing ${missingCapabilities.join(" and ")} capability`;

  return {
    verified,
    missingCapabilities,
    requirementsDue,
    pendingVerification,
    disabledReason,
    error,
  };
}
