import assert from "node:assert/strict";
import test from "node:test";
import { resolveNeonRealtimeUrl } from "../vite.config.ts";

test("the linked local Realtime endpoint is development-only", () => {
  const localEnvironment = { NEON_REALTIME_URL: "wss://linked-test.example" };

  assert.equal(
    resolveNeonRealtimeUrl("development", {}, localEnvironment),
    "wss://linked-test.example",
  );
  assert.equal(resolveNeonRealtimeUrl("production", {}, localEnvironment), "");
  assert.equal(
    resolveNeonRealtimeUrl(
      "production",
      { VITE_NEON_REALTIME_URL: "wss://production.example" },
      localEnvironment,
    ),
    "wss://production.example",
  );
});
