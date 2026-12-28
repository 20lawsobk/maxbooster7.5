import assert from "node:assert/strict";
import test from "node:test";
import { register } from "tsx/esm/api";

register(); // server files import each other by their built (.js) names
const { sealNotificationsForUser } = await import("../server/services/neonRealtimeNotifications.ts");

test("notification capabilities are sealed to the requested user", async () => {
  const previous = {
    primary: process.env.NEON_PRIMARY_URL,
    realtimeUrl: process.env.NEON_REALTIME_URL,
    realtimeSecret: process.env.NEON_REALTIME_SECRET,
  };

  process.env.NEON_PRIMARY_URL = "postgresql://test:test@ep-example.us-east-2.aws.neon.tech/neondb";
  process.env.NEON_REALTIME_URL = "wss://realtime.example.invalid";
  process.env.NEON_REALTIME_SECRET = `nrt_live_1${Buffer.alloc(32, 1).toString("base64url")}`;

  try {
    const first = await sealNotificationsForUser("user-one");
    const sameUser = await sealNotificationsForUser("user-one");
    const otherUser = await sealNotificationsForUser("user-two");

    assert.ok(first.capability);
    assert.ok(first.expiresAt > Date.now());
    assert.equal(first.queryFingerprint, sameUser.queryFingerprint);
    assert.notEqual(first.queryFingerprint, otherUser.queryFingerprint);
  } finally {
    if (previous.primary === undefined) delete process.env.NEON_PRIMARY_URL;
    else process.env.NEON_PRIMARY_URL = previous.primary;
    if (previous.realtimeUrl === undefined) delete process.env.NEON_REALTIME_URL;
    else process.env.NEON_REALTIME_URL = previous.realtimeUrl;
    if (previous.realtimeSecret === undefined) delete process.env.NEON_REALTIME_SECRET;
    else process.env.NEON_REALTIME_SECRET = previous.realtimeSecret;
  }
});
