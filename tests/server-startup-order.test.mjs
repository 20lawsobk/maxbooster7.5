import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { URL } from "node:url";

const entrypoint = fs.readFileSync(
  new URL("../server/index.ts", import.meta.url),
  "utf8",
);

test("the web listener opens before startup waits for local PDIM recovery", () => {
  const listener = entrypoint.indexOf("httpServer.listen(");
  const pdimStart = entrypoint.indexOf("startLocalPdimServer()", listener);
  const startup = entrypoint.indexOf("(async () => {", listener);
  const pdimGate = entrypoint.indexOf("await localPdimReady;", startup);
  const bootStatus = entrypoint.indexOf('app.get("/api/boot-status"');
  const routeImports = entrypoint.indexOf('import("./routes.js")', pdimGate);

  assert.ok(listener >= 0, "the app listener must be present");
  assert.ok(pdimStart > listener, "PDIM recovery must begin only after the web socket binds");
  assert.ok(startup > listener, "async startup must begin after the early listener");
  assert.ok(pdimGate > startup, "PDIM recovery must be awaited inside deferred startup");
  assert.ok(bootStatus > listener && bootStatus < pdimGate, "boot status must remain available during recovery");
  assert.ok(routeImports > pdimGate, "API route initialization must wait for PDIM recovery");
  assert.doesNotMatch(entrypoint, /^\s*await startLocalPdimServer\(\);/m);
});
