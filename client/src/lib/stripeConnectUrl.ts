const INVALID_CONNECT_URL =
  "Stripe did not return a valid Connect onboarding link. Please try again.";

export function getStripeConnectSetupStatus(
  search: string,
): "complete" | "refresh" | null {
  const status = new URLSearchParams(search).get("setup");
  return status === "complete" || status === "refresh" ? status : null;
}

export function requireStripeConnectAccountLinkUrl(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error(INVALID_CONNECT_URL);
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(INVALID_CONNECT_URL);
  }

  if (
    url.protocol !== "https:" ||
    url.origin !== "https://connect.stripe.com" ||
    url.username ||
    url.password
  ) {
    throw new Error(INVALID_CONNECT_URL);
  }

  return url.toString();
}
