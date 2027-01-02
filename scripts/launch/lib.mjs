// Shared helpers for the launch autopilot. Nothing here prints a secret.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isAdminOnlyMode } from "../../shared/adminAccessPolicy.mjs";

export const DATABASE_NAMES = ["NEON_PRIMARY_URL", "NEON_DATABASE_URL", "DATABASE_URL"];
export const databaseUrl = (env) => DATABASE_NAMES.map((name) => env[name]?.trim()).find(Boolean) ?? "";

const SECRET_NAME = /KEY|SECRET|TOKEN|PASSWORD|_URL|DSN|_SID|PRIVATE|CREDENTIAL|_PAT$/i;
/** Replaces every configured secret, and anything shaped like one, before text is shown or saved. */
export function redactor(env) {
  const values = new Set();
  for (const [name, raw] of Object.entries(env)) {
    const value = raw?.trim();
    if (!SECRET_NAME.test(name) || !value || value.length < 8 || value === "password") continue;
    const link = /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
    if (!link) { values.add(value); continue; }
    try {
      const url = new URL(value);
      if (url.password || url.search) values.add(value);
      // Replit's local database really does use the word "password"; hiding it would garble every message.
      if (url.password && url.password !== "password") { values.add(url.password); values.add(decodeURIComponent(url.password)); }
    } catch { values.add(value); }
  }
  const ordered = [...values].filter((value) => value.length >= 6).sort((a, b) => b.length - a.length);
  return (text) => {
    let safe = String(text);
    for (const value of ordered) safe = safe.replaceAll(value, "[hidden]");
    return safe
      .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):[^\s@/]+@/gi, "$1:[hidden]@")
      .replace(/\b(?:sk|rk|pk)_(?:live|test)_\w+|\bwhsec_\w+|\bSG\.[\w.-]{20,}|\bgh[pousr]_\w{20,}|\bnpg_\w+/g, "[hidden]");
  };
}

/** Connection details for psql/pg_dump as environment, so no password reaches a process list. */
export function postgresEnv(url) {
  const parsed = new URL(url);
  if (!/^postgres(?:ql)?:$/.test(parsed.protocol)) throw new Error("The database address is not a PostgreSQL address");
  const query = parsed.searchParams;
  const result = {
    // Dumps and schema changes need a direct session, not Neon's shared pooler.
    PGHOST: query.get("host") ?? parsed.hostname.replace(/^([^.]+)-pooler\./, "$1."),
    PGUSER: decodeURIComponent(parsed.username),
    PGPASSWORD: decodeURIComponent(parsed.password),
    PGDATABASE: decodeURIComponent(parsed.pathname.slice(1)),
    PGCONNECT_TIMEOUT: "20",
  };
  if (parsed.port) result.PGPORT = parsed.port;
  if (query.get("sslmode")) result.PGSSLMODE = query.get("sslmode");
  if (query.get("channel_binding")) result.PGCHANNELBINDING = query.get("channel_binding");
  return result;
}

const KEEP = /^(?:PATH|LANG|LC_\w+|TERM|TZ|USER|LOGNAME|SHELL|LD_LIBRARY_PATH|REPLIT_LD_\w+|NIX_\w+|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|PKG_CONFIG_PATH|LIBRARY_PATH|C_INCLUDE_PATH|XDG_DATA_DIRS)$/;
/** Tools only. The checks can never see a live database, payment key or provider login. */
export function cleanEnv(env, extra = {}) {
  return { ...Object.fromEntries(Object.entries(env).filter(([name]) => KEEP.test(name))), ...extra };
}

/** Set by Ctrl+C, so the current step can clean up before the script ends. */
export const stop = { requested: false };

