import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ failedKey: "", retries: new Map<string, ReturnType<typeof vi.fn>>(), retryClick: undefined as undefined | (() => void) }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: string[] }) => {
    const key = String(queryKey[0]);
    if (!state.retries.has(key)) state.retries.set(key, vi.fn().mockResolvedValue({}));
    return { data: undefined, isLoading: false, error: key === state.failedKey ? new Error("Data provider failed") : null, refetch: state.retries.get(key) };
  },
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/hooks/useRequireAuth", () => ({ useRequireSubscription: () => ({ user: { id: "test-user" }, isLoading: false }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/useAnalyticsInvalidation", () => ({ useAnalyticsInvalidation: () => ({ invalidateOnRevenueChange: vi.fn() }) }));
vi.mock("wouter", () => ({ useLocation: () => ["/", vi.fn()] }));
vi.mock("@/lib/queryClient", () => ({
  ApiError: class ApiError extends Error {
    userMessage: string;
    constructor(message: string, userMessage = message) {
      super(message);
      this.userMessage = userMessage;
    }
  },
  apiRequest: vi.fn(),
  queryClient: { invalidateQueries: vi.fn() },
}));
vi.mock("@/components/layout/AppLayout", () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/merch/MerchCheckout", () => ({ default: () => null }));
vi.mock("@/components/ui/button", () => ({ Button: ({ children, onClick }: { children: React.ReactNode; onClick: () => void }) => {
  state.retryClick = onClick;
  return React.createElement("button", { onClick }, children);
} }));
vi.mock("@/components/royalties", () => ({
  SplitVisualizationPieChart: () => null, PayoutHistoryTimeline: () => null, TaxFormWizard: () => null,
  StatementDateRangePicker: () => null, DisputeTracker: () => null,
  useRoyaltyOutcome: () => ({ showOutcome: vi.fn() }),
}));

import Royalties from "../../client/src/pages/Royalties";
import Shows from "../../client/src/pages/Shows";
import SyncLicensing from "../../client/src/pages/SyncLicensing";
import MerchStore from "../../client/src/pages/MerchStore";

describe("page read failures remain distinct from empty data", () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    state.retries.clear(); state.retryClick = undefined;
    vi.stubGlobal("window", { location: { search: "" } });
  });
  it.each([
    [Royalties, "/api/royalties", "Royalty data could not load"],
    [Royalties, "/api/royalties/payment-methods", "Royalty data could not load"],
    [Shows, "/api/shows", "Unable to load shows"],
    [Shows, "/api/shows/stats", "Unable to load shows"],
    [SyncLicensing, "/api/sync-licensing", "Unable to load sync licensing"],
    [SyncLicensing, "/api/sync-licensing/stats", "Unable to load sync licensing"],
    [MerchStore, "/api/merch", "Unable to load merchandise"],
    [MerchStore, "/api/merch/stats", "Unable to load merchandise"],
  ] as const)("renders an unavailable state and retries failed data (case %#)", async (Component, failedKey, expectedHeading) => {
    state.failedKey = failedKey;
    const html = renderToStaticMarkup(React.createElement(Component));
    expect(html).toContain('role="alert"');
    expect(html).toContain(expectedHeading);
    expect(html).toContain("Retry");
    expect(html).not.toContain("$0");
    expect(html).not.toContain("No upcoming shows");
    expect(state.retryClick).toBeTypeOf("function");
    state.retryClick!();
    await Promise.resolve();
    expect(state.retries.get(failedKey)).toHaveBeenCalledOnce();
  });
});
