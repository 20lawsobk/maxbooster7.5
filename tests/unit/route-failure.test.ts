import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { sendFailure } from "../../server/lib/routeFailure.js";

const answer = (error: unknown) => {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  sendFailure(res as never, error);
  return [res.status.mock.calls[0][0], res.json.mock.calls[0][0].code];
};
const named = (name: string, more = {}) => Object.assign(new Error("x"), { name }, more);

describe("what a customer is told when something fails", () => {
  it("separates a wrong request, a short break and our own fault", () => {
    expect(answer(z.object({ a: z.string() }).safeParse({}).error)).toEqual([400, undefined]);
    expect(answer(named("AIUnavailableError", { statusCode: 503 }))).toEqual([503, "AI_UNAVAILABLE"]);
    for (const status of [404, 500, 502, 503]) expect(answer(named("MaxCoreControlError", { status }))).toEqual([503, "AI_UNAVAILABLE"]);
    expect(answer(named("MaxCoreControlError", { status: 422 }))).toEqual([500, undefined]);
    expect(answer(new Error("bug"))).toEqual([500, undefined]);
    expect(answer(undefined)).toEqual([500, undefined]);
  });
});
