import { describe, expect, it, vi } from "vitest";
import { sendThroughRestart, wasNeverSent } from "../../server/lib/maxcoreRestart.js";

const refused = () => Object.assign(new TypeError("fetch failed"), {
  cause: { code: "ECONNREFUSED" },
});

describe("requests during a MaxCore restart", () => {
  it("recognizes only a refused connection as never sent", () => {
    expect(wasNeverSent(refused())).toBe(true);
    expect(wasNeverSent({ cause: { errors: [{ code: "ECONNREFUSED" }] } })).toBe(true);
    for (const code of ["ECONNRESET", "UND_ERR_SOCKET", "ETIMEDOUT"]) {
      expect(wasNeverSent({ cause: { code } })).toBe(false);
    }
    expect(wasNeverSent(null)).toBe(false);
    expect(wasNeverSent(new Error("ECONNREFUSED"))).toBe(false);
  });

  it("sends the request once MaxCore is back", async () => {
    const send = vi.fn()
      .mockRejectedValueOnce(refused())
      .mockRejectedValueOnce(refused())
      .mockResolvedValueOnce("created");
    expect(await sendThroughRestart(send, 1_000, 5)).toBe("created");
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("never repeats a request that may have been received", async () => {
    const dropped = Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } });
    const send = vi.fn().mockRejectedValue(dropped);
    await expect(sendThroughRestart(send, 1_000, 5)).rejects.toBe(dropped);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("waits once per outage, not once per request", async () => {
    const down = vi.fn(async () => { throw refused(); });
    await sendThroughRestart(async () => "up");
    await expect(sendThroughRestart(down, 60, 10)).rejects.toThrow("fetch failed");
    down.mockClear();
    await expect(sendThroughRestart(down, 60, 10)).rejects.toThrow("fetch failed");
    expect(down).toHaveBeenCalledTimes(1);
    await sendThroughRestart(async () => "back");
    await expect(sendThroughRestart(down, 60, 10)).rejects.toThrow("fetch failed");
    expect(down.mock.calls.length).toBeGreaterThan(2);
  });

  it("stops waiting at its limit, and does not wait at all with no limit left", async () => {
    const send = vi.fn().mockImplementation(async () => { throw refused(); });
    await sendThroughRestart(async () => "up");
    await expect(sendThroughRestart(send, 40, 10)).rejects.toThrow("fetch failed");
    expect(send.mock.calls.length).toBeGreaterThan(1);
    send.mockClear();
    await expect(sendThroughRestart(send, 0, 10)).rejects.toThrow("fetch failed");
    expect(send).toHaveBeenCalledTimes(1);
  });
});
