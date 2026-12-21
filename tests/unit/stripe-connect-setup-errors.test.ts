import { describe, expect, it } from "vitest";
import {
  normalizeStripeConnectSetupError,
  stripeConnectSetupFailureLogFields,
  stripeConnectSetupFailureBody,
} from "../../server/services/commerce/stripeConnectSetupErrors";

describe("Stripe Connect setup failures", () => {
  it("returns the same safe response without leaking a provider message", () => {
    const rawProviderMessage =
      "Expired API Key provided: sk_live_sensitive-example";
    const failure = normalizeStripeConnectSetupError(
      Object.assign(new Error(rawProviderMessage), {
        type: "StripeAuthenticationError",
        statusCode: 401,
        code: "api_key_expired",
        requestId: "req_1234567890abcdef",
      }),
    );

    expect(failure.category).toBe("provider_authentication");
    expect(failure.setupStage).toBeUndefined();
    expect(failure.providerStatusCode).toBe(401);
    expect(failure.providerCode).toBe("api_key_expired");
    expect(failure.providerRequestId).toBe("req_1234567890abcdef");
    expect(stripeConnectSetupFailureLogFields(failure)).toEqual({
      errorCategory: "provider_authentication",
      setupStage: undefined,
      providerStatusCode: 401,
      providerCode: "api_key_expired",
      providerRequestId: "req_1234567890abcdef",
    });
    expect(stripeConnectSetupFailureBody(failure)).toEqual({
      error:
        "We couldn't start Stripe payout setup. Please try again. If the problem continues, contact support.",
      message:
        "We couldn't start Stripe payout setup. Please try again. If the problem continues, contact support.",
      code: "STRIPE_CONNECT_SETUP_FAILED",
    });
    expect(JSON.stringify(stripeConnectSetupFailureBody(failure))).not.toContain(
      "sk_live_sensitive-example",
    );
    expect(JSON.stringify(stripeConnectSetupFailureLogFields(failure))).not.toContain(
      "sk_live_sensitive-example",
    );
  });

  it("classifies the platform Connect enrollment response without exposing it", () => {
    const failure = normalizeStripeConnectSetupError(
      Object.assign(
        new Error(
          "You can only create new accounts if you have signed up for Connect",
        ),
        {
          type: "StripeInvalidRequestError",
          statusCode: 400,
        },
      ),
    );

    expect(failure.category).toBe("provider_request");
    expect(failure.providerStatusCode).toBe(400);
    expect(stripeConnectSetupFailureBody(failure).message).not.toContain(
      "signed up for Connect",
    );
  });

  it("drops provider codes and request IDs that do not match safe formats", () => {
    const failure = normalizeStripeConnectSetupError(
      Object.assign(new Error("provider failure"), {
        type: "StripeAuthenticationError",
        code: "sk_live_sensitive-example",
        requestId: "sk_live_sensitive-example",
      }),
      "create_account",
    );

    expect(failure.setupStage).toBe("create_account");
    expect(failure.providerCode).toBeUndefined();
    expect(failure.providerRequestId).toBeUndefined();
    expect(JSON.stringify(stripeConnectSetupFailureLogFields(failure))).not.toContain(
      "sk_live_sensitive-example",
    );
  });

  it("uses an internal category for unknown errors and preserves no raw detail", () => {
    const failure = normalizeStripeConnectSetupError(
      new Error("database connection string contains sensitive details"),
    );

    expect(failure.category).toBe("internal");
    expect(failure.providerStatusCode).toBeUndefined();
    expect(failure.providerCode).toBeUndefined();
    expect(failure.providerRequestId).toBeUndefined();
    expect(stripeConnectSetupFailureBody(failure).message).not.toContain(
      "connection string",
    );
  });
});
