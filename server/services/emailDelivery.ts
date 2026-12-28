/**
 * One way to send an email that must not get lost.
 *
 * A provider hiccup is tried again at once. If the provider stays away, the
 * complete email goes to the durable queue, whose worker keeps trying for
 * several hours. Every attempt carries the same key, so Resend delivers it once
 * even when an earlier attempt did arrive and only its answer was lost.
 */
import { randomUUID } from "node:crypto";
import { logger } from "../logger.js";
import { requireRetrySafeEmailJob } from "../workers/emailProviderAck.js";
import { sendEmailOnce, type EmailAcceptanceProvider } from "./emailSendOnce.js";

export interface EmailContent {
  to: string | string[];
  from: string;
  subject: string;
  html?: string;
  text?: string;
}
/** "queued" is a promise to keep trying, not a delivery. */
export type EmailOutcome = { status: "accepted" | "queued" } | { status: "failed"; error: string };

type QueueEmail = (jobId: string, email: EmailContent) => Promise<unknown>;
const toDurableQueue: QueueEmail = async (jobId, email) => {
  const { queueService } = await import("./queueService.js");
  return queueService.addEmailJob(email, undefined, jobId);
};

export async function deliverEmail(
  provider: EmailAcceptanceProvider | null,
  email: EmailContent,
  options: { queue?: QueueEmail | null; delaysMs?: number[]; queueWithinMs?: number } = {},
): Promise<EmailOutcome> {
  const { queue = toDurableQueue, delaysMs = [400, 1_200], queueWithinMs = 10_000 } = options;
  const jobId = `direct_${randomUUID()}`;
  const operationKey = requireRetrySafeEmailJob(jobId, Date.now());

  let error = "";
  for (let attempt = 0; ; attempt++) {
    const result = await sendEmailOnce(provider, { operationKey, ...email });
    if (result.status === "accepted") return { status: "accepted" };
    error = result.error;
    // A wrong address or a wrong key stays wrong; asking again cannot help.
    if (result.status === "rejected" && !result.retryable) return { status: "failed", error };
    if (attempt >= delaysMs.length) break;
    await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
  }

  if (!queue) return { status: "failed", error };
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      queue(jobId, email),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("the queue did not answer")), queueWithinMs); }),
    ]);
    logger.warn({ jobId, error }, "Email provider is unavailable; the email is queued and will be tried again");
    return { status: "queued" };
  } catch (queueError) {
    logger.error({ err: queueError, error }, "Email could neither be sent nor queued");
    return { status: "failed", error };
  } finally {
    clearTimeout(timer);
  }
}
