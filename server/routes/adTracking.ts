/**
 * Public first-party ad tracking routes.
 *
 * These are the app's own measurement endpoints. Links and pixels point at
 * this origin, every token is HMAC-signed, and every write is idempotent.
 * Nothing here loads a third-party script or calls a vendor.
 */
import { Router, type Request, type Response } from "express";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "../db.js";
import { adCreatives } from "@shared/schema";
import { logger } from "../logger.js";
import {
  verifyTrackingToken,
  type TrackingTokenPayload,
} from "../services/adTrackingToken.js";
import { advertisingAttributionService } from "../services/advertisingAttributionService.js";

const router = Router();

const VISITOR_COOKIE = "mb_ad_vid";
const VISITOR_COOKIE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const TRANSPARENT_GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);
const BOT_PATTERN =
  /bot|crawler|spider|preview|facebookexternalhit|slack|twitterbot|linkedinbot|discordbot|whatsapp|telegrambot/i;

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 48);
}

function visitorId(req: Request, res: Response): string {
  // A signed-in visitor is identified by the app's own session, so a later
  // in-app purchase can be attributed to the click that brought them in.
  const authUser = (req as Request & { user?: { id?: string } }).user;
  if (typeof authUser?.id === "string" && authUser.id.length > 0) {
    return `u:${authUser.id}`.slice(0, 64);
  }
  const cookies = (req as Request & { cookies?: Record<string, string> }).cookies;
  const existing = cookies?.[VISITOR_COOKIE];
  if (typeof existing === "string" && /^[A-Za-z0-9-]{16,64}$/.test(existing)) {
    return existing;
  }
  const created = randomUUID().replace(/-/g, "");
  res.cookie(VISITOR_COOKIE, created, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: VISITOR_COOKIE_MAX_AGE_MS,
    path: "/",
  });
  return created;
}

function isBot(req: Request): boolean {
  return BOT_PATTERN.test(req.get("user-agent") || "");
}

function record(
  payload: TrackingTokenPayload,
  kind: "impression" | "click" | "conversion",
  visitor: string,
  options: { value?: number; dedupe?: string } = {},
) {
  return advertisingAttributionService.recordTouchpoint({
    userId: payload.userId,
    campaignId: payload.campaignId,
    creativeId: payload.creativeId,
    platform: payload.platform,
    kind,
    visitorId: visitor,
    dedupeKey:
      options.dedupe ??
      `${kind}:${hash(`${payload.creativeId}:${payload.campaignId}:${payload.platform}`)}:${visitor}:${Math.floor(Date.now() / 1_800_000)}`,
    value: options.value ?? 0,
    metadata: { tokenNonce: payload.nonce },
  });
}

function safeLandingUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

router.get("/click/:token", async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store, private");
  const token = String(req.params.token || "");
  const payload = verifyTrackingToken(token, { kind: "click" });
  if (!payload) {
    res.status(410).type("text/plain").send("This advertising link is invalid or has expired.");
    return;
  }

  const [creative] = await db
    .select({ landingUrl: adCreatives.landingUrl })
    .from(adCreatives)
    .where(
      and(
        eq(adCreatives.id, payload.creativeId),
        eq(adCreatives.userId, payload.userId),
      ),
    )
    .limit(1);
  const destination = safeLandingUrl(creative?.landingUrl);
  if (!destination) {
    res
      .status(404)
      .type("text/plain")
      .send("This creative does not have a valid landing page.");
    return;
  }

  if (!isBot(req)) {
    const visitor = visitorId(req, res);
    try {
      await record(payload, "click", visitor);
    } catch (error) {
      logger.warn(
        { err: error, campaignId: payload.campaignId },
        "First-party ad click could not be recorded",
      );
    }
  }
  res.redirect(302, destination);
});

router.get("/pixel/:token.gif", async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store, private");
  res.type("image/gif");
  const token = String(req.params.token || "").replace(/\.gif$/i, "");
  const payload = verifyTrackingToken(token, { kind: "impression" });
  if (!payload) {
    res.status(200).send(TRANSPARENT_GIF);
    return;
  }
  if (!isBot(req)) {
    try {
      await record(payload, "impression", visitorId(req, res));
    } catch (error) {
      logger.warn(
        { err: error, campaignId: payload.campaignId },
        "First-party ad impression could not be recorded",
      );
    }
  }
  res.status(200).send(TRANSPARENT_GIF);
});

function authorizedConversion(req: Request): boolean {
  const expectedSecret = process.env.AD_CONVERSION_KEY;
  if (!expectedSecret || expectedSecret.length < 32) return false;
  const supplied = req.get("x-ad-conversion-key") || "";
  const suppliedBuffer = Buffer.from(supplied, "utf8");
  const expectedBuffer = Buffer.from(expectedSecret, "utf8");
  if (suppliedBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(suppliedBuffer, expectedBuffer);
}

/**
 * Server-to-server conversion postback from this app's own checkout.
 * Requires AD_CONVERSION_KEY; without it the route fails explicitly instead
 * of accepting unauthenticated conversions.
 */
router.post("/conversion", async (req: Request, res: Response) => {
  if (!process.env.AD_CONVERSION_KEY || process.env.AD_CONVERSION_KEY.length < 32) {
    res.status(503).json({
      error: "Conversion tracking is not configured on this deployment",
    });
    return;
  }
  if (!authorizedConversion(req)) {
    res.status(401).json({ error: "Invalid conversion key" });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const payload = verifyTrackingToken(String(body.token || ""), {
    kind: "conversion",
  });
  if (!payload) {
    res.status(410).json({ error: "Conversion token is invalid or has expired" });
    return;
  }
  const rawVisitor = typeof body.visitor_id === "string" ? body.visitor_id : "";
  const visitor = /^[A-Za-z0-9-]{16,64}$/.test(rawVisitor)
    ? rawVisitor
    : `srv_${hash(payload.campaignId).slice(0, 24)}`;
  const value = Math.max(0, Math.min(1_000_000, Number(body.value) || 0));
  const eventId =
    typeof body.event_id === "string" && body.event_id.length > 0
      ? body.event_id.slice(0, 64)
      : null;

  try {
    const result = await advertisingAttributionService.recordTouchpoint({
      userId: payload.userId,
      campaignId: payload.campaignId,
      creativeId: payload.creativeId,
      platform: payload.platform,
      kind: "conversion",
      visitorId: visitor,
      dedupeKey: eventId ? `conv:${hash(eventId)}` : `conv:${hash(body.token + ":" + visitor)}`,
      value,
      metadata: { tokenNonce: payload.nonce, eventId },
    });
    res.json({ success: true, recorded: result.recorded });
  } catch (error) {
    logger.warn(
      { err: error, campaignId: payload.campaignId },
      "First-party ad conversion could not be recorded",
    );
    res.status(500).json({ error: "Conversion could not be recorded" });
  }
});

export default router;