/** Runs a program, optionally saving redacted output. Never throws for a failing program. */
export function run(command, args, { cwd, env, log, redact = String, timeoutMs = 60 * 60_000, onTick } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let output = "", timedOut = false;
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const kill = (signal) => { try { process.kill(-child.pid, signal); } catch { /* already gone */ } };
    const timer = setTimeout(() => { timedOut = true; kill("SIGTERM"); setTimeout(() => kill("SIGKILL"), 5000).unref(); }, timeoutMs);
    const tick = onTick && setInterval(() => onTick(Math.round((Date.now() - started) / 60_000)), 60_000);
    const interrupt = () => { stop.requested = true; kill("SIGTERM"); setTimeout(() => kill("SIGKILL"), 5000).unref(); };
    process.on("SIGINT", interrupt);
    const add = (chunk) => { output += chunk; if (output.length > 8e6) output = output.slice(-6e6); };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    const finish = (code) => {
      clearTimeout(timer); clearInterval(tick); process.off("SIGINT", interrupt);
      const safe = redact(output);
      if (log) { fs.mkdirSync(path.dirname(log), { recursive: true }); fs.writeFileSync(log, safe, { mode: 0o600 }); }
      resolve({ ok: code === 0 && !timedOut, code, timedOut, output: safe, seconds: Math.round((Date.now() - started) / 1000) });
    };
    child.on("error", (error) => { output += `\n${command}: ${error.code ?? error.message}`; finish(127); });
    child.on("close", finish);
  });
}

/** The useful end of a log: lines naming a failure if there are any, else the last lines. */
export function tail(output, count = 12) {
  const lines = output.split("\n").map((line) => line.trimEnd()).filter(Boolean);
  const marked = lines.filter((line) => /\berror\b|✖|not ok|FAIL|failed/i.test(line));
  return (marked.length ? marked : lines).slice(-count).map((line) => line.slice(0, 240));
}

