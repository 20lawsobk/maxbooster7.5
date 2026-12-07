#!/usr/bin/env node
/**
 * Max Booster — Money Loop smoke runner
 *
 * One command that walks the revenue path against a running instance and
 * prints every identifier it touches, with all secrets redacted:
 *
 *   preflight → beat generation → listing → checkout session → payment
 *   → order settlement → sale attribution → payout ledger/eligibility
 *
 * Two ways to drive the first half:
 *   • default — trigger the real Beat Money Loop as an admin, then poll until
 *     it produces a beat and a marketplace listing (slow: 2–15 minutes)
 *   • --listing-id <id> — smoke only purchase → payout against an existing
 *     listing (fast, repeatable, no generation spend)
 *
 * It is deliberately conservative. It refuses non-loopback targets unless
 * both --allow-non-local and SMOKE_ALLOW_LIVE=1 are set, and it never
 * auto-confirms a payment with a live Stripe key.
 *
 * ── Usage ──────────────────────────────────────────────────────────────────
 *
 *   SMOKE_ADMIN_COOKIE='<session cookie of the producer/admin account>' \
 *   SMOKE_BUYER_COOKIE='<session cookie of a different buyer account>' \
 *   STRIPE_SECRET_KEY='sk_test_...' \
 *   npm run test:smoke:money-loop
 *
 *   npm run test:smoke:money-loop -- --listing-id lst_123 --license premium
 *   npm run test:smoke:money-loop -- --plan          # show steps, run nothing
 *   npm run test:smoke:money-loop -- --json          # machine-readable result
 *
 * ── Environment ────────────────────────────────────────────────────────────
 *
 *   SMOKE_BASE_URL        target origin (default http://localhost:5000)
 *   SMOKE_ADMIN_COOKIE    required unless --listing-id is used; admin session
 *   SMOKE_BUYER_COOKIE    required for checkout; session of another account
 *   STRIPE_SECRET_KEY     optional; a sk_test_ key enables test-mode auto-pay
 *   SMOKE_ALLOW_LIVE=1    required, with --allow-non-local, for non-loopback
 *
 * ── Flags ──────────────────────────────────────────────────────────────────
 *
 *   --base-url <url>      override SMOKE_BASE_URL
 *   --listing-id <id>     skip generation, smoke an existing listing
 *   --license <type>      license tier to buy (default "basic")
 *   --timeout <minutes>   generation/overall budget (default 30)
 *   --no-pay              stop after checkout session creation
 *   --wait-payment <sec>  wait for a human to pay the hosted checkout page
 *   --require-payout      fail if no payout ledger entry appears
 *   --allow-non-local     permit a non-loopback target (needs SMOKE_ALLOW_LIVE)
 *   --plan                print the plan and exit 0
 *   --json                print only the final JSON report
 *   --verbose             include sanitized response bodies
 *   --help                this text
 *
 * ── Exit codes ─────────────────────────────────────────────────────────────
 *
 *   0  loop verified                 3  refused (unsafe target/key)
 *   1  a step failed                 4  payment still pending
 *   2  configuration/preflight error
 *
 * Reports land in reports/smoke/money-loop-<timestamp>.(json|log).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

const SCRIPT_VERSION = "1.0.0";
const DEFAULT_BASE_URL = "http://localhost:5000";
const POLL_INTERVAL_MS = 10_000;
const LOGIN_HINT =
  "Copy the session cookie from a signed-in browser session (DevTools → Application → Cookies).";

// ───────────────────────────────────────────────────────────────────────────
// Configuration
// ───────────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);

if (args.includes("--help") || args.includes("-h")) {
  console.log(usage());
  process.exit(0);
}

function usage() {
  return [
    `Max Booster money-loop smoke runner ${SCRIPT_VERSION}`,
    "",
    "Usage:",
    "  npm run test:smoke:money-loop",
    "  npm run test:smoke:money-loop -- --listing-id <id> --license premium",
    "  npm run test:smoke:money-loop -- --plan",
    "",
    "Environment:",
    "  SMOKE_BASE_URL       target origin (default http://localhost:5000)",
    "  SMOKE_ADMIN_COOKIE   producer/admin session cookie",
    "  SMOKE_BUYER_COOKIE   buyer session cookie (a different account)",
    "  STRIPE_SECRET_KEY    optional; sk_test_ enables test-mode auto-pay",
    "  SMOKE_ALLOW_LIVE=1   required with --allow-non-local for non-loopback targets",
    "",
    "Flags:",
    "  --base-url <url>     --listing-id <id>    --license <type>",
    "  --timeout <minutes>  --no-pay            --wait-payment <seconds>",
    "  --require-payout     --allow-non-local   --plan",
    "  --json               --verbose           --help",
    "",
    "Exit codes: 0 verified, 1 failed, 2 configuration, 3 refused, 4 payment pending.",
  ].join("\n");
}

function stripTrailingSlash(value) {
  return String(value).replace(/\/+$/, "");
}

function flag(name) {
  return args.includes(`--${name}`);
}

function option(name, fallback = undefined) {
  const prefix = `--${name}=`;
  const inline = args.find((a) => a.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = args.indexOf(`--${name}`);
  if (
    index >= 0 &&
    index + 1 < args.length &&
    !args[index + 1].startsWith("--")
  ) {
    return args[index + 1];
  }
  return fallback;
}

function numberOption(name, fallback) {
  const raw = option(name);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

const config = {
  baseUrl: stripTrailingSlash(
    option("base-url") || process.env.SMOKE_BASE_URL || DEFAULT_BASE_URL,
  ),
  listingId: option("listing-id") || process.env.SMOKE_LISTING_ID || null,
  license: option("license") || process.env.SMOKE_LICENSE || "basic",
  timeoutMinutes: numberOption("timeout", 30),
  pay: !flag("no-pay"),
  waitPaymentSeconds: numberOption("wait-payment", 0),
  requirePayout: flag("require-payout"),
  allowNonLocal: flag("allow-non-local"),
  planOnly: flag("plan"),
  json: flag("json"),
  verbose: flag("verbose"),
  adminCookie: (process.env.SMOKE_ADMIN_COOKIE || "").trim(),
  buyerCookie: (process.env.SMOKE_BUYER_COOKIE || "").trim(),
  stripeKey: (process.env.STRIPE_SECRET_KEY || "").trim(),
  allowLive: process.env.SMOKE_ALLOW_LIVE === "1",
};

const run = {
  id: `mlsmoke_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
  startedAt: new Date(),
  steps:
    /** @type {Array<{name:string,status:string,detail?:string,ms:number,ids?:Record<string,string>}>} */ ([]),
  ids: /** @type {Record<string, string>} */ ({}),
  warnings: /** @type {string[]} */ ([]),
  fatal: null,
  reportPath: null,
};

