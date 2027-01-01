/**
 * A store's name, handed over by the DNS system's own front door.
 *
 * The front door (tls-proxy, on the DNS system's own machine) accepts any name
 * on the store domain and any artist's own domain, and passes each request on
 * to the app at the app's own address. Whoever hosts the app writes its own
 * "forwarded host" at its entrance, so the name the visitor used is lost on
 * the way, and every store would look like the app's front page.
 *
 * The front door therefore sends the name, and the visitor's address, in a
 * note of its own, signed with the secret it shares with the app
 * (DNS_SYNC_SECRET, the same one the nameserver uses to fetch its records).
 * Only a fresh note signed with that secret counts. Anything else changes
 * nothing: the request is served as the app's own address, exactly as before.
 * The note is removed either way, so nothing further in can take it at its
 * word.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { RequestHandler } from "express";

export const STORE_HOST_HEADER = "x-store-host";
export const STORE_VISITOR_HEADER = "x-store-visitor";
export const STORE_PROOF_HEADER = "x-store-proof";

/** A note older or newer than this (the two clocks may differ a little) is not accepted. */
const FRESH_FOR_S = 300;
/** A secret shorter than this is not a secret. */
export const SHORTEST_SECRET = 16;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** The signature over one note. The front door computes the same (tls-proxy/src/storeHostNote.ts). */
export function storeHostProof(host: string, visitor: string, secret: string, atSeconds: number): string {
  const signature = createHmac("sha256", secret).update(`${atSeconds}\n${host}\n${visitor}`).digest("hex");
  return `${atSeconds}.${signature}`;
}

/** What a valid note says, or null for a note that is missing, malformed, stale or not signed with the secret. */
export function handedOver(
  note: { host?: unknown; visitor?: unknown; proof?: unknown },
  secret: string | undefined,
  nowMs: number = Date.now(),
): { host: string; visitor: string | null } | null {
  if (!secret || secret.length < SHORTEST_SECRET) return null;
  if (typeof note.host !== "string" || typeof note.proof !== "string") return null;
  const host = note.host;
  if (!HOST.test(host)) return null;
  const visitor = typeof note.visitor === "string" ? note.visitor : "";
  if (visitor !== "" && isIP(visitor) === 0) return null;
  const dot = note.proof.indexOf(".");
  const stamp = dot > 0 ? note.proof.slice(0, dot) : "";
  if (!/^\d{9,11}$/.test(stamp)) return null;
  const at = Number(stamp);
  if (Math.abs(nowMs / 1000 - at) > FRESH_FOR_S) return null;
  const expected = Buffer.from(storeHostProof(host, visitor, secret, at), "utf8");
  const given = Buffer.from(note.proof, "utf8");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return { host, visitor: visitor === "" ? null : visitor };
}

/**
 * Runs before anything reads the request's host. With a valid note the
 * request is treated as having arrived on the store's own name, from the
 * visitor's own address.
 */
export const storeHostHandoff: RequestHandler = (req, _res, next) => {
  const headers = req.headers;
  if (headers[STORE_HOST_HEADER] === undefined && headers[STORE_PROOF_HEADER] === undefined &&
      headers[STORE_VISITOR_HEADER] === undefined) {
    return next();
  }
  const said = handedOver(
    { host: headers[STORE_HOST_HEADER], visitor: headers[STORE_VISITOR_HEADER], proof: headers[STORE_PROOF_HEADER] },
    process.env.DNS_SYNC_SECRET,
  );
  delete headers[STORE_HOST_HEADER];
  delete headers[STORE_VISITOR_HEADER];
  delete headers[STORE_PROOF_HEADER];
  if (said) {
    // Both, so the answer is the same whether or not the hop in front is a trusted proxy.
    headers.host = said.host;
    headers["x-forwarded-host"] = said.host;
    if (said.visitor) headers["x-forwarded-for"] = said.visitor;
  }
  next();
};
