import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MarketplacePayoutStatusBadge } from "../../client/src/components/marketplace/PayoutDashboard";
import { PayoutHistoryTimeline } from "../../client/src/components/royalties/PayoutHistoryTimeline";

describe("cancelled payout history display", () => {
  it("shows cancelled marketplace withdrawals as failed", () => {
    const html = renderToStaticMarkup(
      React.createElement(MarketplacePayoutStatusBadge, { status: "cancelled" }),
    );

    expect(html).toContain("Failed");
    expect(html).not.toContain("cancelled");
    expect(html).not.toContain("Pending");
  });

  it("shows royalty cancellations as terminal failures without retry", () => {
    const html = renderToStaticMarkup(
      React.createElement(PayoutHistoryTimeline, {
        payouts: [
          {
            id: "withdrawal-cancelled",
            amount: 25,
            currency: "USD",
            status: "cancelled",
            type: "standard",
            requestedAt: new Date("2026-12-22T12:00:00.000Z"),
          },
        ],
        onRetry: vi.fn(),
        showInstantPayoutInfo: false,
      }),
    );

    expect(html).toContain("Failed");
    expect(html).toContain("Withdrawal cancelled.");
    expect(html).toContain("This withdrawal is final and cannot be retried.");
    expect(html).not.toContain("Pending");
    expect(html).not.toContain("Retry Payout");
  });
});