/** Progress survives closing the Shell. */
export function openState(file) {
  let data = { version: 1, jobs: {}, answers: {} };
  try { data = { ...data, ...JSON.parse(fs.readFileSync(file, "utf8")) }; } catch (error) {
    if (error.code !== "ENOENT") throw new Error(`The progress file is damaged. Move ${file} away and run again.`);
  }
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.new`, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(`${file}.new`, file);
  };
  return { data, save };
}

const WEB_SETTINGS = ["BASE_DOMAIN", "CORS_ORIGIN", "APP_URL", "BASE_URL", "DOMAIN", "PUBLIC_APP_URL", "SITE_URL"];
const listed = (value) => (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
/** "hthttps://…", "https://https://…": looks like an address but cannot be one. */
const mistyped = (value) => listed(value).filter((item) => item.includes("://") && !/^https?:\/\/[^/:]+(?::\d+)?(?:\/(?!\/).*)?$/i.test(item));

/** The practice database: the linked Neon branch if there is one (scripts/start-dev.sh), else the setting. */
export function practiceUrl(root, env) {
  let linked;
  try { linked = /^\s*DATABASE_URL\s*=\s*(["']?)(.+?)\1\s*$/m.exec(fs.readFileSync(path.join(root, ".env.local"), "utf8"))?.[2]; }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  return linked?.trim() || env.NEON_DATABASE_URL?.trim() || "";
}

const accountOf = (key) => /^(?:sk|pk|rk)_(?:live|test)_(51\w{14})/.exec(key ?? "")?.[1];
/** Local rules about settings. Returns problems (stop) and notes (advice); names only, never values. */
export function reviewSettings(env) {
  const problems = [], notes = [];
  const missing = (names) => names.filter((name) => !env[name]?.trim());
  if (!databaseUrl(env)) problems.push("No database address is set (NEON_PRIMARY_URL).");
  if ((env.SESSION_SECRET ?? "").length < 32) problems.push("SESSION_SECRET is missing or shorter than 32 characters.");
  if (!/^[0-9a-f]{64}$/i.test(env.SOCIAL_CREDENTIAL_ENCRYPTION_KEY || env.TOKEN_ENCRYPTION_KEY || ""))
    problems.push("TOKEN_ENCRYPTION_KEY must be 64 letters and numbers (0-9, a-f). Do not change it if accounts are already connected.");
  for (const name of missing(["STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_CONNECT_WEBHOOK_SECRET", "TOOLOST_CLIENT_KEY", "TOOLOST_SECRET_KEY", "TOOLOST_REDIRECT_URI"]))
    problems.push(`${name} is missing.`);
  if (!missing(["STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY"]).length) {
    if (!/^(?:sk|rk)_live_/.test(env.STRIPE_SECRET_KEY)) problems.push("STRIPE_SECRET_KEY is not a live key, so real customers could not pay.");
    const [secret, publishable] = [accountOf(env.STRIPE_SECRET_KEY), accountOf(env.STRIPE_PUBLISHABLE_KEY)];
    if (secret && publishable && secret !== publishable) problems.push("STRIPE_SECRET_KEY and STRIPE_PUBLISHABLE_KEY belong to different Stripe accounts.");
  }
  // All email goes out through Resend. SendGrid is only a spare for the owner's alerts.
  if (missing(["RESEND_API_KEY"]).length) problems.push("RESEND_API_KEY is missing, so customers get no emails (sign-up, password reset, receipts).");
  if (missing(["DMCA_AGENT_CONTACT"]).length) notes.push("DMCA_AGENT_CONTACT is not set. The copyright page should show your registered agent's name, address, phone and email, split by |.");
  if (missing(["SENDGRID_FROM_EMAIL", "RESEND_FROM_EMAIL"]).length === 2) problems.push("No sender address is set (SENDGRID_FROM_EMAIL).");
  if (missing(["ALERT_EMAIL_RECIPIENTS", "ALERT_WEBHOOK_URL"]).length === 2) problems.push("ALERT_EMAIL_RECIPIENTS is missing, so nobody is told when the app breaks.");
  // deploy/start.sh chooses permanent storage by itself; a saved setting would override it.
  if (env.PDIM_PERSISTENCE && env.PDIM_PERSISTENCE !== "app-storage") problems.push("PDIM_PERSISTENCE must be removed or set to app-storage. With its present value every publish erases sessions, queues and finished media.");
  for (const name of ["BASE_URL", "APP_URL", "PUBLIC_APP_URL"])
    if (env[name] && !/^https:\/\/[^/\s]+\/?$/.test(env[name])) problems.push(`${name} must be the app's https:// address with nothing after it.`);
  for (const name of WEB_SETTINGS)
    if (mistyped(env[name]).length) problems.push(`${name} has a typing mistake at the start. It must begin with https:// and nothing before it.`);
  for (const name of missing(["BASE_URL", "PUBLIC_APP_URL"])) notes.push(`${name} is not set. Set it to the app's web address.`);
  if (!env.RESEND_API_KEY && env.SENDGRID_API_KEY && missing(["SENDGRID_WEBHOOK_PUBLIC_KEY"]).length) notes.push("SENDGRID_WEBHOOK_PUBLIC_KEY is not set, so email delivery reports are refused.");
  if (missing(["STRIPE_TEST_SECRET", "STRIPE_TEST_CLIENT"]).length) notes.push("STRIPE_TEST_SECRET and STRIPE_TEST_CLIENT are not both set. The practice app needs Stripe's test keys to try a payment.");
  if (isAdminOnlyMode(env)) notes.push("Private mode is on: only the administrator can use the app, and visitors cannot see prices, sign up or read the legal pages. When you want customers, set MAXBOOSTER_PUBLIC_LAUNCH_ENABLED to true, publish again and allow new registrations on the Admin page.");
  if ((env.TIKTOK_ENV ?? "sandbox") === "sandbox") notes.push("TikTok is in practice mode. It stays that way until TikTok approves the app.");
  if (env.ENABLE_SELF_EVOLUTION !== "true") notes.push("ENABLE_SELF_EVOLUTION is not \"true\", so the app will not update itself.");
  return { problems, notes };
}

/** Web addresses named by settings, as host -> setting names. The app's own address is left out. */
export function namedHosts(env, site) {
  const hosts = new Map();
  for (const name of WEB_SETTINGS)
    for (const value of listed(env[name])) {
      if (mistyped(value).length) continue; // reported as a typing mistake instead
      let host; try { host = new URL(/^https?:/.test(value) ? value : `https://${value}`).host; } catch { host = value; }
      if (host !== new URL(site).host) hosts.set(host, [...new Set([...(hosts.get(host) ?? []), name])]);
    }
  return hosts;
}

/** The settings that say where store addresses live, in the order the app reads them (server/config/appAddress.ts). */
export const STORE_DOMAIN_SETTINGS = ["STOREFRONT_SUBDOMAIN", "BASE_DOMAIN"];

/** The domain in one of those settings: "*.example.com" (the star is the store's name) or plain "example.com". Null when it holds no such domain. */
export function storeDomainIn(value) {
  const name = String(value ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[./]+$/, "").replace(/^\*\./, "");
  return /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(name) && !/(?:^|\.)(?:replit\.(?:app|dev)|repl\.co|invalid)$/.test(name) ? name : null;
}