// ───────────────────────────────────────────────────────────────────────────
// Redaction
//
// Every secret this process holds is registered here once, then scrubbed from
// every string that reaches stdout, the log file or the JSON report. Response
// payloads are additionally sanitized key-by-key, so a leaked token inside an
// upstream error body never lands in the artifact.
// ───────────────────────────────────────────────────────────────────────────

const SECRET_KEYS = [
  ["STRIPE_SECRET_KEY", config.stripeKey],
  ["SMOKE_ADMIN_COOKIE", config.adminCookie],
  ["SMOKE_BUYER_COOKIE", config.buyerCookie],
];

const secretValues = SECRET_KEYS.flatMap(([label, value]) =>
  value
    ? [
        { label, value },
        ...cookieFragments(value).map((fragment) => ({
          label,
          value: fragment,
        })),
      ]
    : [],
);

function cookieFragments(cookieHeader) {
  return cookieHeader
    .split(";")
    .map((part) => part.trim())
    .map((part) => part.slice(part.indexOf("=") + 1))
    .filter((value) => value.length >= 8);
}

function redact(input) {
  let text = typeof input === "string" ? input : String(input ?? "");
  for (const { label, value } of secretValues) {
    if (!value) continue;
    text = text.split(value).join(`<redacted:${label}>`);
  }
  return text
    .replace(/\bsk_(?:test|live)_[A-Za-z0-9]{6,}\b/g, "<redacted:stripe-key>")
    .replace(
      /\b(?:pk|rk)_(?:test|live)_[A-Za-z0-9]{6,}\b/g,
      "<redacted:stripe-key>",
    )
    .replace(/\bwhsec_[A-Za-z0-9]{6,}\b/g, "<redacted:webhook-secret>")
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 <redacted:token>")
    .replace(
      /\b(connect\.sid|__session|session|sid)=[^;\s]+/gi,
      "$1=<redacted>",
    )
    .replace(
      /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
      "<redacted:email>",
    );
}

const SENSITIVE_KEY =
  /(token|secret|password|cookie|authorization|api[-_]?key|email|card|pan|cvc)/i;

function sanitize(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 6) return "<truncated>";
  if (typeof value === "string") return redact(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value))
    return value.slice(0, 25).map((entry) => sanitize(entry, depth + 1));
  if (typeof value === "object") {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, entry] of Object.entries(value).slice(0, 60)) {
      out[key] = SENSITIVE_KEY.test(key)
        ? "<redacted>"
        : sanitize(entry, depth + 1);
    }
    return out;
  }
  return String(value);
}

// ───────────────────────────────────────────────────────────────────────────
// Logging
// ───────────────────────────────────────────────────────────────────────────

const logLines = [];

function emit(line) {
  const safe = redact(line);
  logLines.push(safe);
  if (!config.json) console.log(safe);
}

function banner() {
  if (config.json) return;
  console.log("");
  console.log("Max Booster — money loop smoke");
  console.log("──────────────────────────────────────────────");
  console.log(`run        ${run.id}`);
  console.log(`target     ${config.baseUrl}`);
  console.log(`host       ${hostname()}`);
  console.log(
    `mode       ${config.listingId ? `existing listing ${config.listingId}` : "generate via Beat Money Loop"}`,
  );
  console.log(`payment    ${describePaymentMode()}`);
  console.log(`started    ${run.startedAt.toISOString()}`);
  console.log("");
}

