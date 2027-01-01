/**
 * The payment pause. An administrator pauses the requirement to pay; while it
 * runs nobody is asked for a subscription; an account made during it stays
 * free after payment is required again. These tests hold the rules, the
 * service that keeps the record of pauses, every paywall, and what the
 * screens do.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";

const fixtures = vi.hoisted(() => ({ waiver: vi.fn(), getUser: vi.fn() }));
vi.mock("../../server/services/jwtAuthService.js", () => ({ jwtAuthService: { verifyAccessToken: vi.fn() } }));
vi.mock("../../server/storage.js", () => ({ storage: { getUser: fixtures.getUser } }));
vi.mock("../../server/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock("../../server/lib/redisConnectionFactory.js", () => ({ getRedisClient: async () => null }));
vi.mock("../../server/middleware/authAssurance.js", () => ({
  enforceAssurance: () => true,
  markVerifiedJwtFactor: vi.fn(),
}));

import {
  PAUSE_ACCOUNT_MARGIN_MS,
  accountMadeDuringPause,
  closePause,
  extendPause,
  openPause,
  pauseRunning,
  paymentWaiver,
  windowsFromAudit,
  type PaymentPauseWindow,
} from "../../server/services/paymentPauseRules";
import { PaymentBypassService, paymentBypassService, type PaymentPauseStore } from "../../server/services/paymentBypassService";
import { planForNewAccount } from "../../server/services/paymentWaiver";
import { requirePremium } from "../../server/middleware/requirePremium";
import { requireAuth } from "../../server/middleware/auth";
import { blockDemoWrite } from "../../server/auth";
import { subscriptionGate } from "../../client/src/lib/subscriptionGate";

const HOUR = 3_600_000;
const T0 = Date.parse("2027-02-01T12:00:00.000Z");
const at = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();
const made = (offsetMs: number, more: Record<string, unknown> = {}) => ({ createdAt: new Date(T0 + offsetMs), subscriptionStatus: null, ...more });

describe("the rules of a pause", () => {
  const pause: PaymentPauseWindow = { startedAt: at(0), endsAt: at(2 * HOUR), endedAt: at(HOUR), activatedBy: "admin-1", reason: "launch week" };

  it("an account counts as made during a pause only between its start and its end", () => {
    const now = T0 + 10 * HOUR;
    expect(accountMadeDuringPause(new Date(T0 - 60_000), [pause], now)).toBe(false); // a minute before
    expect(accountMadeDuringPause(new Date(T0), [pause], now)).toBe(true);
    expect(accountMadeDuringPause(at(30 * 60_000), [pause], now)).toBe(true); // also as the text a database returns
    expect(accountMadeDuringPause(new Date(T0 + HOUR), [pause], now)).toBe(true);
    // ended early after one hour: the second hour it had been planned for does not count
    expect(accountMadeDuringPause(new Date(T0 + HOUR + 60_000), [pause], now)).toBe(false);
    expect(accountMadeDuringPause(new Date(T0 + 5 * HOUR), [pause], now)).toBe(false);
  });

  it("allows for the database clock and the app clock differing by a moment, and no more", () => {
    const now = T0 + 10 * HOUR;
    expect(accountMadeDuringPause(new Date(T0 - PAUSE_ACCOUNT_MARGIN_MS), [pause], now)).toBe(true);
    expect(accountMadeDuringPause(new Date(T0 - PAUSE_ACCOUNT_MARGIN_MS - 1), [pause], now)).toBe(false);
    expect(accountMadeDuringPause(new Date(T0 + HOUR + PAUSE_ACCOUNT_MARGIN_MS), [pause], now)).toBe(true);
    expect(accountMadeDuringPause(new Date(T0 + HOUR + PAUSE_ACCOUNT_MARGIN_MS + 1), [pause], now)).toBe(false);
  });

  it("a pause nobody ended stops counting when it runs out, and a running one counts up to now", () => {
    const open = { ...pause, endedAt: null };
    expect(accountMadeDuringPause(new Date(T0 + 90 * 60_000), [open], T0 + HOUR)).toBe(false); // not made yet
    expect(accountMadeDuringPause(new Date(T0 + 90 * 60_000), [open], T0 + 100 * 60_000)).toBe(true);
    expect(accountMadeDuringPause(new Date(T0 + 3 * HOUR), [open], T0 + 9 * HOUR)).toBe(false); // it ran out at two hours
    expect(pauseRunning([open], T0 + HOUR)).toBe(true);
    expect(pauseRunning([open], T0 + 2 * HOUR)).toBe(false);
    expect(pauseRunning([pause], T0 + 30 * 60_000)).toBe(false); // ended
  });

  it("an account without a readable creation time is never taken for a pause account", () => {
    for (const createdAt of [undefined, null, "", "not a date", {}]) {
      expect(accountMadeDuringPause(createdAt, [pause], T0 + 10 * HOUR)).toBe(false);
    }
    expect(accountMadeDuringPause(new Date(T0), [{ ...pause, startedAt: "garbage" }], T0 + 10 * HOUR)).toBe(false);
  });

  it("while paused everybody is excused; afterwards only the accounts made during it", () => {
    const after = { paused: false, windows: [pause] };
    expect(paymentWaiver(made(-HOUR), { paused: true, windows: [] }, T0)).toBe("pause");
    expect(paymentWaiver(made(30 * 60_000), after, T0 + 9 * HOUR)).toBe("pause_account");
    expect(paymentWaiver(made(-HOUR), after, T0 + 9 * HOUR)).toBeNull();
    expect(paymentWaiver(made(3 * HOUR), after, T0 + 9 * HOUR)).toBeNull();
    expect(paymentWaiver(null, { paused: true, windows: [pause] }, T0)).toBeNull();
  });

  it.each(["suspended", "banned"])("a %s account is excused by neither", (subscriptionStatus) => {
    expect(paymentWaiver(made(30 * 60_000, { subscriptionStatus }), { paused: true, windows: [pause] }, T0 + 40 * 60_000)).toBeNull();
    expect(paymentWaiver(made(30 * 60_000, { subscriptionStatus }), { paused: false, windows: [pause] }, T0 + 9 * HOUR)).toBeNull();
  });

  it("starting, extending and ending a pause keep every earlier pause as it was", () => {
    let record = openPause([], { startedAt: at(0), endsAt: at(2 * HOUR), activatedBy: "a", reason: null });
    record = extendPause(record, at(5 * HOUR));
    expect(record).toEqual([{ startedAt: at(0), endsAt: at(5 * HOUR), endedAt: null, activatedBy: "a", reason: null }]);
    record = closePause(record, at(3 * HOUR));
    expect(record[0].endedAt).toBe(at(3 * HOUR));
    // a second pause: the first keeps its end, and extending or ending touches only the open one
    record = extendPause(closePause(openPause(record, { startedAt: at(24 * HOUR), endsAt: at(25 * HOUR), activatedBy: "b", reason: "x" }), at(48 * HOUR)), at(99 * HOUR));
    expect(record.map((window) => [window.startedAt, window.endsAt, window.endedAt])).toEqual([
      [at(0), at(5 * HOUR), at(3 * HOUR)],
      [at(24 * HOUR), at(25 * HOUR), at(25 * HOUR)], // closed long after it ran out: it ended when it ran out
    ]);
    // switching a pause on while one runs ends the running one at that moment
    const twice = openPause(openPause([], { startedAt: at(0), endsAt: at(9 * HOUR), activatedBy: "a", reason: null }),
      { startedAt: at(HOUR), endsAt: at(2 * HOUR), activatedBy: "a", reason: null });
    expect(twice.map((window) => window.endedAt)).toEqual([at(HOUR), null]);
  });

  it("the pauses run before the record was kept are rebuilt from the administrators' log", () => {
    const record = windowsFromAudit([
      // out of order on purpose: the log is read by time
      { action: "deactivated", adminId: "admin-1", occurredAt: at(3 * HOUR), reason: "done", expiresAt: null },
      { action: "activated", adminId: "admin-1", occurredAt: at(0), reason: "first", expiresAt: at(2 * HOUR), durationHours: 2 },
      { action: "extended", adminId: "admin-1", occurredAt: at(HOUR), reason: "more", expiresAt: at(4 * HOUR), durationHours: 2 },
      { action: "activated", adminId: "admin-2", occurredAt: at(48 * HOUR), reason: "second", expiresAt: null, durationHours: 6 },
      { action: "deactivated", adminId: "system", occurredAt: at(90 * HOUR), reason: "Auto-expired after time limit", expiresAt: null },
      { action: "activated", adminId: "admin-2", occurredAt: at(100 * HOUR), reason: "third", expiresAt: at(101 * HOUR) },
    ]);
    expect(record.map((window) => [window.startedAt, window.endsAt, window.endedAt, window.activatedBy])).toEqual([
      [at(0), at(4 * HOUR), at(3 * HOUR), "admin-1"],
      [at(48 * HOUR), at(54 * HOUR), at(54 * HOUR), "admin-2"], // noticed late: it ended when it ran out
      [at(100 * HOUR), at(101 * HOUR), null, "admin-2"],
    ]);
    expect(windowsFromAudit([])).toEqual([]);
  });
});

/** The settings table, in memory, with a clock the test moves. */
function world(initial: Record<string, unknown> = {}) {
  const rows = new Map<string, unknown>(Object.entries(initial));
  const clock = { now: T0 };
  const accounts: number[] = [];
  let broken = false;
  const store: PaymentPauseStore = {
    async read(key) { if (broken) throw new Error("database offline"); return structuredClone(rows.get(key)); },
    async write(key, value) { if (broken) throw new Error("database offline"); rows.set(key, structuredClone(value)); },
    async countAccounts(from, to) { return accounts.filter((time) => time >= from && time <= to).length; },
  };
  const service = () => new PaymentBypassService(store, () => clock.now);
  return {
    rows, clock, accounts, store, service,
    tick(ms: number) { clock.now += ms; },
    signUp() { accounts.push(clock.now); return { createdAt: new Date(clock.now), subscriptionStatus: null }; },
    breakDatabase(value = true) { broken = value; },
    windows: () => rows.get("payment_bypass_windows") as PaymentPauseWindow[],
  };
}

