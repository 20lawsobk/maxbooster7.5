/**
 * The store domain's front door, run by Cloudflare (Workers).
 *
 * Whoever hosts the app lets in only website traffic, and only for names
 * registered with them one by one. This small program answers for every name
 * on the store domain and passes each request on to the app at the app's own
 * address, with a note saying which name the visitor used and who they are,
 * signed with the secret it shares with the app (DNS_SYNC_SECRET). The app
 * checks the note in server/middleware/storeHostHandoff.ts.
 *
 * setup.mjs, next to this file, installs it. Nothing here is specific to one
 * domain or host: both are settings.
 */
const NOTE_HEADERS = ["x-store-host", "x-store-visitor", "x-store-proof"];

export async function storeNote(host, visitor, secret, atSeconds) {
  const text = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", text.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signed = await crypto.subtle.sign("HMAC", key, text.encode(`${atSeconds}\n${host}\n${visitor}`));
  const hex = [...new Uint8Array(signed)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return {
    "x-store-host": host,
    ...(visitor ? { "x-store-visitor": visitor } : {}),
    "x-store-proof": `${atSeconds}.${hex}`,
  };
}

const plainPage = (status, text) =>
  new Response(`${text}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

export async function passOn(request, env, send = fetch) {
  const url = new URL(request.url);
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!env.APP_HOST || !env.DNS_SYNC_SECRET || host === env.APP_HOST) return plainPage(500, "This address is not set up yet.");
  if (url.protocol === "http:") {
    url.protocol = "https:";
    return new Response(null, { status: 308, headers: { location: url.href } });
  }

  const headers = new Headers(request.headers);
  for (const name of NOTE_HEADERS) headers.delete(name); // a visitor cannot bring a note of their own
  headers.delete("host");
  const visitor = request.headers.get("cf-connecting-ip") ?? "";
  for (const [name, value] of Object.entries(await storeNote(host, visitor, env.DNS_SYNC_SECRET, Math.floor(Date.now() / 1000)))) {
    headers.set(name, value);
  }

  url.hostname = env.APP_HOST;
  url.port = "";
  const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
  try {
    return await send(url.href, {
      method: request.method,
      headers,
      ...(hasBody ? { body: request.body, duplex: "half" } : {}),
      redirect: "manual", // redirects are the visitor's to follow
      // Every store is fetched from the same app address, so an answer kept
      // under that address could be shown on another store.
      cache: "no-store",
    });
  } catch {
    return plainPage(502, "The store could not be reached. Please try again in a minute.");
  }
}

export default { fetch: (request, env) => passOn(request, env) };
