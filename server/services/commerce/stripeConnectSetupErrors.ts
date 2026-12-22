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

export type StripeConnectSetupStage =
  | "configuration"
  | "load_user"
  | "create_account"
  | "persist_account"
  | "retrieve_account"
  | "create_dashboard_link"
  | "create_account_link";

type StripeErrorLike = {
  type?: unknown;
  statusCode?: unknown;
  message?: unknown;
  code?: unknown;
  requestId?: unknown;
};

export class StripeConnectSetupError extends Error {
  readonly code = "STRIPE_CONNECT_SETUP_FAILED";

  constructor(
    readonly category: StripeConnectErrorCategory,
    readonly setupStage?: StripeConnectSetupStage,
    readonly providerStatusCode?: number,
    readonly providerCode?: string,
    readonly providerRequestId?: string,
  ) {
    super(PUBLIC_SETUP_ERROR);
    this.name = "StripeConnectSetupError";
  }
}

export function normalizeStripeConnectSetupError(
  error: unknown,
  setupStage?: StripeConnectSetupStage,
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
  const providerCode =
    typeof candidate.code === "string" &&
    /^[a-z][a-z0-9_]{0,63}$/.test(candidate.code)
      ? candidate.code
      : undefined;
  const providerRequestId =
    typeof candidate.requestId === "string" &&
    /^req_[A-Za-z0-9]{8,64}$/.test(candidate.requestId)
      ? candidate.requestId
      : undefined;

  return new StripeConnectSetupError(
    category,
    setupStage,
    providerStatusCode,
    providerCode,
    providerRequestId,
  );
}

/** Allowlisted diagnostic fields only; never log provider messages or stacks. */
export function stripeConnectSetupFailureLogFields(
  error: StripeConnectSetupError,
) {
  return {
    errorCategory: error.category,
    setupStage: error.setupStage,
    providerStatusCode: error.providerStatusCode,
    providerCode: error.providerCode,
    providerRequestId: error.providerRequestId,
  };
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
