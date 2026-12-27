import { AlertEmailTransportError, type AlertEmailMessage } from "./sendgridAlertTransport.js";

const address = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/u;

/** Sends the owner's warning emails through Resend, the service customer email already uses. */
export async function sendResendAlert(
  message: AlertEmailMessage,
  apiKey: string,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ accepted: true }> {
  const to = [...new Set(message.to)];
  if (!apiKey.trim() || /[\r\n]/.test(apiKey) || !to.length || to.length > 100 || ![...to, message.from].every((item) => address.test(item)) ||
      !message.subject.trim() || /[\r\n]/.test(message.subject) || !message.text.trim() || !message.html.trim()) {
    throw new AlertEmailTransportError("Invalid Resend alert request");
  }
  // One email each, so recipients never see one another.
  const { from, subject, text, html } = message;
  try {
    const response = await (options.fetch ?? globalThis.fetch)("https://api.resend.com/emails/batch", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(to.map((email) => ({ from, to: [email], subject, text, html }))),
    });
    // Never log or keep the provider's reply: it could repeat private details.
    await response.body?.cancel();
    if (response.status !== 200) throw new AlertEmailTransportError(`Resend rejected alert (HTTP ${response.status})`);
    return { accepted: true };
  } catch (error) {
    if (error instanceof AlertEmailTransportError) throw error;
    throw new AlertEmailTransportError("Resend alert request failed");
  }
}
