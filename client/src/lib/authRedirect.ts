export function getSafeLoginRedirect(value: string | null): string {
  return value &&
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !/[\\\u0000-\u0020\u007f]/.test(value)
    ? value
    : "/dashboard";
}

export function getPostLoginRedirect(
  onboardingCompleted: unknown,
  requestedRedirect: string,
): string {
  return onboardingCompleted === false ? "/onboarding" : requestedRedirect;
}