function describePaymentMode() {
  if (!config.pay) return "checkout session only (--no-pay)";
  if (config.waitPaymentSeconds > 0)
    return `wait up to ${config.waitPaymentSeconds}s for a human to pay`;
  if (/^sk_test_/.test(config.stripeKey))
    return "Stripe test mode (auto-confirm with pm_card_visa)";
  if (/^sk_live_/.test(config.stripeKey))
    return "live key present — auto-confirm refused, manual payment required";
  return "no STRIPE_SECRET_KEY — checkout URL must be paid manually";
}

async function step(name, fn) {
  const started = Date.now();
  emit(`▶ ${name}`);
  try {
    const result = await fn();
    const ms = Date.now() - started;
    const record = {
      name,
      status: "pass",
      ms,
      detail: result?.detail,
      ids: result?.ids,
    };
    run.steps.push(record);
    if (result?.ids) Object.assign(run.ids, result.ids);
    emit(`  ✓ ${name} (${ms}ms)${result?.detail ? ` — ${result.detail}` : ""}`);
    return result;
  } catch (error) {
    const ms = Date.now() - started;
    const message = error instanceof Error ? error.message : String(error);
    run.steps.push({ name, status: "fail", ms, detail: message });
    emit(`  ✗ ${name} (${ms}ms) — ${message}`);
    throw error;
  }
}

function warn(message) {
  run.warnings.push(redact(message));
  emit(`  ! ${message}`);
}

// ───────────────────────────────────────────────────────────────────────────
// HTTP
// ───────────────────────────────────────────────────────────────────────────

let requestCounter = 0;

