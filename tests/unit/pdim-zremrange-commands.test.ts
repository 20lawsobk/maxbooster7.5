import { describe, expect, it } from "vitest";
import { RedisStore } from "../../external/pdim/artifacts/api-server/src/redis/store.js";

describe("PDIM RedisStore ZREMRANGEBYRANK / ZREMRANGEBYSCORE", () => {
  it("removes sorted set members by rank with positive and negative indices and cleans up empty keys", () => {
    const store = new RedisStore("test", "zremrangebyrank test");
    store.execSync("ZADD", ["bull:q:completed", "1", "a", "2", "b", "3", "c", "4", "d", "5", "e"]);

    // Negative stop index (BullMQ retention trim pattern: keep last 2 -> remove 0..-3)
    expect(store.execSync("ZREMRANGEBYRANK", ["bull:q:completed", "0", "-3"])).toBe(3);
    expect(store.execSync("ZRANGE", ["bull:q:completed", "0", "-1"])).toEqual(["d", "e"]);
    expect(store.execSync("ZSCORE", ["bull:q:completed", "a"])).toBeNull();
    expect(store.execSync("ZSCORE", ["bull:q:completed", "d"])).toBe("4");

    // Out-of-bounds range removes nothing
    expect(store.execSync("ZREMRANGEBYRANK", ["bull:q:completed", "10", "20"])).toBe(0);

    // Removing remaining members deletes the key
    expect(store.execSync("ZREMRANGEBYRANK", ["bull:q:completed", "0", "-1"])).toBe(2);
    expect(store.execSync("EXISTS", ["bull:q:completed"])).toBe(0);

    // Missing key returns 0
    expect(store.execSync("ZREMRANGEBYRANK", ["missing:zset", "0", "-1"])).toBe(0);
  });

  it("removes sorted set members by score including exclusive bounds", () => {
    const store = new RedisStore("test", "zremrangebyscore test");
    store.execSync("ZADD", ["scores", "10", "m1", "20", "m2", "30", "m3", "40", "m4"]);

    expect(store.execSync("ZREMRANGEBYSCORE", ["scores", "(10", "30"])).toBe(2);
    expect(store.execSync("ZRANGE", ["scores", "0", "-1"])).toEqual(["m1", "m4"]);
    expect(store.execSync("ZSCORE", ["scores", "m2"])).toBeNull();
    expect(store.execSync("ZREMRANGEBYSCORE", ["scores", "-inf", "+inf"])).toBe(2);
    expect(store.execSync("EXISTS", ["scores"])).toBe(0);
  });

  it("executes ZREMRANGEBYRANK inside Lua EVAL scripts (BullMQ worker cleanup)", async () => {
    const store = new RedisStore("test", "lua zremrangebyrank test");
    store.execSync("ZADD", ["bull:auto:completed", "1", "j1", "2", "j2", "3", "j3"]);

    const removed = await store.exec("EVAL", [
      "return redis.call('ZREMRANGEBYRANK', KEYS[1], 0, -2)",
      "1",
      "bull:auto:completed",
    ]);
    expect(removed).toBe(2);
    expect(store.execSync("ZRANGE", ["bull:auto:completed", "0", "-1"])).toEqual(["j3"]);
  });
});
