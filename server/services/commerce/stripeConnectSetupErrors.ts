const PUBLIC_SETUP_ERROR =
  "We couldn't start Stripe payout setup. Please try again. If the problem continues, contact support.";

type StripeConnectErrorCategory =
  | "provider_authentication"
  | "provider_request"
  | "provider_api"
  | "provider_connection"
  | "provider_rate_limit"
  | "configuration"
  | "internal";

type StripeErrorLike = {
  type?: unknown;
  statusCode?: unknown;
  message?: unknown;
};

export class StripeConnectSetupError extends Error {
  readonly code = "STRIPE_CONNECT_SETUP_FAILED";

  constructor(
    readonly category: StripeConnectErrorCategory,
    readonly providerStatusCode?: number,
  ) {
    super(PUBLIC_SETUP_ERROR);
    this.name = "StripeConnectSetupError";
  }
}

export function normalizeStripeConnectSetupError(
  error: unknown,
): StripeConnectSetupError {
  if (error instanceof StripeConnectSetupError) return error;

  const candidate = (error ?? {}) as StripeErrorLike;
  const categoryByType: Record<string, StripeConnectErrorCategory> = {
    StripeAuthenticationError: "provider_authentication",
    StripeInvalidRequestError: "provider_request",
    StripeAPIError: "provider_api",
    StripeConnectionError: "provider_connection",
    StripeRateLimitError: "provider_rate_limit",
  };
  const category =
    candidate.message === "Stripe not configured"
      ? "configuration"
      : typeof candidate.type === "string"
        ? categoryByType[candidate.type] ?? "internal"
        : "internal";
  const providerStatusCode =
    typeof candidate.statusCode === "number" &&
    Number.isInteger(candidate.statusCode) &&
    candidate.statusCode >= 400 &&
    candidate.statusCode <= 599
      ? candidate.statusCode
      : undefined;

  return new StripeConnectSetupError(category, providerStatusCode);
}

export function stripeConnectSetupFailureBody(
  error: StripeConnectSetupError,
) {
  return {
    error: error.message,
    message: error.message,
    code: error.code,
  };
}