/** The store domain, read the way the app reads it: STOREFRONT_SUBDOMAIN, else BASE_DOMAIN. Null when off. */
export function storeDomain(env) {
  for (const setting of STORE_DOMAIN_SETTINGS) {
    const domain = storeDomainIn(env[setting]);
    if (domain) return domain;
  }
  return null;
}

/** Which setting the store domain came from; null when store addresses are off. */
export function storeDomainSetting(env) {
  return STORE_DOMAIN_SETTINGS.find((setting) => storeDomainIn(env[setting])) ?? null;
}

/**
 * What to say about the two settings, in plain words. A STOREFRONT_SUBDOMAIN
 * that holds something other than a domain is not used, which the owner
 * should hear rather than find out from the links.
 */
export function reviewStoreDomainSettings(env) {
  const notes = [];
  const pattern = String(env.STOREFRONT_SUBDOMAIN ?? "").trim();
  const base = storeDomainIn(env.BASE_DOMAIN);
  const chosen = storeDomainIn(pattern);
  if (pattern && !chosen) {
    notes.push(`STOREFRONT_SUBDOMAIN is set, but it is not a store address pattern such as *.example.com, so it is not used. ${
      base ? `Store addresses are name.${base}, from BASE_DOMAIN.` : "Store addresses are off."}`);
  } else if (chosen && base && chosen !== base) {
    notes.push(`STOREFRONT_SUBDOMAIN (name.${chosen}) and BASE_DOMAIN (${base}) name different domains. Store addresses use STOREFRONT_SUBDOMAIN.`);
  }
  return notes;
}

/**
 * Is the process that left the "running" note still this script?
 *
 * A process number alone is no proof. When the machine restarts in the middle
 * of a run the note stays behind, numbers start over, and the old number soon
 * belongs to something unrelated: the script would then refuse to start until
 * someone deleted the note by hand. So the process must also look like the
 * autopilot. Where a process cannot be looked at (no /proc), being alive counts.
 */
export function autopilotRunning(pid, given = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const alive = given.alive ?? ((id) => {
    try { process.kill(id, 0); return true; } catch (error) { return error?.code === "EPERM"; }
  });
  if (!alive(pid)) return false;
  const commandLine = given.commandLine ?? ((id) => {
    try { return fs.readFileSync(`/proc/${id}/cmdline`, "utf8").replaceAll("\0", " "); } catch { return null; }
  });
  const line = commandLine(pid);
  return line === null ? true : /autopilot\.mjs/.test(line);
}

/** The address store names and artists' own domains are pointed at (DNS_SERVER_IP), read the way the app reads it. Null when not set. */
export function machineAddress(env) {
  const address = (env.DNS_SERVER_IP ?? "").trim();
  const parts = address.split(".");
  return parts.length === 4 && address !== "0.0.0.0" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255) ? address : null;
}

/** True while only the administrator can use the app. */
export const privateMode = (env) => isAdminOnlyMode(env);

/** The name the app asks through to learn whether any name under the store domain reaches it (server/services/storeAddress.ts). */
export const STORE_ADDRESS_CHECK = { label: "address-check", path: "/api/health/store-address" };

/**
 * Do store addresses (name.domain) reach the app? `reply` is the app's own
 * answer to its check route, asked through a name under the store domain: it
 * says which host the app saw. Returns a sentence when they do not. The app
 * measures the same thing itself and hands out a store's own address only
 * while it answers, so this is never a stop: it says why links are what they are.
 */
export function reviewStoreAddresses(domain, reply) {
  const host = `${STORE_ADDRESS_CHECK.label}.${domain}`;
  if (reply.status === 200 && reply.json?.app === "max-booster" && reply.json?.host === host) return null;
  const why = reply.status === 200 && reply.json?.app === "max-booster"
    ? `the app sees them as ${reply.json.host || "no name at all"}, so whatever stands in front of it does not pass the store's name on`
    : reply.status ? `the answer there is not this app's (status ${reply.status})` : "nothing answers there";
  return `Store addresses (name.${domain}) do not reach the app yet: ${why}. Store links stay on the app's own address and switch to name.${domain} by themselves `
    + `once they do. Replit serves only names linked one at a time (Publishing → Domains); serving every name at once needs a proxy in front that accepts any name `
    + "(deploy-gcp.sh sets one up on a machine with a public address).";
}

