import { describe, expect, it, vi } from "vitest";
import { isPlainRead, readTwiceIfBroken, retryConnections } from "../../server/lib/resilientPool.js";

const broken = () => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
const client = { release: vi.fn(), query: vi.fn() };
const quick = { sleep: async () => {} };

describe("database connections", () => {
  it("survives a short interruption without the caller noticing", async () => {
    const connect = vi.fn().mockRejectedValueOnce(broken()).mockRejectedValueOnce(broken()).mockResolvedValue(client);
    const pool = retryConnections({ connect }, quick);
    await expect(pool.connect()).resolves.toBe(client);
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it("serves the callback form, which pool.query uses", async () => {
    const pool = retryConnections({ connect: vi.fn().mockRejectedValueOnce(broken()).mockResolvedValue(client) }, quick);
    const [error, given, release] = await new Promise<any[]>((resolve) => pool.connect((...args: any[]) => resolve(args)));
    expect([error, given, release]).toEqual([undefined, client, client.release]);
  });

  it("reports a real problem at once", async () => {
    const connect = vi.fn().mockRejectedValue(Object.assign(new Error("password authentication failed"), { code: "28P01" }));
    await expect(retryConnections({ connect }, quick).connect()).rejects.toThrow("password");
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("does not make everybody wait through the same retries while the database is down", async () => {
    let time = 0;
    const connect = vi.fn().mockRejectedValue(broken());
    const pool = retryConnections({ connect }, { ...quick, now: () => time });
    await expect(pool.connect()).rejects.toThrow("ECONNREFUSED");
    expect(connect).toHaveBeenCalledTimes(4);
    await expect(pool.connect()).rejects.toThrow("ECONNREFUSED");
    expect(connect).toHaveBeenCalledTimes(5);
    time = 5_000;
    connect.mockResolvedValue(client);
    await expect(pool.connect()).resolves.toBe(client);
  });

  it("reads from the primary while the replica is away, then returns to it", async () => {
    let time = 0;
    const replica = vi.fn().mockRejectedValue(broken());
    const primary = vi.fn().mockResolvedValue("primary client");
    const pool = retryConnections({ connect: replica }, { fallback: { connect: primary }, now: () => time });
    await expect(pool.connect()).resolves.toBe("primary client");
    await expect(pool.connect()).resolves.toBe("primary client");
    expect(replica).toHaveBeenCalledTimes(1);
    time = 30_000;
    replica.mockResolvedValue(client);
    await expect(pool.connect()).resolves.toBe(client);
  });

  it("repeats only reads that change nothing", async () => {
    expect(isPlainRead('select "id" from "users" where "id" = $1')).toBe(true);
    for (const sql of [
      "insert into posts values ($1)", "update posts set a = 1", "delete from posts", "begin",
      "select * from jobs for update skip locked", "select pg_try_advisory_lock(1) from x", "select nextval('a') from b",
      "with gone as (delete from a returning *) select * from gone", "select run_payout()", "select 1 from a; delete from a",
    ]) expect(isPlainRead(sql), sql).toBe(false);

    const lost = () => new Error("Connection terminated unexpectedly");
    const read = vi.fn().mockRejectedValueOnce(lost()).mockResolvedValue("rows");
    await expect(readTwiceIfBroken("select a from b", read)).resolves.toBe("rows");
    const write = vi.fn().mockRejectedValue(lost());
    await expect(readTwiceIfBroken("insert into a values (1)", write)).rejects.toThrow("terminated");
    expect(write).toHaveBeenCalledTimes(1);
    const wrong = vi.fn().mockRejectedValue(new Error("syntax error"));
    await expect(readTwiceIfBroken("select a from b", wrong)).rejects.toThrow("syntax");
    expect(wrong).toHaveBeenCalledTimes(1);
  });
});
