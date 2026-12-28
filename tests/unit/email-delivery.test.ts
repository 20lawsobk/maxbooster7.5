import { describe, expect, it, vi } from "vitest";

vi.mock("../../server/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { deliverEmail } = await import("../../server/services/emailDelivery.js");
const { requireRetrySafeEmailJob } = await import("../../server/workers/emailProviderAck.js");

const email = { to: "fan@example.test", from: "Max <hi@example.test>", subject: "Hello", html: "<p>Hi</p>", text: "Hi" };
const accepted = { data: { id: "m1" }, error: null };
const refusal = (statusCode: number, name = "") => ({ data: null, error: { statusCode, name, message: `refused ${statusCode}` } });
const setup = (...answers: unknown[]) => {
  const send = vi.fn(async (_email: unknown, _options: { idempotencyKey: string }) => {
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const queue = vi.fn(async () => ({}));
  return { send, queue, deliver: () => deliverEmail({ emails: { send } }, email, { queue, delaysMs: [0, 0] }) };
};

describe("email delivery", () => {
  it("tries again at once, with the same key", async () => {
    const { send, queue, deliver } = setup(new Error("fetch failed"), refusal(503), accepted);
    await expect(deliver()).resolves.toEqual({ status: "accepted" });
    expect(new Set(send.mock.calls.map(([, options]) => options.idempotencyKey)).size).toBe(1);
    expect(queue).not.toHaveBeenCalled();
  });

  it("puts the complete email in the durable queue when the provider stays away", async () => {
    const { send, queue, deliver } = setup(refusal(500));
    await expect(deliver()).resolves.toEqual({ status: "queued" });
    const [jobId, queued] = queue.mock.calls[0] as unknown as [string, unknown];
    expect(queued).toEqual(email);
    // The worker derives its key from the job id; the provider must see the same one.
    expect(send.mock.calls[0][1].idempotencyKey).toBe(requireRetrySafeEmailJob(jobId, Date.now()));
  });

  it("waits out a limit on emails per second or per day", async () => {
    await expect(setup(refusal(429, "daily_quota_exceeded")).deliver()).resolves.toEqual({ status: "queued" });
  });

  it("does not repeat what cannot succeed", async () => {
    const { send, queue, deliver } = setup(refusal(422, "validation_error"));
    await expect(deliver()).resolves.toEqual({ status: "failed", error: "refused 422" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(queue).not.toHaveBeenCalled();
  });

  it("claims nothing when the queue is unavailable too", async () => {
    const { queue, deliver } = setup(refusal(500));
    queue.mockRejectedValue(new Error("store is down"));
    await expect(deliver()).resolves.toMatchObject({ status: "failed" });
    queue.mockImplementation(() => new Promise(() => {}));
    await expect(deliverEmail({ emails: { send: async () => refusal(500) } }, email, { queue, delaysMs: [], queueWithinMs: 5 }))
      .resolves.toMatchObject({ status: "failed" });
  });
});
