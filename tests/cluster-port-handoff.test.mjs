import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { releasePrimaryPortWhenWorkersListen } from "../server/clusterPortHandoff.ts";

function setup(workerCount = 2, primaryPort = 5000) {
  const cluster = new EventEmitter();
  let closeCount = 0;
  let closeIdleCount = 0;
  let releasedCount = 0;
  let reopenCount = 0;
  const primaryServer = {
    close(callback) {
      closeCount++;
      callback?.();
    },
    closeIdleConnections() {
      closeIdleCount++;
    },
  };
  releasePrimaryPortWhenWorkersListen(
    cluster,
    primaryServer,
    workerCount,
    primaryPort,
    () => releasedCount++,
    () => reopenCount++,
  );
  return {
    cluster,
    get reopenCount() { return reopenCount; },
    get closeCount() { return closeCount; },
    get closeIdleCount() { return closeIdleCount; },
    get releasedCount() { return releasedCount; },
  };
}

test("primary liveness remains until all workers listen on the public port", () => {
  const state = setup();
  const workers = [{ id: 1 }, { id: 2 }];

  state.cluster.emit("online", workers[0]);
  assert.equal(state.closeCount, 0, "process online is not readiness");

  state.cluster.emit("listening", workers[0], { port: 8090 });
  assert.equal(state.closeCount, 0, "internal service listeners do not count");

  state.cluster.emit("listening", workers[0], { port: 5000 });
  state.cluster.emit("listening", workers[0], { port: 5000 });
  assert.equal(state.closeCount, 0, "duplicate events from one worker count once");

  state.cluster.emit("listening", workers[1], { port: 5000 });
  assert.equal(state.closeCount, 1);
  assert.equal(state.releasedCount, 1);
});

test("an exited worker does not satisfy the listening-worker threshold", () => {
  const state = setup();
  const first = { id: 1 };
  const replacement = { id: 3 };

  state.cluster.emit("listening", first, { port: 5000 });
  state.cluster.emit("exit", first);
  state.cluster.emit("listening", replacement, { port: 5000 });

  assert.equal(state.closeCount, 0);
  state.cluster.emit("listening", { id: 2 }, { port: 5000 });
  assert.equal(state.closeCount, 1);
  assert.equal(state.releasedCount, 1);
});

test("primary port release rejects a non-positive worker count", () => {
  const cluster = new EventEmitter();
  assert.throws(
    () => releasePrimaryPortWhenWorkersListen(cluster, { close() {} }, 0, 5000, () => {}),
    /workerCount must be a positive integer/,
  );
});

test("primary port releases via worker:listening IPC when reusePort skips cluster listening events", () => {
  const state = setup(2, 5000);
  const w1 = { id: 1 };
  const w2 = { id: 2 };

  // Unrelated messages and wrong ports must be ignored
  state.cluster.emit("message", w1, { type: "other", port: 5000 });
  state.cluster.emit("message", w1, { type: "worker:listening", port: 8090 });
  assert.equal(state.closeCount, 0);

  state.cluster.emit("message", w1, { type: "worker:listening", port: 5000 });
  state.cluster.emit("message", w1, { type: "worker:listening", port: 5000 });
  assert.equal(state.closeCount, 0, "duplicate IPC from one worker counts once");

  state.cluster.emit("message", w2, { type: "worker:listening", port: 5000 });
  assert.equal(state.closeCount, 1);
  assert.equal(state.closeIdleCount, 1, "idle keep-alive sockets must be closed on handoff");
  assert.equal(state.releasedCount, 1);
});

test("the primary answers again when the last worker is gone, until one is back", () => {
  const state = setup(2);
  state.cluster.emit("message", { id: 1 }, { type: "worker:listening", port: 5000 });
  state.cluster.emit("message", { id: 2 }, { type: "worker:listening", port: 5000 });
  assert.equal(state.closeCount, 1);

  state.cluster.emit("exit", { id: 1 });
  assert.equal(state.reopenCount, 0, "the other worker still answers");
  state.cluster.emit("message", { id: 2 }, { type: "worker:closing" });
  assert.equal(state.reopenCount, 1, "a worker that stops taking visitors does not count");
  state.cluster.emit("exit", { id: 2 });
  assert.equal(state.reopenCount, 1);

  state.cluster.emit("message", { id: 3 }, { type: "worker:listening", port: 5000 });
  assert.equal(state.closeCount, 2, "one worker is enough to take over again");
});