describe("the pause service", () => {
  it("asks nobody to pay while paused, and keeps the accounts made during it free afterwards", async () => {
    const w = world(), pause = w.service();
    const before = w.signUp();
    expect(await pause.waiverFor(before)).toBeNull();

    w.tick(HOUR);
    await pause.activate("admin-1", "launch week", 2);
    expect(await pause.isPaymentBypassed()).toBe(true);
    expect(await pause.waiverFor(before)).toBe("pause");
    w.tick(30 * 60_000);
    const during = w.signUp();
    expect(await pause.waiverFor(during)).toBe("pause");

    w.tick(30 * 60_000);
    await pause.deactivate("admin-1", "enough");
    w.tick(60_000);
    const after = w.signUp();
    expect(await pause.isPaymentBypassed()).toBe(false);
    expect(await pause.waiverFor(before)).toBeNull(); // made before the pause: pays again
    expect(await pause.waiverFor(during)).toBe("pause_account"); // made during it: stays free
    expect(await pause.waiverFor(after)).toBeNull(); // made after it: pays

    // for good: a month later, on a worker that has never heard of the pause
    w.tick(30 * 24 * HOUR);
    expect(await w.service().waiverFor(during)).toBe("pause_account");
    expect(await w.service().waiverFor(before)).toBeNull();
    expect(w.windows()).toEqual([{
      startedAt: at(HOUR), endsAt: at(3 * HOUR), endedAt: at(2 * HOUR), activatedBy: "admin-1", reason: "launch week",
    }]);
  });

  it("a pause that runs out ends at that moment, whenever it is noticed", async () => {
    const w = world(), pause = w.service();
    await pause.activate("admin-1", undefined, 1);
    w.tick(30 * 60_000);
    const during = w.signUp();
    w.tick(60 * 60_000); // 90 minutes in: it ran out half an hour ago and nothing has looked yet
    const late = w.signUp();
    expect(await pause.isPaymentBypassed()).toBe(false);
    expect(await pause.waiverFor(during)).toBe("pause_account");
    expect(await pause.waiverFor(late)).toBeNull();
    expect(w.windows()[0]).toMatchObject({ endsAt: at(HOUR), endedAt: at(HOUR) });
    expect(w.rows.get("payment_bypass")).toMatchObject({ enabled: false });
    expect((w.rows.get("payment_bypass_audit") as Array<Record<string, unknown>>).at(-1))
      .toMatchObject({ action: "deactivated", adminId: "system", occurredAt: at(HOUR) });
  });

  it("extending moves the end, and the accounts of the extra time stay free too", async () => {
    const w = world(), pause = w.service();
    await pause.activate("admin-1", "promo", 1);
    w.tick(30 * 60_000);
    await pause.extendBypass("admin-1", 2);
    w.tick(2 * HOUR); // two and a half hours in: only the extension covers this
    expect(await pause.isPaymentBypassed()).toBe(true);
    const extra = w.signUp();
    w.tick(HOUR);
    expect(await pause.isPaymentBypassed()).toBe(false);
    expect(await pause.waiverFor(extra)).toBe("pause_account");
    expect(w.windows()).toHaveLength(1);
    expect(w.windows()[0]).toMatchObject({ startedAt: at(0), endsAt: at(3 * HOUR), endedAt: at(3 * HOUR) });
    await expect(pause.extendBypass("admin-1", 1)).rejects.toThrow("No active bypass to extend");
  });

  it("several pauses each keep their own accounts", async () => {
    const w = world(), pause = w.service();
    await pause.activate("admin-1", "one", 1);
    const first = w.signUp();
    w.tick(2 * HOUR);
    const between = w.signUp();
    w.tick(60_000);
    await pause.activate("admin-1", "two", 1);
    w.tick(10 * 60_000);
    const second = w.signUp();
    w.tick(60_000);
    await pause.activate("admin-2", "three, switched on while two runs", 1); // replaces the running one
    w.tick(2 * HOUR);
    expect(await pause.isPaymentBypassed()).toBe(false);
    expect(await Promise.all([first, between, second].map((account) => pause.waiverFor(account))))
      .toEqual(["pause_account", null, "pause_account"]);
    expect(w.windows().map((window) => window.reason)).toEqual(["one", "two", "three, switched on while two runs"]);
    const status = await pause.getStatus();
    expect(status.bypassed).toBe(false);
    expect(status.pauses.map((entry) => [entry.reason, entry.accountsMade, entry.running])).toEqual([
      ["three, switched on while two runs", 0, false], ["two", 1, false], ["one", 1, false],
    ]);
    expect(status.accountsKeptFree).toBe(2);
    // two ended the moment three was switched on, not when it had been due
    expect(w.windows()[1]).toMatchObject({ endsAt: at(3 * HOUR + 60_000), endedAt: at(2 * HOUR + 12 * 60_000) });
  });

  it("a pause run by the earlier version of the app counts: its record is rebuilt from the log once", async () => {
    const w = world({
      payment_bypass: { enabled: false, activatedAt: null, expiresAt: null, activatedBy: null, reason: null },
      payment_bypass_audit: [
        { action: "activated", adminId: "admin-1", occurredAt: at(-48 * HOUR), reason: "old", expiresAt: at(-46 * HOUR), durationHours: 2 },
        { action: "deactivated", adminId: "admin-1", occurredAt: at(-47 * HOUR), reason: "Manual deactivation", expiresAt: null },
      ],
    });
    const pause = w.service();
    expect(await pause.waiverFor({ createdAt: new Date(T0 - 47.5 * HOUR) })).toBe("pause_account");
    expect(await pause.waiverFor({ createdAt: new Date(T0 - 46.5 * HOUR) })).toBeNull();
    expect(w.windows()).toEqual([{ startedAt: at(-48 * HOUR), endsAt: at(-46 * HOUR), endedAt: at(-47 * HOUR), activatedBy: "admin-1", reason: "old" }]);
  });

  it("a pause already running when this version starts gets its entry, with the end it has now", async () => {
    const w = world({
      payment_bypass: { enabled: true, activatedAt: at(-HOUR), expiresAt: at(3 * HOUR), activatedBy: "admin-1", reason: "running" },
      // the log knows the start, not the extension the old version made without a record
      payment_bypass_audit: [{ action: "activated", adminId: "admin-1", occurredAt: at(-HOUR), reason: "running", expiresAt: at(HOUR), durationHours: 2 }],
    });
    const pause = w.service();
    expect(await pause.isPaymentBypassed()).toBe(true);
    expect(w.windows()).toEqual([{ startedAt: at(-HOUR), endsAt: at(3 * HOUR), endedAt: null, activatedBy: "admin-1", reason: "running" }]);
    // and with no log at all
    const bare = world({ payment_bypass: { enabled: true, activatedAt: at(-HOUR), expiresAt: at(HOUR), activatedBy: "admin-9", reason: "no log" } });
    expect(await bare.service().waiverFor({ createdAt: new Date(T0) })).toBe("pause");
    expect(bare.windows()).toEqual([{ startedAt: at(-HOUR), endsAt: at(HOUR), endedAt: null, activatedBy: "admin-9", reason: "no log" }]);
  });

  it("an end that was only half written is finished: no pause stays open in the record when none runs", async () => {
    const w = world({
      payment_bypass: { enabled: false, activatedAt: null, expiresAt: null, activatedBy: null, reason: null },
      payment_bypass_windows: [{ startedAt: at(-2 * HOUR), endsAt: at(6 * HOUR), endedAt: null, activatedBy: "admin-1", reason: "half ended" }],
    });
    const pause = w.service();
    expect(await pause.isPaymentBypassed()).toBe(false);
    expect(w.windows()[0].endedAt).toBe(at(0));
    w.tick(HOUR);
    expect(await pause.waiverFor({ createdAt: new Date(T0 - HOUR) })).toBe("pause_account");
    expect(await pause.waiverFor({ createdAt: new Date(T0 + 30 * 60_000) })).toBeNull(); // made after it was noticed
  });

  it("a database fault never opens a paywall and never takes free access away", async () => {
    const w = world(), pause = w.service();
    await pause.activate("admin-1", "promo", 1);
    const during = w.signUp();
    w.tick(2 * HOUR);
    expect(await pause.waiverFor(during)).toBe("pause_account");
    w.breakDatabase();
    w.tick(10 * 60_000); // what was read is stale by now, and cannot be read again
    expect(await pause.waiverFor(during)).toBe("pause_account"); // the promise is kept from what was last known
    expect(await pause.waiverFor({ createdAt: new Date(w.clock.now) })).toBeNull();
    expect(await pause.isPaymentBypassed()).toBe(false);
    // a worker that has never read it excuses nobody rather than everybody
    const cold = w.service();
    expect(await cold.isPaymentBypassed()).toBe(false);
    expect(await cold.waiverFor(during)).toBeNull();
    w.breakDatabase(false);
    w.tick(31_000);
    expect(await cold.waiverFor(during)).toBe("pause_account");
  });

  it("reads the database at most once in thirty seconds, however many paywalls ask", async () => {
    const w = world(), reads = vi.spyOn(w.store, "read"), pause = w.service();
    await Promise.all(Array.from({ length: 50 }, () => pause.waiverFor(made(0))));
    const first = reads.mock.calls.length;
    await Promise.all(Array.from({ length: 50 }, () => pause.waiverFor(made(0))));
    expect(reads.mock.calls.length).toBe(first);
    expect(first).toBeLessThanOrEqual(3); // the pause, the record, and once the log to rebuild the record
    w.tick(31_000);
    await pause.waiverFor(made(0));
    expect(reads.mock.calls.length).toBeGreaterThan(first);
  });

  it("the record is written before the pause is switched on", async () => {
    const w = world(), order: string[] = [];
    const write = w.store.write.bind(w.store);
    w.store.write = async (key, ...rest) => { order.push(key); return write(key, ...rest); };
    await w.service().activate("admin-1", "promo", 1);
    expect(order.indexOf("payment_bypass_windows")).toBeLessThan(order.indexOf("payment_bypass"));
    expect(order.indexOf("payment_bypass_windows")).toBeGreaterThanOrEqual(0);
  });
});

