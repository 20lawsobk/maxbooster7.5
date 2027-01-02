/**
 * Sets up the store domain's front door at Cloudflare: npm run front-door
 *
 * Safe to run again at any time: it adds what is missing, updates its own
 * program, and never changes or deletes a DNS record that is already there.
 * It never prints a secret that is in use.
 *
 * Needs, in the environment: STOREFRONT_SUBDOMAIN, APP_URL, DNS_SYNC_SECRET
 * and CLOUDFLARE_API_TOKEN.
 */
import { randomBytes } from "node:crypto";
import { promises as dns } from "node:dns";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { storeDomain } from "../launch/lib.mjs";

export const WORKER_NAME = "store-front-door";
const API = "https://api.cloudflare.com/client/v4";

/** Names a domain's mail and other services commonly use. They must keep answering after the move. */
const NAMES = ["", "www", "_dmarc", "autodiscover", "autoconfig", "mail", "smtp", "imap", "pop", "webmail", "ftp",
  "_domainconnect", "s1-ionos._domainkey", "s2-ionos._domainkey", "s1._domainkey", "s2._domainkey",
  "google._domainkey", "selector1._domainkey", "selector2._domainkey", "k1._domainkey", "default._domainkey"];

export class Stop extends Error {}

/** What the world sees on the domain today, as records that can be added elsewhere. */
export async function recordsToday(domain, resolver = dns) {
  const found = [];
  const ask = async (name, type) => {
    try { return await resolver.resolve(name, type); } catch (error) {
      if (["ENODATA", "ENOTFOUND", "ENONAME"].includes(error?.code)) return [];
      throw new Stop(`Could not read the ${type} record of ${name} (${error?.code ?? "no answer"}). Nothing was changed. Try again in a minute.`);
    }
  };
  for (const label of NAMES) {
    const name = label ? `${label}.${domain}` : domain;
    const alias = label ? await ask(name, "CNAME") : [];
    if (alias.length) { found.push({ type: "CNAME", name, content: alias[0].toLowerCase() }); continue; }
    for (const row of await ask(name, "TXT")) found.push({ type: "TXT", name, content: row.join("") });
    for (const row of await ask(name, "MX")) found.push({ type: "MX", name, content: row.exchange.toLowerCase(), priority: row.priority });
    for (const type of ["A", "AAAA"]) for (const content of await ask(name, type)) found.push({ type, name, content });
  }
  return found;
}

const plainText = (value) => String(value).replace(/"\s*"/g, "").replace(/^"|"$/g, "");

/** Which of today's records the new place does not have. */
export function missingRecords(today, there) {
  return today.filter((record) => {
    const same = there.filter((row) => row.name.toLowerCase() === record.name);
    // A name with an alias can hold nothing else, and one that already leads somewhere is left alone.
    const leads = (type) => ["A", "AAAA", "CNAME"].includes(type);
    if (same.some((row) => row.type === "CNAME")) return false;
    if (record.type === "CNAME") return same.length === 0;
    if (leads(record.type)) return !same.some((row) => leads(row.type));
    return !same.some((row) => row.type === record.type && plainText(row.content).toLowerCase() === plainText(record.content).toLowerCase());
  });
}

export function readSettings(env) {
  const domain = storeDomain(env);
  if (!domain) throw new Stop("STOREFRONT_SUBDOMAIN is not set. Save it in Secrets as *. and your store domain.");
  let appHost = "";
  try {
    const url = new URL(env.APP_URL ?? "");
    if (url.protocol === "https:") appHost = url.hostname;
  } catch { /* said below */ }
  if (!appHost) throw new Stop("APP_URL is not set to an https address. Save the app's own web address in Secrets as APP_URL.");
  if (appHost === domain || appHost.endsWith(`.${domain}`)) {
    throw new Stop("APP_URL is on the store domain, so visitors would go round in circles. Use the app's own address.");
  }
  const secret = env.DNS_SYNC_SECRET ?? "";
  if (!/^[A-Za-z0-9_-]{32,}$/.test(secret)) {
    throw new Stop(`DNS_SYNC_SECRET is not set yet. Here is a fresh one, made just now and used nowhere:\n\n  ${randomBytes(32).toString("hex")}\n\nSave it in Secrets as DNS_SYNC_SECRET (and in the published app's Secrets), then run this again. Do not share it.`);
  }
  const token = (env.CLOUDFLARE_API_TOKEN ?? "").trim();
  if (!token) throw new Stop("CLOUDFLARE_API_TOKEN is not set yet. Create it at Cloudflare and save it in Secrets, then run this again.");
  return { domain, appHost, secret, token };
}

