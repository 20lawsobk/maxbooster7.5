/**
 * The payment pause against the real server, real sessions and a real database.
 * Only the owned disposable runner may run this suite.
 *
 * An administrator pauses the requirement to pay. While the pause runs nobody
 * is asked for a subscription. An account made during it stays free after
 * payment is required again; accounts made before or after pay as usual.
 *
 * The pause is switched on and off here the way the admin panel leaves it in
 * the database (system_settings), because the panel itself needs an
 * administrator's second sign-in step. The server re-reads the pause at most
 * every 30 seconds in each of its processes, so each change is given that long
 * to reach all of them before anything is asserted.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { withFixtureDatabase } from "./helpers-http-fixture";

const base = process.env.TEST_BASE_URL!;
const suffix = randomUUID().replaceAll("-", "");
type Json = Record<string, unknown>;

function account(name: string) {
  const cookies = new Map<string, string>();
  const email = `pause_${name}_${suffix}@maxbooster-test.invalid`;
  const password = process.env.PASSWORD as string;
  async function api(method: string, path: string, body?: Json) {
    if (method !== "GET" && !cookies.has("csrf-token")) await api("GET", "/api/csrf-token");
    const headers: Record<string, string> = { "Content-Type": "application/json", "x-maxbooster-fixture-client": `pause-${name}` };
    if (cookies.size) headers.Cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    if (method !== "GET" && cookies.has("csrf-token")) headers["x-csrf-token"] = cookies.get("csrf-token")!;
    const response = await fetch(base + path, { method, headers, redirect: "manual",
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";", 1)[0];
      const equals = pair.indexOf("=");
      cookies.set(pair.slice(0, equals), pair.slice(equals + 1));
    }
    const text = await response.text();
    let data: unknown;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data: data as Json };
  }
  /** A new account with no plan, no trial and nothing else that could let it past a paywall. */
  async function signUp() {
    const registered = await api("POST", "/api/auth/register", {
      email, password, birthdate: "1990-01-01", firstName: "Pause", lastName: "Fixture",
    });
    expect(registered.status).toBe(200);
    await withFixtureDatabase(email, async client => {
      const updated = await client.query(`UPDATE users SET subscription_tier='free', subscription_status='none',
        trial_ends_at=NULL, subscription_ends_at=NULL, onboarding_completed=true WHERE email=$1 AND role='user'`, [email]);
      expect(updated.rowCount).toBe(1);
    });
    cookies.clear();
    expect((await api("POST", "/api/auth/login", { email, password })).status).toBe(200);
  }
  return { email, api, signUp };
}

const before = account("before"), during = account("during"), after = account("after");
const SETTLE_MS = 32_000;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const HOUR = 3_600_000;
let paused = false;
let pauseStart = "";

/** The three rows the admin panel keeps, written as it would leave them. `null` removes them. */
async function store(rows: { config: Json; windows: Json[] } | null): Promise<void> {
  await withFixtureDatabase(before.email, async client => {
    if (!rows) {
      await client.query("DELETE FROM system_settings WHERE key IN ('payment_bypass','payment_bypass_windows','payment_bypass_audit')");
      return;
    }
    for (const [key, value] of [["payment_bypass", rows.config], ["payment_bypass_windows", rows.windows]] as const) {
      await client.query(`INSERT INTO system_settings (key, value, description, updated_by)
        VALUES ($1, $2::jsonb, 'Payment pause (test fixture)', 'payment-pause-test')
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [key, JSON.stringify(value)]);
    }
  });
}
/** The database's own clock: accounts get their creation time from it. */
const databaseNow = () => withFixtureDatabase(before.email, async client =>
  new Date((await client.query("SELECT now() AS now")).rows[0].now).toISOString());

const studio = (user: ReturnType<typeof account>) => user.api("GET", "/api/studio/projects");
const waived = async (user: ReturnType<typeof account>) => (await user.api("GET", "/api/auth/me")).data.paymentWaived;

beforeAll(async () => {
  if (!process.env.MAXBOOSTER_ISOLATED_FIXTURE_TOKEN) throw new Error("Use the owned isolated HTTP runner");
  await before.signUp();
  // Clear of the few seconds the rules allow for two clocks to differ: this
  // account must count as made before the pause, not at its first moment.
  await sleep(7_000);
});

afterAll(async () => {
  // Whatever happened above, the suites that follow find payment required again.
  await store(null);
  if (paused) await sleep(SETTLE_MS);
});

describe("an administrator pauses the requirement to pay", () => {
  it("asks an account without a plan to pay while nothing is paused", async () => {
    const response = await studio(before);
    expect(response.status).toBe(403);
    expect(response.data.code).toBe("PAID_SUBSCRIPTION_REQUIRED");
    expect(await waived(before)).toBeNull();
  });

  it("asks nobody while the pause runs, at every paywall", async () => {
    pauseStart = await databaseNow();
    const ends = new Date(Date.parse(pauseStart) + HOUR).toISOString();
    paused = true;
    await store({
      config: { enabled: true, activatedAt: pauseStart, expiresAt: ends, activatedBy: "payment-pause-test", reason: "payment pause test" },
      windows: [{ startedAt: pauseStart, endsAt: ends, endedAt: null, activatedBy: "payment-pause-test", reason: "payment pause test" }],
    });
    await sleep(SETTLE_MS);

    expect(await waived(before)).toBe("pause");
    expect((await studio(before)).status).toBe(200); // the gate in front of every paid address, and the sign-in gate
    // content analysis has a paywall of its own: past it, the empty request is refused for what it lacks
    const analysis = await before.api("POST", "/api/content-analysis/assets", {});
    expect(analysis.status).toBe(400);

    await during.signUp(); // an account made while payment is paused
    expect((await studio(during)).status).toBe(200);
    expect(await waived(during)).toBe("pause");
  });

  it("keeps the account made during the pause free after payment is required again", async () => {
    const ended = await databaseNow();
    await store({
      config: { enabled: false, activatedAt: null, expiresAt: null, activatedBy: null, reason: null },
      windows: [{ startedAt: pauseStart, endsAt: new Date(Date.parse(pauseStart) + HOUR).toISOString(), endedAt: ended,
        activatedBy: "payment-pause-test", reason: "payment pause test" }],
    });
    await sleep(7_000); // clear of the few seconds allowed for two clocks to differ
    await after.signUp(); // an account made after the pause
    await sleep(SETTLE_MS - 7_000);
    paused = false;

    // made before the pause: pays again
    const early = await studio(before);
    expect(early.status).toBe(403);
    expect(early.data.code).toBe("PAID_SUBSCRIPTION_REQUIRED");
    expect(await waived(before)).toBeNull();

    // made during the pause: still free, at every paywall
    expect(await waived(during)).toBe("pause_account");
    expect((await studio(during)).status).toBe(200);
    expect((await during.api("POST", "/api/content-analysis/assets", {})).status).toBe(400);

    // made after the pause: pays
    const late = await studio(after);
    expect(late.status).toBe(403);
    expect(late.data.code).toBe("PAID_SUBSCRIPTION_REQUIRED");
    expect(await waived(after)).toBeNull();
    const refused = await after.api("POST", "/api/content-analysis/assets", {});
    expect(refused.status).toBe(403);
    expect(refused.data.error).toBe("Paid subscription required");
  });
});