/**
 * Is the store domain handed to Max Booster's own nameservers on the public
 * internet? While it is not, an artist who follows the "change your
 * nameservers" steps the app shows for a custom domain takes their own site
 * offline. `reply` is a public resolver's answer to "which nameservers answer
 * for this domain" (DNS-over-HTTPS JSON). Returns what is wrong, or null when
 * it is in place or the resolver could not be asked.
 */
export function reviewStoreNameservers(domain, reply, env = {}) {
  if (reply.status !== 200 || typeof reply.json?.Status !== "number") return null;
  const bare = (name) => String(name ?? "").trim().toLowerCase().replace(/\.$/, "");
  const ours = [env.NS1 || `ns1.${domain}`, env.NS2 || `ns2.${domain}`].map(bare);
  const answering = (reply.json.Answer ?? []).filter((record) => record.type === 2 && bare(record.name) === domain).map((record) => bare(record.data));
  if (ours.some((name) => answering.includes(name))) return null;
  return `${storeDomainSetting(env) ?? "The store domain setting"} names ${domain}, but ${domain} is not handed to Max Booster's nameservers (${ours.join(" and ")}). `
    + "An artist who follows the \"change your nameservers\" steps for a custom domain takes their own site offline. Run the nameservers on a machine with a public address (deploy-gcp.sh), "
    + `then add its records where the DNS of ${domain} is managed.`;
}

/** Can Resend send from the saved sender address? `reply` is its answer to "list my domains". */
export function reviewResend(reply, sender = "") {
  if (reply.status === 401 && reply.json?.name === "restricted_api_key") return null; // may send, may not list
  if (reply.status === 401 || reply.status === 403) return "Resend refused the saved key (RESEND_API_KEY), so customers get no emails.";
  if (reply.status !== 200 || !sender) return null;
  const domain = sender.replace(/^.*@/, "").replace(/>\s*$/, "").toLowerCase();
  const match = (reply.json?.data ?? []).find((item) => domain === item.name?.toLowerCase());
  return match?.status === "verified" ? null
    : "Resend will refuse the sender address (SENDGRID_FROM_EMAIL): its domain is not verified in Resend. You need a web domain you can manage.";
}

/** For the webhook on "Your account". */
export const STRIPE_EVENTS = [
  "charge.dispute.closed", "charge.dispute.created", "charge.dispute.updated", "charge.refunded",
  "checkout.session.async_payment_succeeded", "checkout.session.completed", "checkout.session.expired",
  "customer.subscription.created", "customer.subscription.deleted", "customer.subscription.updated", "invoice.paid", "invoice.payment_failed",
  "payment_intent.payment_failed", "payment_intent.succeeded", "refund.created", "refund.failed", "refund.updated", "topup.reversed", "transfer.created",
];
/** For the second webhook, on "Connected accounts": artists being paid out. */
export const ARTIST_EVENTS = ["account.updated", "payout.canceled", "payout.failed", "payout.paid"];
export function reviewStripeWebhook(endpoints, origin) {
  const wanted = `${origin}/api/webhooks/stripe`;
  const match = endpoints.filter((item) => item.url?.replace(/\/$/, "") === wanted);
  const others = endpoints.map((item) => item.url).filter(Boolean);
  if (!match.length) return `Stripe has no live webhook pointing at ${wanted}.${others.length ? ` It has: ${others.map((url) => url.split("?")[0]).join(", ")}.`
    : " This Stripe account has no live webhooks at all. One made in test mode, or in another account, does not count."}`;
  if (match.every((item) => item.status !== "enabled")) return "Stripe's webhook for this app is switched off.";
  const events = new Set(match.filter((item) => item.status === "enabled").flatMap((item) => item.enabled_events ?? []));
  const absent = (names) => events.has("*") ? [] : names.filter((name) => !events.has(name));
  if (absent(STRIPE_EVENTS).length) return `Stripe's webhook is missing these events: ${absent(STRIPE_EVENTS).join(", ")}.`;
  // Stripe does not say which accounts a webhook listens to, so count them.
  if (match.length < 2 || absent(ARTIST_EVENTS).length)
    return `Stripe needs a second webhook with the same address, listening to "Connected accounts", for: ${ARTIST_EVENTS.join(", ")}. Without it, the app is not told when a payout to an artist bounces.`;
  return null;
}