function response() {
  const res = { status: vi.fn(), json: vi.fn(), setHeader: vi.fn() };
  res.status.mockReturnValue(res); res.json.mockReturnValue(res);
  return res;
}
const account = (more: Record<string, unknown> = {}) => ({
  id: "artist-1", role: "user", email: "artist@example.test", subscriptionTier: null, subscriptionStatus: null,
  trialEndsAt: null, subscriptionEndsAt: null, createdAt: new Date(T0), ...more,
});

describe("every paywall asks the same question", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    fixtures.waiver.mockReset(); fixtures.getUser.mockReset();
    vi.spyOn(paymentBypassService, "waiverFor").mockImplementation(fixtures.waiver);
  });

  const gates: Array<[string, (user: Record<string, unknown>) => Promise<{ res: ReturnType<typeof response>; next: ReturnType<typeof vi.fn> }>]> = [
    ["the premium gate", async (user) => {
      fixtures.getUser.mockResolvedValue(user);
      const res = response(), next = vi.fn();
      await requirePremium({ user } as unknown as Request, res as unknown as Response, next);
      return { res, next };
    }],
    ["the sign-in gate on a paid page", async (user) => {
      const res = response(), next = vi.fn();
      await requireAuth({ originalUrl: "/api/studio/projects", url: "/api/studio/projects", headers: {}, isAuthenticated: () => true, user, session: {} } as unknown as Request,
        res as unknown as Response, next);
      return { res, next };
    }],
    ["the gate in front of every paid address", async (user) => {
      const res = response(), next = vi.fn();
      await blockDemoWrite({ method: "GET", originalUrl: "/api/dashboard/comprehensive", user, body: {} } as unknown as Request,
        res as unknown as Response, next);
      return { res, next };
    }],
  ];

  describe.each(gates)("%s", (_name, enter) => {
    it("lets in an account that was marked paid because it was made during a pause, with nothing paused now", async () => {
      fixtures.waiver.mockResolvedValue(null);
      const { res, next } = await enter(account({ subscriptionTier: "lifetime", subscriptionStatus: "active" }));
      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
    });

    it("refuses an account without a plan when nothing is paused", async () => {
      fixtures.waiver.mockResolvedValue(null);
      const { res, next } = await enter(account());
      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
      expect(fixtures.waiver).toHaveBeenCalledTimes(1);
    });

    it.each(["pause", "pause_account"])("lets the same account in: %s", async (waiver) => {
      fixtures.waiver.mockResolvedValue(waiver);
      const { res, next } = await enter(account());
      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
    });

    it("does not look up the pause for an account that pays", async () => {
      fixtures.waiver.mockResolvedValue(null);
      const { next } = await enter(account({ subscriptionTier: "monthly", subscriptionStatus: "active", subscriptionEndsAt: new Date(T0 + 99 * 24 * HOUR * 365) }));
      expect(next).toHaveBeenCalledTimes(1);
      if (_name !== "the premium gate") expect(fixtures.waiver).not.toHaveBeenCalled();
    });

    it("stays shut when the pause cannot be read", async () => {
      fixtures.waiver.mockRejectedValue(new Error("database offline"));
      const { res, next } = await enter(account());
      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    });
  });

  it("the sign-in gate lifts an ended trial and an ended plan the same way, and says so only when nothing excuses", async () => {
    const anHourAgo = new Date(Date.now() - HOUR); // this gate reads the real clock
    const trial = account({ trialEndsAt: anHourAgo }), ended = account({ subscriptionTier: "monthly", subscriptionEndsAt: anHourAgo });
    const enter = gates[1][1];
    fixtures.waiver.mockResolvedValue(null);
    expect((await enter(trial)).res.json).toHaveBeenCalledWith(expect.objectContaining({ trialExpired: true }));
    expect((await enter(ended)).res.json).toHaveBeenCalledWith(expect.objectContaining({ subscriptionExpired: true, plan: "monthly" }));
    fixtures.waiver.mockResolvedValue("pause_account");
    expect((await enter(trial)).next).toHaveBeenCalledTimes(1);
    expect((await enter(ended)).next).toHaveBeenCalledTimes(1);
  });

  it("the premium gate says why it let an account in, and a suspended account stays out whatever is paused", async () => {
    const enter = gates[0][1];
    fixtures.waiver.mockResolvedValue("pause");
    expect((await enter(account())).res.setHeader).toHaveBeenCalledWith("X-Payment-Bypass", "active");
    fixtures.waiver.mockResolvedValue("pause_account");
    expect((await enter(account())).res.setHeader).toHaveBeenCalledWith("X-Payment-Bypass", "account");
    fixtures.waiver.mockClear();
    const { res, next } = await enter(account({ subscriptionStatus: "suspended" }));
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
    expect(fixtures.waiver).not.toHaveBeenCalled();
  });
});

