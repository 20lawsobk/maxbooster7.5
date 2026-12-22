export function getRoyaltiesInitialTab(search: string): string {
  const params = new URLSearchParams(search);
  const setupStatus = params.get("setup");
  if (setupStatus === "complete" || setupStatus === "refresh") {
    return "payouts";
  }
  return params.get("tab") === "payouts" ? "payouts" : "overview";
}
