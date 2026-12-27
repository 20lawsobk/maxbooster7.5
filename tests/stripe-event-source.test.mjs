import assert from "node:assert/strict";
import test from "node:test";
import { fromExpectedAccount, webhookSecrets } from "../server/safety/stripeEventSource.ts";

test("payout news counts only from an artist's account, and sales only from ours", () => {
  for (const type of ["account.updated", "payout.paid", "payout.failed", "payout.canceled"]) {
    assert.equal(fromExpectedAccount({ type, account: "acct_artist" }), true, type);
    assert.equal(fromExpectedAccount({ type }), false, type);
  }
  for (const type of ["checkout.session.completed", "customer.subscription.updated", "invoice.paid", "charge.refunded", "transfer.created"]) {
    assert.equal(fromExpectedAccount({ type }), true, type);
    assert.equal(fromExpectedAccount({ type, account: "acct_artist" }), false, type);
  }
});

test("either webhook secret is enough, and empty ones are ignored", () => {
  assert.deepEqual(webhookSecrets({ STRIPE_WEBHOOK_SECRET: "a", STRIPE_CONNECT_WEBHOOK_SECRET: "b" }), ["a", "b"]);
  assert.deepEqual(webhookSecrets({ STRIPE_WEBHOOK_SECRET: "", STRIPE_CONNECT_WEBHOOK_SECRET: "b" }), ["b"]);
  assert.deepEqual(webhookSecrets(undefined), []);
});