describe("an account made during a pause is marked paid", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("starts as lifetime and active while payment is paused, the way the administrator account is set up", async () => {
    vi.spyOn(paymentBypassService, "isPaymentBypassed").mockResolvedValue(true);
    expect(await planForNewAccount()).toEqual({ subscriptionTier: "lifetime", subscriptionStatus: "active" });
  });

  it("starts unpaid when nothing is paused", async () => {
    vi.spyOn(paymentBypassService, "isPaymentBypassed").mockResolvedValue(false);
    expect(await planForNewAccount()).toEqual({});
  });

  it("starts unpaid when the pause cannot be read: a fault never hands out a plan", async () => {
    vi.spyOn(paymentBypassService, "isPaymentBypassed").mockImplementation(async () => { throw new Error("database offline"); });
    expect(await planForNewAccount()).toEqual({});
  });
});

describe("the screens", () => {
  const free = { role: "user", email: "artist@example.test", subscriptionStatus: null };
  it("send an account without a plan to the pricing page only once the server has said payment is not waived", () => {
    expect(subscriptionGate(null)).toBe("login");
    expect(subscriptionGate({ ...free })).toBe("wait"); // the answer to a sign-in: not known yet
    expect(subscriptionGate({ ...free, paymentWaived: null })).toBe("pricing");
    expect(subscriptionGate({ ...free, paymentWaived: "pause" })).toBe("ok");
    expect(subscriptionGate({ ...free, paymentWaived: "pause_account" })).toBe("ok");
  });
  it("leave paying accounts, administrators and the demo as they were", () => {
    expect(subscriptionGate({ ...free, subscriptionStatus: "active" })).toBe("ok");
    expect(subscriptionGate({ ...free, subscriptionStatus: "trialing", paymentWaived: null })).toBe("ok");
    expect(subscriptionGate({ ...free, role: "admin", paymentWaived: null })).toBe("ok");
    expect(subscriptionGate({ ...free, isDemo: true, paymentWaived: null })).toBe("ok");
    expect(subscriptionGate({ ...free, email: "demo@maxbooster.ai", paymentWaived: null })).toBe("ok");
    expect(subscriptionGate({ ...free, subscriptionStatus: "past_due", paymentWaived: null })).toBe("pricing");
  });
});
