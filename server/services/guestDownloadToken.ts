import crypto from "node:crypto";

export type GuestOrderTokenScope = "download" | "license";

export const GUEST_FULFILLMENT_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

interface GuestOrderTokenPayload {
  orderId: string;
  scope: GuestOrderTokenScope;
  exp: number;
}

function resolveSigningSecret(explicitSecret?: string): string {
  const secret =
    explicitSecret ||
    process.env.TOKEN_ENCRYPTION_KEY ||
    process.env.SESSION_SECRET;
  if (!secret || secret.length < 16) {
    throw new Error(
      "Guest fulfillment token signing secret is not configured",
    );
  }
  return secret;
}

function signPayload(encodedPayload: string, secret: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(encodedPayload)
    .digest("base64url");
}

export function isGuestBuyerId(userId: unknown): boolean {
  return typeof userId === "string" && userId.startsWith("guest:");
}

export function createGuestOrderToken(params: {
  orderId: string;
  scope: GuestOrderTokenScope;
  ttlSeconds?: number;
  nowMs?: number;
  secret?: string;
}): string {
  if (!params.orderId || typeof params.orderId !== "string") {
    throw new Error("orderId is required to create a guest order token");
  }
  const ttl = params.ttlSeconds ?? GUEST_FULFILLMENT_TTL_SECONDS;
  if (!Number.isFinite(ttl) || ttl <= 0) {
    throw new Error("ttlSeconds must be a positive number");
  }
  const secret = resolveSigningSecret(params.secret);
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const payload: GuestOrderTokenPayload = {
    orderId: params.orderId,
    scope: params.scope,
    exp: nowSec + Math.floor(ttl),
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const sig = signPayload(encoded, secret);
  return `${encoded}.${sig}`;
}

export function verifyGuestOrderToken(
  token: string,
  expectedOrderId: string,
  expectedScope: GuestOrderTokenScope,
  options?: { nowMs?: number; secret?: string },
):
  | { valid: true; orderId: string; scope: GuestOrderTokenScope; exp: number }
  | { valid: false; reason: string } {
  if (!token || typeof token !== "string") {
    return { valid: false, reason: "Missing token" };
  }
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0 || dotIdx !== token.lastIndexOf(".")) {
    return { valid: false, reason: "Malformed token" };
  }
  const encoded = token.slice(0, dotIdx);
  const providedSig = token.slice(dotIdx + 1);
  if (!encoded || !providedSig) {
    return { valid: false, reason: "Malformed token" };
  }

  let secret: string;
  try {
    secret = resolveSigningSecret(options?.secret);
  } catch {
    return { valid: false, reason: "Signing secret unavailable" };
  }

  const expectedSig = signPayload(encoded, secret);
  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return { valid: false, reason: "Invalid token signature" };
  }

  let payload: Partial<GuestOrderTokenPayload>;
  try {
    payload = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as Partial<GuestOrderTokenPayload>;
  } catch {
    return { valid: false, reason: "Invalid token payload" };
  }

  if (
    typeof payload.orderId !== "string" ||
    typeof payload.scope !== "string" ||
    typeof payload.exp !== "number"
  ) {
    return { valid: false, reason: "Incomplete token payload" };
  }

  if (payload.orderId !== expectedOrderId) {
    return { valid: false, reason: "Token order mismatch" };
  }
  if (payload.scope !== expectedScope) {
    return { valid: false, reason: "Token scope mismatch" };
  }

  const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
  if (nowSec >= payload.exp) {
    return { valid: false, reason: "Token expired" };
  }

  return {
    valid: true,
    orderId: payload.orderId,
    scope: payload.scope as GuestOrderTokenScope,
    exp: payload.exp,
  };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return ch;
    }
  });
}

export interface GuestPurchaseEmailInput {
  beatTitle: string;
  producerName: string;
  licenseType: string;
  amount: number;
  currency?: string;
  orderId: string;
  downloadUrl: string;
  licenseUrl: string;
  features?: string[];
  duration?: string;
  expiresDays?: number;
}

export function buildGuestPurchaseEmail(input: GuestPurchaseEmailInput): {
  subject: string;
  html: string;
  text: string;
} {
  const currency = (input.currency || "usd").toUpperCase();
  const formattedAmount =
    currency === "USD"
      ? `$${input.amount.toFixed(2)}`
      : `${input.amount.toFixed(2)} ${currency}`;
  const licenseLabel =
    input.licenseType.charAt(0).toUpperCase() + input.licenseType.slice(1);
  const expiresDays = input.expiresDays ?? 7;
  const features = input.features?.length ? input.features : [];

  const subject = `Your Beat Download & License Receipt — ${input.beatTitle}`;

  const featureHtml = features.length
    ? `<ul style="margin:8px 0 0 18px;padding:0;color:#334155;">${features
        .map((f) => `<li style="margin:4px 0;">${escapeHtml(f)}</li>`)
        .join("")}</ul>`
    : "";

  const html = `<!doctype html>
<html>
<body style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:24px;">
  <div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
    <div style="background:#0f172a;color:#ffffff;padding:24px;">
      <h1 style="margin:0;font-size:20px;">Thank you for your beat purchase!</h1>
      <p style="margin:8px 0 0;color:#cbd5e1;font-size:14px;">Order #${escapeHtml(input.orderId)}</p>
    </div>
    <div style="padding:24px;">
      <p style="margin:0 0 16px;font-size:15px;">Your payment for <strong>${escapeHtml(input.beatTitle)}</strong> by <strong>${escapeHtml(input.producerName)}</strong> is confirmed.</p>
      <div style="background:#f1f5f9;border-radius:8px;padding:16px;margin-bottom:20px;">
        <p style="margin:0 0 6px;font-size:14px;"><strong>License Tier:</strong> ${escapeHtml(licenseLabel)} License</p>
        <p style="margin:0 0 6px;font-size:14px;"><strong>Amount Paid:</strong> ${escapeHtml(formattedAmount)}</p>
        ${input.duration ? `<p style="margin:0 0 6px;font-size:14px;"><strong>Duration:</strong> ${escapeHtml(input.duration)}</p>` : ""}
        ${featureHtml}
      </div>
      <div style="margin:24px 0;">
        <a href="${escapeHtml(input.downloadUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:8px;margin-right:12px;">Download Beat Audio</a>
        <a href="${escapeHtml(input.licenseUrl)}" style="display:inline-block;background:#0f172a;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:8px;">View License Receipt</a>
      </div>
      <p style="margin:16px 0 0;font-size:12px;color:#64748b;">For your security, these download and license links expire in ${expiresDays} days. Please save your audio file and print or save your license receipt for your records.</p>
    </div>
  </div>
</body>
</html>`;

  const featureText = features.length
    ? `\nLicense Includes:\n${features.map((f) => `  - ${f}`).join("\n")}\n`
    : "";

  const text = [
    `Thank you for your beat purchase!`,
    ``,
    `Order ID: ${input.orderId}`,
    `Beat: ${input.beatTitle}`,
    `Producer: ${input.producerName}`,
    `License Tier: ${licenseLabel} License`,
    `Amount Paid: ${formattedAmount}`,
    ...(input.duration ? [`Duration: ${input.duration}`] : []),
    featureText,
    `Download Beat Audio (expires in ${expiresDays} days):`,
    input.downloadUrl,
    ``,
    `View / Print License Receipt (expires in ${expiresDays} days):`,
    input.licenseUrl,
    ``,
    `Please download your beat and save your license receipt for your records.`,
  ].join("\n");

  return { subject, html, text };
}
