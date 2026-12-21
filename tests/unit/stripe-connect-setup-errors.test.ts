import { describe, expect, it } from "vitest";
import {
  normalizeStripeConnectSetupError,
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
      }),
    );

    expect(failure.category).toBe("provider_authentication");
    expect(failure.providerStatusCode).toBe(401);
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

  it("uses an internal category for unknown errors and preserves no raw detail", () => {
    const failure = normalizeStripeConnectSetupError(
      new Error("database connection string contains sensitive details"),
    );

    expect(failure.category).toBe("internal");
    expect(failure.providerStatusCode).toBeUndefined();
    expect(stripeConnectSetupFailureBody(failure).message).not.toContain(
      "connection string",
    );
  });
});
