export interface StripePayoutOutcome {
  status: "pending" | "completed" | "failed";
  title: string;
  description: string;
  variant?: "destructive";
}

function nonEmptyMessage(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function getStripePayoutOutcome(
  state: unknown,
  message?: unknown,
  providerError?: unknown,
): StripePayoutOutcome {
  const providerMessage = nonEmptyMessage(providerError);
  const detail = providerMessage ?? nonEmptyMessage(message);

  if (state === "completed") {
    return {
      status: "completed",
      title: "Payout completed",
      description:
        providerMessage ?? "Stripe confirmed that your payout is complete.",
    };
  }

  if (state === "failed" || state === "cancelled") {
    return {
      status: "failed",
      title: "Payout failed",
      description:
        detail ??
        "Stripe could not complete this payout. Review payout history before starting another request.",
      variant: "destructive",
    };
  }

  if (
    state === "pending" ||
    state === "awaiting" ||
    state === "retry" ||
    state === "in_transit" ||
    state === "processing"
  ) {
    return {
      status: "pending",
      title: "Payout pending",
      description:
        detail ??
        (state === "retry"
          ? "Your withdrawal is reserved and will retry after the provider issue is resolved."
          : "Your withdrawal is reserved. Arrival depends on Stripe and your bank."),
    };
  }

  return {
    status: "pending",
    title: "Payout status unconfirmed",
    description:
      providerMessage ??
      "The payout service returned no recognized status. Check payout history before starting another request.",
  };
}
