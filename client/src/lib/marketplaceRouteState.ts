export function getMarketplaceInitialTab(search: string): string {
  const params = new URLSearchParams(search);
  const setupStatus = params.get("setup");
  if (setupStatus === "complete" || setupStatus === "refresh") {
    return "sales";
  }
  return params.get("tab") === "sales" ? "sales" : "browse";
}
