/**
 * The note the front door sends to the app with every request it passes on:
 * which name the visitor used, and the visitor's address, signed with the
 * secret the front door shares with the app (DNS_SYNC_SECRET).
 *
 * The usual "forwarded host" header is not enough: whoever hosts the app
 * writes its own at its entrance, so the store's name would be lost. The app
 * accepts this note only when the signature is right and fresh
 * (server/middleware/storeHostHandoff.ts computes the same).
 */
import { createHmac } from "node:crypto";
import { isIP } from "node:net";

/** A secret shorter than this is not a secret; no note is sent. */
export const SHORTEST_SECRET = 16;

/** "Store.Example:443" → "store.example". */
export function plainHost(host: string): string {
  return host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
}

/** "::ffff:203.0.113.9" → "203.0.113.9"; anything that is not an address → "". */
export function plainAddress(address: string | undefined): string {
  const plain = (address ?? "").replace(/^::ffff:/i, "");
  return isIP(plain) === 0 ? "" : plain;
}

/** The headers to add, or none when no secret is shared. */
export function storeHostNote(
  host: string,
  visitorAddress: string | undefined,
  secret: string | undefined = process.env.DNS_SYNC_SECRET,
  nowMs: number = Date.now(),
): Record<string, string> {
  if (!secret || secret.length < SHORTEST_SECRET) return {};
  const name = plainHost(host);
  if (!name) return {};
  const visitor = plainAddress(visitorAddress);
  const at = Math.floor(nowMs / 1000);
  const signature = createHmac("sha256", secret).update(`${at}\n${name}\n${visitor}`).digest("hex");
  return {
    "x-store-host": name,
    ...(visitor ? { "x-store-visitor": visitor } : {}),
    "x-store-proof": `${at}.${signature}`,
  };
}