async function request(path, options = {}) {
  const {
    method = "GET",
    cookie,
    body,
    headers = {},
    timeoutMs = 20_000,
    raw = false,
  } = options;
  const url = path.startsWith("http") ? path : `${config.baseUrl}${path}`;
  const id = `req_${++requestCounter}`;
  const started = Date.now();

  /** @type {Record<string,string>} */
  const requestHeaders = {
    accept: "application/json",
    "user-agent": `maxbooster-money-loop-smoke/${SCRIPT_VERSION}`,
    "x-smoke-run": run.id,
    ...headers,
  };
  if (cookie) requestHeaders.cookie = cookie;
  if (body !== undefined) requestHeaders["content-type"] = "application/json";

  let response;
  try {
    response = await fetch(url, {
      method,
      headers: requestHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(
      `${method} ${redact(url)} failed before a response: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  const elapsed = Date.now() - started;
  if (config.verbose) {
    emit(
      `    ${method} ${redact(url)} → ${response.status} (${elapsed}ms) ${redact(
        text.slice(0, 400),
      )}`,
    );
  } else {
    emit(`    ${method} ${redact(url)} → ${response.status} (${elapsed}ms)`);
  }
  if (raw)
    return {
      id,
      status: response.status,
      ok: response.ok,
      data,
      text,
      headers: response.headers,
    };
  return {
    id,
    status: response.status,
    ok: response.ok,
    data,
    text,
    headers: response.headers,
  };
}

function describeFailure(response) {
  const body = response.data
    ? JSON.stringify(sanitize(response.data)).slice(0, 300)
    : redact(response.text).slice(0, 300);
  return `HTTP ${response.status}${body ? ` — ${body}` : ""}`;
}

function expectOk(response, what, allowed = []) {
  if (response.ok || allowed.includes(response.status)) return response;
  throw new Error(`${what}: ${describeFailure(response)}`);
}

function expectJson(response, what) {
  if (!response.data)
    throw new Error(`${what}: response was not JSON (${response.status})`);
  return response.data;
}

function isLoopback(url) {
  try {
    const host = new URL(url).hostname;
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "0.0.0.0"
    );
  } catch {
    return false;
  }
}

// ───────────────────────────────────────────────────────────────────────────
// Domain helpers
// ───────────────────────────────────────────────────────────────────────────

const TERMINAL_CYCLE_STATES = new Set([
  "awaiting_sale",
  "listed",
  "completed",
  "sold",
]);
const FAILED_CYCLE_STATES = new Set(["failed", "cancelled", "canceled"]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deepFind(value, predicate, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return undefined;
  if (predicate(value)) return value;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = deepFind(entry, predicate, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof value === "object") {
    for (const entry of Object.values(value)) {
      const found = deepFind(entry, predicate, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function deepContains(value, needle) {
  if (typeof value === "string") return value === needle;
  if (Array.isArray(value))
    return value.some((entry) => deepContains(entry, needle));
  if (value && typeof value === "object") {
    return Object.values(value).some((entry) => deepContains(entry, needle));
  }
  return false;
}

function pickListingId(listing) {
  return listing?.id ?? listing?.listingId ?? listing?.listing_id ?? null;
}

function findListingForBeat(listings, beatId) {
  if (!Array.isArray(listings)) return null;
  return (
    listings.find((listing) => listing?.metadata?.beatId === beatId) ||
    listings.find((listing) => listing?.beatId === beatId) ||
    listings.find((listing) => listing?.beat_id === beatId) ||
    listings.find((listing) => deepContains(listing, beatId)) ||
    null
  );
}

function findOrder(orders, { orderId, listingId }) {
  if (!Array.isArray(orders)) return null;
  return (
    orders.find((order) => orderId && order?.id === orderId) ||
    orders.find(
      (order) =>
        listingId &&
        (order?.listingId === listingId || order?.listing_id === listingId),
    ) ||
    null
  );
}

function findLedgerEntry(ledger, needles) {
  const entries = Array.isArray(ledger?.entries)
    ? ledger.entries
    : Array.isArray(ledger)
      ? ledger
      : [];
  return (
    entries.find((entry) =>
      needles.some((needle) => needle && deepContains(entry, needle)),
    ) || null
  );
}

function formatMoneyFromCents(cents) {
  if (!Number.isFinite(cents)) return "n/a";
  return `$${(cents / 100).toFixed(2)}`;
}

function orderAmountCents(order) {
  if (!order) return null;
  const cents =
    order.amountCents ?? order.amount_cents ?? order.metadata?.amountCents;
  if (Number.isFinite(Number(cents))) return Number(cents);
  if (Number.isFinite(Number(order.amount)))
    return Math.round(Number(order.amount) * 100);
  return null;
}

// ───────────────────────────────────────────────────────────────────────────
// Stripe (test mode only, no SDK)
// ───────────────────────────────────────────────────────────────────────────

async function stripeRequest(path, { method = "GET", form } = {}) {
  if (!config.stripeKey) throw new Error("STRIPE_SECRET_KEY is not set");
  const url = `https://api.stripe.com/v1${path}`;
  const headers = { authorization: `Bearer ${config.stripeKey}` };
  let body;
  if (form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(form).toString();
  }
  const response = await fetch(url, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (!response.ok) {
    const message = data?.error?.message || text.slice(0, 200);
    throw new Error(
      `Stripe ${method} ${path} → ${response.status}: ${redact(message)}`,
    );
  }
  return data;
}

async function payCheckoutSession(sessionId) {
  const session = await stripeRequest(
    `/checkout/sessions/${encodeURIComponent(sessionId)}`,
  );
  if (session.status === "complete") {
    return { alreadyPaid: true, paymentIntentId: asId(session.payment_intent) };
  }
  if (session.status !== "open") {
    throw new Error(`Checkout session is ${session.status}; it cannot be paid`);
  }
  const paymentIntentId = asId(session.payment_intent);
  if (!paymentIntentId) {
    throw new Error("Checkout session has no payment_intent to confirm");
  }
  const confirmed = await stripeRequest(
    `/payment_intents/${encodeURIComponent(paymentIntentId)}/confirm`,
    {
      method: "POST",
      form: {
        payment_method: "pm_card_visa",
        return_url: `${config.baseUrl}/marketplace?success=true`,
      },
    },
  );
  return {
    alreadyPaid: false,
    paymentIntentId,
    status: confirmed?.status,
    amountCents: confirmed?.amount,
  };
}

function asId(value) {
  if (!value) return null;
  if (typeof value === "string") return value;
  if (typeof value === "object" && typeof value.id === "string")
    return value.id;
  return null;
}

// ───────────────────────────────────────────────────────────────────────────
// Steps
// ───────────────────────────────────────────────────────────────────────────

async function preflight() {
  const health = await request("/health", { timeoutMs: 10_000 });
  expectOk(health, "GET /health");

  const ready = await request("/ready", { timeoutMs: 15_000 });
  expectOk(ready, "GET /ready");
  const readyBody = ready.data ?? {};
  const readyState = readyBody.status ?? readyBody.state ?? "unknown";
  if (
    readyBody.ready === false ||
    /not.?ready|unhealthy/i.test(String(readyState))
  ) {
    throw new Error(`/ready reports ${readyState}: ${describeFailure(ready)}`);
  }

  const startup = await request("/startup", { timeoutMs: 15_000 });
  let mediaDetail = "media probe not reported";
  if (startup.ok && startup.data) {
    const media = deepFind(startup.data, (node) => {
      return (
        node &&
        typeof node === "object" &&
        (node.probe === "media" || node.name === "media")
      );
    });
    if (media) {
      const status =
        media.status ?? media.state ?? (media.ok === true ? "ok" : "unknown");
      mediaDetail = `media probe: ${status}`;
      if (
        media.ok === false ||
        /unavailable|missing|fail/i.test(String(status))
      ) {
        warn(
          `media probe is ${status} — exports and previews may fail; set FFMPEG_PATH/FFPROBE_PATH ` +
            `(${JSON.stringify(sanitize(media)).slice(0, 240)})`,
        );
      }
    }
  } else {
    warn(`/startup unavailable (${startup.status}); media probe unverified`);
  }

  const buyerAuth = await request("/api/marketplace/purchases", {
    cookie: config.buyerCookie,
    timeoutMs: 15_000,
  });
  if (buyerAuth.status === 401 || buyerAuth.status === 403) {
    throw new Error(
      `SMOKE_BUYER_COOKIE is not an authenticated buyer session (${buyerAuth.status}). ${LOGIN_HINT}`,
    );
  }
  expectOk(buyerAuth, "GET /api/marketplace/purchases");

  let loopStatus = null;
  if (!config.listingId) {
    const status = await request("/api/admin/beat-money-loop/status", {
      cookie: config.adminCookie,
      timeoutMs: 15_000,
    });
    if (status.status === 401 || status.status === 403) {
      throw new Error(
        `SMOKE_ADMIN_COOKIE is not an authenticated admin session with 2FA (${status.status}). ${LOGIN_HINT}`,
      );
    }
    expectOk(status, "GET /api/admin/beat-money-loop/status");
    loopStatus = status.data;
  }

  return {
    detail: [
      `health ok`,
      `ready ${String(readyState)}`,
      mediaDetail,
      loopStatus
        ? `loop enabled=${String(loopStatus.enabled ?? loopStatus.status ?? "unknown")}`
        : null,
    ]
      .filter(Boolean)
      .join(", "),
    ids: {},
  };
}

async function produceBeat() {
  const startedFloor = Date.now() - 5_000;
  const trigger = await request("/api/admin/beat-money-loop/run-now", {
    method: "POST",
    cookie: config.adminCookie,
    body: {},
    timeoutMs: 30_000,
  });
  if (trigger.status === 409) {
    warn(
      "a Beat Money Loop cycle is already in-flight; waiting for it instead of starting a new one",
    );
  } else {
    expectOk(trigger, "POST /api/admin/beat-money-loop/run-now", [202]);
  }

  const deadline = Date.now() + config.timeoutMinutes * 60_000;
  let lastStatus = "unknown";
  while (Date.now() < deadline) {
    const cyclesResponse = await request(
      "/api/admin/beat-money-loop/cycles?limit=10",
      {
        cookie: config.adminCookie,
        timeoutMs: 20_000,
      },
    );
    expectOk(cyclesResponse, "GET /api/admin/beat-money-loop/cycles");
    const cycles = Array.isArray(cyclesResponse.data?.cycles)
      ? cyclesResponse.data.cycles
      : [];
    const cycle = cycles
      .filter(
        (entry) => new Date(entry?.startedAt ?? 0).getTime() >= startedFloor,
      )
      .sort(
        (a, b) =>
          new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
      )[0];

    if (cycle) {
      lastStatus = String(cycle.status ?? "unknown");
      if (FAILED_CYCLE_STATES.has(lastStatus)) {
        throw new Error(
          `beat cycle failed: ${cycle.errorMessage ?? lastStatus}`,
        );
      }
      if (TERMINAL_CYCLE_STATES.has(lastStatus) && cycle.beatId) {
        return {
          detail: `${cycle.beatTitle ?? "beat"} (${lastStatus}, ${formatMoneyFromCents(
            Math.round(Number(cycle.price ?? 0) * 100),
          )})`,
          ids: {
            cycleId: String(cycle.id),
            beatId: String(cycle.beatId),
          },
          cycle,
        };
      }
    }
    emit(
      `    cycle ${lastStatus}; polling again in ${POLL_INTERVAL_MS / 1000}s`,
    );
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(
    `beat cycle did not reach a listing state within ${config.timeoutMinutes}m (last status: ${lastStatus})`,
  );
}

async function resolveListing(beatId) {
  if (config.listingId) {
    const response = await request(
      `/api/marketplace/beats/${encodeURIComponent(config.listingId)}`,
      {
        timeoutMs: 15_000,
      },
    );
    if (!response.ok) {
      warn(
        `listing ${config.listingId} did not load through the public endpoint (${response.status}); ` +
          "continuing with the id as supplied",
      );
    }
    return {
      detail: `existing listing ${config.listingId}`,
      ids: { listingId: config.listingId },
      listing: response.data,
    };
  }

  const response = await request("/api/marketplace/my-beats", {
    cookie: config.adminCookie,
    timeoutMs: 20_000,
  });
  expectOk(response, "GET /api/marketplace/my-beats");
  const listings = Array.isArray(response.data)
    ? response.data
    : (response.data?.beats ?? response.data?.listings ?? []);
  const match = findListingForBeat(listings, beatId);
  if (!match) {
    throw new Error(
      `no marketplace listing found for beat ${beatId} among ${listings.length} owned listing(s)`,
    );
  }
  const listingId = pickListingId(match);
  if (!listingId) throw new Error("matched listing has no id");
  const price =
    match.priceCents ??
    match.price_cents ??
    (Number.isFinite(Number(match.price))
      ? Math.round(Number(match.price) * 100)
      : null);
  return {
    detail: `${match.title ?? "listing"}${price ? ` at ${formatMoneyFromCents(price)}` : ""}`,
    ids: { listingId: String(listingId) },
    listing: match,
  };
}

async function createCheckout(listingId) {
  const response = await request("/api/marketplace/checkout/initiate", {
    method: "POST",
    cookie: config.buyerCookie,
    body: { beatId: listingId, licenseType: config.license },
    headers: { "idempotency-key": `${run.id}:checkout` },
    timeoutMs: 30_000,
  });

  if (!response.ok) {
    // A listing that already sold re-enters checkout as "already submitted";
    // that is a pass for a smoke run, not a failure.
    if (/already submitted|await payment reconciliation/i.test(response.text)) {
      warn(
        "checkout session already completed for this listing; reconciling the existing order",
      );
      return {
        detail: "existing checkout reused",
        ids: { listingId },
        reused: true,
      };
    }
    throw new Error(
      `POST /api/marketplace/checkout/initiate: ${describeFailure(response)}`,
    );
  }

  const data = expectJson(response, "checkout initiate");
  const sessionId = data.sessionId ?? data.session_id ?? data.id;
  const url = data.url ?? data.checkoutUrl ?? data.checkout_url;
  const orderId = data.orderId ?? data.order_id;
  if (!sessionId || !url) {
    throw new Error(
      `checkout initiate returned no session/url: ${JSON.stringify(sanitize(data)).slice(0, 300)}`,
    );
  }
  if (!/^https:\/\/checkout\.stripe\.com\//.test(String(url))) {
    warn(
      `checkout url is not a Stripe Checkout origin: ${String(url).slice(0, 80)}`,
    );
  }
  return {
    detail: `order ${orderId ?? "(unknown)"} · session ${sessionId}`,
    ids: {
      listingId,
      orderId: orderId ? String(orderId) : undefined,
      checkoutSessionId: String(sessionId),
      checkoutUrl: String(url),
    },
  };
}

async function completePayment() {
  if (!config.pay) {
    return { detail: "stopped after checkout (--no-pay)", ids: {} };
  }

  const sessionId = run.ids.checkoutSessionId;
  if (!sessionId) throw new Error("no checkout session id to pay");

  if (/^sk_test_/.test(config.stripeKey)) {
    try {
      const result = await payCheckoutSession(sessionId);
      return {
        detail: result.alreadyPaid
          ? "session was already complete"
          : `payment intent ${result.paymentIntentId} → ${result.status ?? "submitted"}`,
        ids: result.paymentIntentId
          ? { paymentIntentId: String(result.paymentIntentId) }
          : {},
      };
    } catch (error) {
      // A test-mode confirm can be refused when the session requires a
      // redirect flow. That is an automation limit, not a product failure:
      // fall back to the hosted page instead of reporting a false red.
      warn(
        `test-mode auto-confirm could not complete this session: ${
          error instanceof Error ? error.message : String(error)
        } — pay the checkout URL manually`,
      );
    }
  }

  if (/^sk_live_/.test(config.stripeKey)) {
    warn(
      "STRIPE_SECRET_KEY is a live key — refusing to auto-confirm; pay the checkout URL manually",
    );
  }

  if (!config.json) {
    console.log("");
    console.log(
      "  Pay this checkout session with a test card, then leave this process running:",
    );
    console.log(`  ${run.ids.checkoutUrl}`);
    console.log("");
  }

  const waitMs = Math.max(config.waitPaymentSeconds, 0) * 1000;
  if (waitMs === 0) {
    return {
      detail: "manual payment required (no test key, no --wait-payment)",
      ids: {},
      pending: true,
    };
  }

  const deadline = Date.now() + waitMs;
  let lastStatus = "pending";
  while (Date.now() < deadline) {
    const order = await latestOrderForListing(run.ids.listingId);
    lastStatus = String(order?.status ?? "missing");
    if (lastStatus === "completed") {
      return { detail: "payment observed on the order", ids: {} };
    }
    emit(`    order ${lastStatus}; re-checking in 5s`);
    await sleep(5_000);
  }
  return {
    detail: `payment not observed within ${config.waitPaymentSeconds}s`,
    ids: {},
    pending: true,
  };
}

async function latestOrderForListing(listingId) {
  const response = await request("/api/marketplace/purchases", {
    cookie: config.buyerCookie,
    timeoutMs: 20_000,
  });
  expectOk(response, "GET /api/marketplace/purchases");
  const orders = Array.isArray(response.data)
    ? response.data
    : (response.data?.purchases ?? []);
  return findOrder(orders, { orderId: run.ids.orderId, listingId });
}

async function verifyOrderSettled() {
  const order = await latestOrderForListing(run.ids.listingId);
  if (!order)
    throw new Error(`buyer has no order for listing ${run.ids.listingId}`);
  const status = String(order.status ?? "unknown");
  const amountCents = orderAmountCents(order);

  if (status !== "completed") {
    // Distinguish "not paid yet" from a genuine settlement failure.
    const failure = new Error(
      `order ${order.id ?? run.ids.orderId ?? "(unknown)"} is "${status}", expected "completed"`,
    );
    /** @type {any} */ (failure).paymentPending = status === "pending";
    throw failure;
  }

  if (run.ids.orderId && order.id && String(order.id) !== run.ids.orderId) {
    warn(
      `checkout returned order ${run.ids.orderId} but purchases show ${order.id}`,
    );
  }

  return {
    detail: `order ${order.id} completed${amountCents ? ` · ${formatMoneyFromCents(amountCents)}` : ""}`,
    ids: {
      orderId: String(order.id ?? run.ids.orderId ?? ""),
      ...(amountCents ? { orderAmountCents: String(amountCents) } : {}),
      ...(order.stripePaymentIntentId
        ? { paymentIntentId: String(order.stripePaymentIntentId) }
        : {}),
    },
  };
}

async function verifyAttribution() {
  const analytics = await request("/api/marketplace/sales-analytics", {
    cookie: config.adminCookie,
    timeoutMs: 20_000,
  });
  expectOk(analytics, "GET /api/marketplace/sales-analytics");
  const data = analytics.data ?? {};
  const recent = Array.isArray(data.recentSales) ? data.recentSales : [];
  const matched = recent.find(
    (sale) =>
      deepContains(sale, run.ids.orderId) ||
      deepContains(sale, run.ids.listingId),
  );
  if (!matched) {
    throw new Error(
      `producer sales analytics does not show order ${run.ids.orderId} (totalSales=${data.totalSales ?? "?"})`,
    );
  }

  const cycle = await request("/api/admin/beat-money-loop/cycles?limit=10", {
    cookie: config.adminCookie,
    timeoutMs: 20_000,
  });
  let loopEvidence = "loop cycle not checked";
  if (cycle.ok && Array.isArray(cycle.data?.cycles) && run.ids.beatId) {
    const match = cycle.data.cycles.find(
      (entry) => entry?.beatId === run.ids.beatId,
    );
    if (match) {
      loopEvidence = `cycle ${match.status} · revenue ${formatMoneyFromCents(Number(match.revenueCents ?? 0))}`;
    }
  }

  return {
    detail: `sale attributed · revenue ${formatMoneyFromCents(
      Math.round(Number(data.totalRevenue ?? 0) * 100),
    )} · ${loopEvidence}`,
    ids: {},
  };
}

async function verifyPayout() {
  const amountCents = run.ids.orderId ? orderAmountCentsOfRun() : 0;
  const balance = await request("/api/payouts/balance", {
    cookie: config.adminCookie,
    timeoutMs: 20_000,
  });
  expectOk(balance, "GET /api/payouts/balance");
  const balanceCents = Number(
    balance.data?.availableCents ??
      balance.data?.available ??
      balance.data?.availableBalanceCents ??
      NaN,
  );

  const eligibility = await request(
    `/api/kyc/payout-eligibility?amount=${encodeURIComponent(String(amountCents / 100))}`,
    { cookie: config.adminCookie, timeoutMs: 20_000 },
  );
  expectOk(eligibility, "GET /api/kyc/payout-eligibility");

  const ledger = await request("/api/payouts/ledger?limit=25", {
    cookie: config.adminCookie,
    timeoutMs: 20_000,
  });
  expectOk(ledger, "GET /api/payouts/ledger");
  const entry = findLedgerEntry(ledger.data, [
    run.ids.orderId,
    run.ids.checkoutSessionId,
  ]);

  const eligible =
    eligibility.data?.eligible ?? eligibility.data?.canPayout ?? null;
  const detail = [
    Number.isFinite(balanceCents)
      ? `available ${formatMoneyFromCents(balanceCents)}`
      : "balance reported",
    `eligibility ${eligible === null ? "reported" : String(eligible)}`,
    entry ? `ledger entry ${entry.id ?? "(id n/a)"}` : "no ledger entry yet",
  ].join(" · ");

  if (!entry && config.requirePayout) {
    throw new Error(
      `no payout ledger entry references order ${run.ids.orderId} (--require-payout)`,
    );
  }
  if (!entry) {
    warn(
      "no payout ledger entry yet — expected when the platform hold window has not elapsed; " +
        "re-run with --listing-id after the hold, or use --require-payout to gate on it",
    );
  }

  return {
    detail,
    ids: entry?.id ? { ledgerEntryId: String(entry.id) } : {},
  };
}

function orderAmountCentsOfRun() {
  return Number(run.ids.orderAmountCents ?? 0);
}

// ───────────────────────────────────────────────────────────────────────────
// Reporting
// ───────────────────────────────────────────────────────────────────────────

function printSummary() {
  if (config.json) return;
  const width = Math.max(...run.steps.map((s) => s.name.length), 10);
  console.log("");
  console.log("Summary");
  console.log("──────────────────────────────────────────────");
  for (const s of run.steps) {
    console.log(
      `${s.status === "pass" ? "✓" : "✗"} ${s.name.padEnd(width)}  ${String(s.ms).padStart(6)}ms  ${s.status}`,
    );
  }
  const ids = Object.entries(run.ids).filter(
    ([key, value]) =>
      value && key !== "checkoutUrl" && key !== "orderAmountCents",
  );
  if (ids.length) {
    console.log("");
    console.log("Identifiers");
    console.log("──────────────────────────────────────────────");
    for (const [key, value] of ids) console.log(`${key.padEnd(20)} ${value}`);
  }
  if (run.warnings.length) {
    console.log("");
    console.log("Warnings");
    console.log("──────────────────────────────────────────────");
    for (const warning of run.warnings) console.log(`! ${warning}`);
  }
}

function writeReport(fatal, outcome = "passed") {
  const finishedAt = new Date();
  const report = sanitize({
    runner: { name: "money-loop", version: SCRIPT_VERSION },
    runId: run.id,
    startedAt: run.startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - run.startedAt.getTime(),
    target: config.baseUrl,
    mode: config.listingId ? "existing-listing" : "generated-beat",
    host: hostname(),
    license: config.license,
    paymentMode: describePaymentMode(),
    status: outcome,
    fatal: fatal ? redact(fatal) : null,
    warnings: run.warnings,
    steps: run.steps,
    // The checkout URL is a single-use payment capability; keep it in the
    // console prompt for the operator, never in a stored artifact.
    ids: Object.fromEntries(
      Object.entries(run.ids).filter(([key]) => key !== "checkoutUrl"),
    ),
  });

  const dir = join(process.cwd(), "reports", "smoke");
  mkdirSync(dir, { recursive: true });
  const stamp = run.startedAt.toISOString().replace(/[:.]/g, "-");
  const jsonPath = join(dir, `money-loop-${stamp}.json`);
  const logPath = join(dir, `money-loop-${stamp}.log`);
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  writeFileSync(logPath, `${logLines.join("\n")}\n`, "utf8");
  run.reportPath = jsonPath;
  return { report, jsonPath, logPath };
}

// ───────────────────────────────────────────────────────────────────────────
// Main
// ───────────────────────────────────────────────────────────────────────────

function assertSafeTarget() {
  if (isLoopback(config.baseUrl)) return;
  if (config.allowNonLocal && config.allowLive) return;
  throw Object.assign(
    new Error(
      `refusing to run against non-loopback target ${config.baseUrl}. ` +
        "Pass --allow-non-local and set SMOKE_ALLOW_LIVE=1 only when this instance is a staging environment you own.",
    ),
    { code: 3 },
  );
}

function assertConfiguration() {
  const problems = [];
  if (!config.buyerCookie) {
    problems.push(
      `SMOKE_BUYER_COOKIE is not set (needed to buy the listing). ${LOGIN_HINT}`,
    );
  }
  if (!config.listingId && !config.adminCookie) {
    problems.push(
      `SMOKE_ADMIN_COOKIE is not set (needed to trigger and inspect the Beat Money Loop). ${LOGIN_HINT}`,
    );
  }
  if (config.listingId && !config.adminCookie) {
    problems.push(
      `SMOKE_ADMIN_COOKIE is not set (needed to verify sales attribution and payouts). ${LOGIN_HINT}`,
    );
  }
  if (
    config.buyerCookie &&
    config.adminCookie &&
    config.buyerCookie === config.adminCookie
  ) {
    problems.push(
      "SMOKE_BUYER_COOKIE and SMOKE_ADMIN_COOKIE are the same session — you cannot buy your own beat",
    );
  }
  if (
    config.license !== "basic" &&
    !/^[a-z0-9_-]{1,40}$/i.test(config.license)
  ) {
    problems.push("--license contains unexpected characters");
  }
  if (problems.length)
    throw Object.assign(new Error(problems.join("\n")), { code: 2 });
}

async function main() {
  banner();
  assertSafeTarget();

  const plan = [
    "preflight — /health, /ready, /startup media probe, buyer + admin auth",
    config.listingId
      ? `listing — use existing ${config.listingId}`
      : "produce — POST /api/admin/beat-money-loop/run-now, poll /cycles",
    "resolve-listing — find the marketplace listing for the beat",
    "checkout — POST /api/marketplace/checkout/initiate",
    config.pay
      ? "payment — Stripe test-mode confirm or manual checkout URL"
      : "payment — skipped (--no-pay)",
    "verify-order — GET /api/marketplace/purchases",
    "verify-attribution — GET /api/marketplace/sales-analytics + loop cycles",
    "verify-payout — /api/payouts/balance, /api/kyc/payout-eligibility, /api/payouts/ledger",
    "report — reports/smoke/money-loop-<timestamp>.{json,log}",
  ];
  if (config.planOnly) {
    plan.forEach((line, index) =>
      console.log(`${String(index + 1).padStart(2)}. ${line}`),
    );
    return 0;
  }

  assertConfiguration();
  await step("preflight", preflight);

  let listingId = config.listingId;
  if (!listingId) {
    const produced = await step("produce", produceBeat);
    const resolved = await step("resolve-listing", () =>
      resolveListing(produced.ids.beatId),
    );
    listingId = resolved.ids.listingId;
  } else {
    await step("resolve-listing", () => resolveListing(null));
  }

  const checkout = await step("checkout", () => createCheckout(listingId));
  if (checkout.ids?.orderId) run.ids.orderId = checkout.ids.orderId;

  const payment = await step("payment", completePayment);
  if (payment?.pending) {
    outcome = "pending";
    if (!config.json) {
      console.log("");
      console.log(
        "Payment is still pending. Finish the checkout, then re-run with --listing-id to verify settlement.",
      );
    }
    return 4;
  }

  await step("verify-order", verifyOrderSettled);
  await step("verify-attribution", verifyAttribution);
  await step("verify-payout", verifyPayout);

  return 0;
}

let fatal = null;
let exitCode = 0;
let outcome = "passed";
try {
  exitCode = await main();
} catch (error) {
  fatal = error instanceof Error ? error.message : String(error);
  outcome = "failed";
  exitCode = Number(/** @type {any} */ (error)?.code) || 1;
  if (exitCode === 2) {
    emit(`✗ configuration: ${fatal}`);
  } else if (exitCode === 3) {
    emit(`✗ refused: ${fatal}`);
  } else {
    emit(`✗ failed: ${fatal}`);
  }
}

if (!config.planOnly) {
  printSummary();
  const { report, jsonPath } = writeReport(fatal, outcome);

  if (config.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("");
    console.log(`status   ${outcome.toUpperCase()}`);
    console.log(`evidence ${jsonPath}`);
    if (fatal) console.log(`reason   ${redact(fatal)}`);
  }
}

process.exit(exitCode);
