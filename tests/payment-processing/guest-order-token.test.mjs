import assert from "node:assert/strict";
import test from "node:test";
import {
  buildGuestPurchaseEmail,
  createGuestOrderToken,
  verifyGuestOrderToken,
} from "../../server/services/guestDownloadToken.ts";

const SECRET = "guest-order-test-signing-secret";

test("guest order tokens bind the order and allowed action and expire", () => {
  const nowMs = Date.UTC(2026, 3, 1);
  const token = createGuestOrderToken({
    orderId: "order-123",
    scope: "download",
    nowMs,
    ttlSeconds: 60,
    secret: SECRET,
  });

  assert.deepEqual(
    verifyGuestOrderToken(token, "order-123", "download", {
      nowMs: nowMs + 30_000,
      secret: SECRET,
    }),
    {
      valid: true,
      orderId: "order-123",
      scope: "download",
      exp: Math.floor(nowMs / 1000) + 60,
    },
  );
  assert.equal(
    verifyGuestOrderToken(token, "another-order", "download", {
      nowMs,
      secret: SECRET,
    }).valid,
    false,
  );
  assert.equal(
    verifyGuestOrderToken(token, "order-123", "license", {
      nowMs,
      secret: SECRET,
    }).valid,
    false,
  );
  assert.equal(
    verifyGuestOrderToken(token, "order-123", "download", {
      nowMs: nowMs + 60_000,
      secret: SECRET,
    }).valid,
    false,
  );
  assert.equal(
    verifyGuestOrderToken(`${token}tampered`, "order-123", "download", {
      nowMs,
      secret: SECRET,
    }).valid,
    false,
  );
});

test("guest receipt email escapes listing-controlled content and includes both secure links", () => {
  const email = buildGuestPurchaseEmail({
    beatTitle: '<script>alert("x")</script>',
    producerName: "Producer & Co",
    licenseType: "premium",
    amount: 19.99,
    orderId: "order-123",
    downloadUrl: "https://app.invalid/download?token=signed-download",
    licenseUrl: "https://app.invalid/license?token=signed-license",
    features: ["WAV + MP3", "<img src=x onerror=alert(1)>"],
    duration: "2 years",
  });

  assert.match(email.subject, /Your Beat Download & License Receipt/);
  assert.match(email.html, /&lt;script&gt;/);
  assert.doesNotMatch(email.html, /<script>alert/);
  assert.match(email.html, /https:\/\/app\.invalid\/download\?token=signed-download/);
  assert.match(email.html, /https:\/\/app\.invalid\/license\?token=signed-license/);
  assert.match(email.text, /2 years/);
  assert.match(email.text, /WAV \+ MP3/);
});
