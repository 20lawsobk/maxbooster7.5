/**
 * Signed first-party ad tracking tokens.
 *
 * Every click, impression, and conversion link is signed by this server with
 * an HMAC. There is no third-party tracking domain: the link points at the
 * app's own /api/ad-tracking routes, which verify the signature before any
 * write. A forged or expired token is rejected, never partially trusted.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type TrackingKind = "click" | "impression" | "conversion";

export interface TrackingTokenPayload {
  userId: string;
  campaignId: string;
  creativeId: string;
  platform: string;
  kind: TrackingKind;
  expiresAt: number;
  nonce: string;
}

const TOKEN_VERSION = "ad1";
const MIN_SECRET_LENGTH = 32;
const MAX_ID_LENGTH = 128;

function trackingSecret(): Buffer {
  const candidates = [
    process.env.AD_TRACKING_SECRET,
    process.env.SESSION_SECRET,
    process.env.JWT_SECRET,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length >= MIN_SECRET_LENGTH) {
      return Buffer.from(candidate, "utf8");
    }
  }
  throw new Error(
    "AD_TRACKING_SECRET (or SESSION_SECRET/JWT_SECRET of at least 32 characters) must be configured for first-party ad tracking",
  );
}

function safeId(value: string, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ID_LENGTH) {
    throw new Error(`Invalid ${label} in tracking token`);
  }
  if (!/^[A-Za-z0-9:_-]+$/.test(value)) {
    throw new Error(`Invalid characters in ${label} tracking token`);
  }
  return value;
}

function signature(encoded: string): string {
  return createHmac("sha256", trackingSecret())
    .update(encoded)
    .digest("base64url");
}

export function signTrackingToken(
  input: {
    userId: string;
    campaignId: string;
    creativeId: string;
    platform: string;
    kind: TrackingKind;
    ttlSeconds?: number;
  },
  now = Date.now(),
): string {
  const payload: TrackingTokenPayload = {
    userId: safeId(input.userId, "user"),
    campaignId: safeId(input.campaignId, "campaign"),
    creativeId: safeId(input.creativeId, "creative"),
    platform: safeId(input.platform.toLowerCase(), "platform"),
    kind: input.kind,
    expiresAt: now + Math.max(60, input.ttlSeconds ?? 60 * 60 * 24 * 90) * 1000,
    nonce: randomBytes(8).toString("base64url"),
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  return `${TOKEN_VERSION}.${encoded}.${signature(encoded)}`;
}

export function verifyTrackingToken(
  token: string,
  options: { kind?: TrackingKind; now?: number } = {},
): TrackingTokenPayload | null {
  if (typeof token !== "string" || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) return null;
  const [, encoded, supplied] = parts;
  const expected = signature(encoded);
  const suppliedBuffer = Buffer.from(supplied, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  if (suppliedBuffer.length !== expectedBuffer.length) return null;
  if (!timingSafeEqual(suppliedBuffer, expectedBuffer)) return null;

  let payload: TrackingTokenPayload;
  try {
    payload = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as TrackingTokenPayload;
  } catch {
    return null;
  }
  if (
    !payload ||
    typeof payload.userId !== "string" ||
    typeof payload.campaignId !== "string" ||
    typeof payload.creativeId !== "string" ||
    typeof payload.platform !== "string" ||
    typeof payload.expiresAt !== "number" ||
    typeof payload.nonce !== "string"
  ) {
    return null;
  }
  if (options.kind && payload.kind !== options.kind) return null;
  if (payload.expiresAt <= (options.now ?? Date.now())) return null;
  return payload;
}

/**
 * Absolute base URL used in posts. Public delivery needs a real public origin;
 * a relative path would not work on a social profile.
 */
export function getPublicTrackingOrigin(): string | null {
  const deployment = process.env.REPLIT_DEPLOYMENT_URL
    ? `https://${process.env.REPLIT_DEPLOYMENT_URL}`
    : undefined;
  const workspace = process.env.REPLIT_DEV_DOMAIN
    ? `https://${process.env.REPLIT_DEV_DOMAIN}`
    : undefined;
  for (const candidate of [
    process.env.PUBLIC_APP_URL,
    process.env.APP_URL,
    process.env.BASE_URL,
    deployment,
    workspace,
  ]) {
    if (!candidate) continue;
    try {
      const url = new URL(candidate);
      if (url.protocol === "https:" || url.protocol === "http:") {
        return url.origin;
      }
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

export function buildClickUrl(token: string, origin = getPublicTrackingOrigin()): string | null {
  if (!origin) return null;
  return `${origin}/api/ad-tracking/click/${encodeURIComponent(token)}`;
}

export function buildImpressionPixelUrl(
  token: string,
  origin = getPublicTrackingOrigin(),
): string | null {
  if (!origin) return null;
  return `${origin}/api/ad-tracking/pixel/${encodeURIComponent(token)}.gif`;
}
