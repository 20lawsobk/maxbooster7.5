import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const { CircuitBreaker, isServiceFault } = await import("../../server/services/circuitBreaker.js");

const breakers: Array<{ destroy(): void }> = [];
const breaker = () => {
  const made = new CircuitBreaker({ name: "test", failureThreshold: 3, resetTimeout: 20, monitorInterval: 60_000, timeout: 1_000, successThreshold: 2 });
  breakers.push(made);
  return made;
};
const fails = (error: unknown) => async () => { throw error; };

describe("one customer's problem", () => {
  afterEach(() => { for (const made of breakers.splice(0)) made.destroy(); });

  it("never switches the service off for the others", async () => {
    const stripe = breaker();
    for (let i = 0; i < 20; i++) {
      await expect(stripe.execute(fails(Object.assign(new Error("Your card was declined."), { statusCode: 402 })))).rejects.toThrow("declined");
    }
    await expect(stripe.execute(async () => "paid")).resolves.toBe("paid");
    expect(stripe.getState()).toBe("CLOSED");
  });

  it("still rests a service that is really down, and comes back by itself", async () => {
    const service = breaker();
    for (let i = 0; i < 3; i++) await expect(service.execute(fails(Object.assign(new Error("bad gateway"), { response: { status: 502 } })))).rejects.toThrow();
    await expect(service.execute(async () => "x")).rejects.toThrow("temporarily unavailable");
    await new Promise((resolve) => setTimeout(resolve, 30));
    await service.execute(async () => "x");
    // Even a refusal proves that the service answers again.
    await service.execute(fails(Object.assign(new Error("expired"), { code: 401 }))).catch(() => {});
    expect(service.getState()).toBe("CLOSED");
  });

  it("knows the shapes that providers use", () => {
    for (const error of [{ response: { status: 401 } }, { statusCode: 402 }, { status: 404 }, { code: 403 }]) expect(isServiceFault(error)).toBe(false);
    for (const error of [{ response: { status: 503 } }, { statusCode: 429 }, { code: "ECONNRESET" }, new Error("fetch failed"), undefined]) expect(isServiceFault(error)).toBe(true);
  });
});