export async function setUp({ env = process.env, send = fetch, resolver = dns, say = console.log } = {}) {
  const { domain, appHost, secret, token } = readSettings(env);

  const cloudflare = async (method, path, body) => {
    const form = body instanceof FormData;
    const reply = await send(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body && !form ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: form ? body : JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const answer = await reply.json().catch(() => null);
    if (!reply.ok || !answer?.success) {
      const why = answer?.errors?.map((error) => error.message).join("; ") || `status ${reply.status}`;
      const hint = reply.status === 401 || reply.status === 403 ? " The API token is missing a permission, or was copied incompletely." : "";
      throw new Stop(`Cloudflare refused a step (${method} ${path.split("?")[0].replace(/[0-9a-f]{32}/g, "…")}): ${why}.${hint}`);
    }
    return answer;
  };

  const zone = (await cloudflare("GET", `/zones?name=${encodeURIComponent(domain)}`)).result[0];
  if (!zone) throw new Stop(`${domain} is not in your Cloudflare account yet. In Cloudflare choose "Add a domain", type ${domain} and pick the Free plan. Then run this again.`);
  say(`✓ Found ${domain} at Cloudflare`);

  const there = [];
  for (let page = 1, pages = 1; page <= pages; page++) {
    const answer = await cloudflare("GET", `/zones/${zone.id}/dns_records?per_page=100&page=${page}`);
    there.push(...answer.result);
    pages = answer.result_info?.total_pages ?? 1;
  }

  // Before the move the old nameservers still answer, so what is missing can be copied. After it there is nothing to copy from.
  if (zone.status !== "active") {
    const missing = missingRecords(await recordsToday(domain, resolver), there);
    for (const record of missing) {
      await cloudflare("POST", `/zones/${zone.id}/dns_records`, { ...record, ttl: 1, proxied: ["A", "AAAA", "CNAME"].includes(record.type) ? false : undefined });
      say(`✓ Copied a record: ${record.type} ${record.name}`);
    }
    if (!missing.length) say("✓ Every record found on the domain today is there already, mail included");
  }

  const star = there.filter((row) => row.name === `*.${domain}` && ["A", "AAAA", "CNAME"].includes(row.type));
  if (!star.length) {
    // The address is a documentation one: the program answers before anything would be sent there.
    await cloudflare("POST", `/zones/${zone.id}/dns_records`, { type: "A", name: `*.${domain}`, content: "192.0.2.0", ttl: 1, proxied: true });
    say("✓ Every store name now leads to the front door");
  } else if (star.some((row) => !row.proxied)) {
    throw new Stop(`There is already a record for *.${domain} at Cloudflare that leads elsewhere. I do not change records I did not make: turn its cloud orange (Proxied) or delete it, then run this again.`);
  } else say("✓ Every store name leads to the front door");

  const form = new FormData();
  form.set("metadata", new Blob([JSON.stringify({
    main_module: "worker.mjs",
    compatibility_date: "2025-09-01",
    bindings: [
      { type: "plain_text", name: "APP_HOST", text: appHost },
      { type: "secret_text", name: "DNS_SYNC_SECRET", text: secret },
    ],
  })], { type: "application/json" }));
  form.set("worker.mjs", new Blob([fs.readFileSync(new URL("./worker.mjs", import.meta.url), "utf8")], { type: "application/javascript+module" }), "worker.mjs");
  await cloudflare("PUT", `/accounts/${zone.account.id}/workers/scripts/${WORKER_NAME}`, form);
  say("✓ The front door program is installed");

  const pattern = `*.${domain}/*`;
  const route = (await cloudflare("GET", `/zones/${zone.id}/workers/routes`)).result.find((row) => row.pattern === pattern);
  if (!route) await cloudflare("POST", `/zones/${zone.id}/workers/routes`, { pattern, script: WORKER_NAME });
  else if (route.script !== WORKER_NAME) throw new Stop(`Another program (${route.script || "none"}) already answers for ${pattern} at Cloudflare. Remove that route, then run this again.`);
  say("✓ The program answers for every store name");

  if (zone.status !== "active") {
    say(`\nOne step is left, where ${domain} is registered: replace its nameservers with these two.\n\n  ${zone.name_servers.join("\n  ")}\n\nIt can take from a few minutes to a day. Run this again afterwards to check that it works.`);
    return "waiting for the nameservers";
  }

  const check = `address-check.${domain}`;
  let seen = "";
  try {
    const reply = await send(`https://${check}/api/health/store-address`, { signal: AbortSignal.timeout(15_000) });
    const answer = await reply.json();
    if (answer?.app === "max-booster") seen = String(answer.host);
  } catch { /* said below */ }
  if (seen === check) {
    say(`\n✓ It works: any name on ${domain} reaches Max Booster.`);
    return "working";
  }
  say(seen
    ? "\n✗ Visitors reach the app, but the app does not accept the front door's note. The published app needs the same DNS_SYNC_SECRET as here, and today's version: check both, republish, then run this again."
    : "\n… Nothing answers on a store name yet. Cloudflare can need up to an hour to make the certificate after the move. Run this again later.");
  return seen ? "note not accepted" : "no answer yet";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  setUp().catch((error) => {
    console.error(error instanceof Stop ? `\n✗ ${error.message}` : `\n✗ Something went wrong: ${error.message}`);
    process.exitCode = 1;
  });
}
