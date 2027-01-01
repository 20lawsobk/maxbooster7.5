/**
 * Private access: the owner's list of people who may sign up and come in while
 * the app is open to administrators only. Each entry is a first name and a
 * day; it admits the first account made on that day with that first name, and
 * nobody else. These tests hold the rules, the list, the gate and the boundary.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";

const fixtures = vi.hoisted(() => ({ policyRows: vi.fn(), admits: vi.fn(), signUpOpen: vi.fn() }));
vi.mock("../../server/db.js", () => ({
  db: { select: () => ({ from: () => ({ where: fixtures.policyRows }) }) },
}));
vi.mock("../../shared/schema.js", () => ({ systemSettings: { key: "key" } }));
vi.mock("drizzle-orm", () => ({ inArray: vi.fn() }));
vi.mock("../../server/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

import {
  MAX_PRIVATE_GUESTS,
  PrivateGuestAccess,
  PrivateGuestError,
  guestEntryFor,
  localDay,
  privateGuestAccess,
  validGuestEntry,
  type PrivateGuestAccount,
  type PrivateGuestEntry,
  type PrivateGuestStore,
} from "../../server/services/privateGuestAccess";
import { assertRegistrationEnabled, enforceMaintenance } from "../../server/services/governancePolicyService";
import { governanceBoundary } from "../../server/middleware/governanceBoundary";

// Examples only. The real list is the owner's, in the database, and never in this repository.
const ZONE = "America/Detroit";
const DAY = "2027-03-10";
const at = (iso: string) => new Date(iso);
const entry = (more: Partial<PrivateGuestEntry> = {}): PrivateGuestEntry => ({
  id: "entry-1", firstName: "Dana", madeOn: DAY, timeZone: ZONE, addedBy: "admin-1", addedAt: "2027-03-10T12:00:00.000Z", ...more,
});

describe("the rules", () => {
  it("a day is the calendar day where the owner is, not the server's", () => {
    // 03:30 UTC on the 11th is still the evening of the 10th in Detroit
    expect(localDay(at("2027-03-11T03:30:00Z"), ZONE)).toBe("2027-03-10");
    expect(localDay(at("2027-03-10T04:59:59Z"), ZONE)).toBe("2027-03-09");
    expect(localDay(at("2027-03-10T05:00:00Z"), ZONE)).toBe("2027-03-10");
    expect(localDay("2027-03-10T15:00:00Z", "UTC")).toBe("2027-03-10");
    expect(localDay("not a time", ZONE)).toBeNull();
    expect(localDay(at("2027-03-10T15:00:00Z"), "Nowhere/Invented")).toBeNull();
  });

  it("an entry fits only its first name, whatever the case or outer spaces, on its day", () => {
    const list = [entry()];
    expect(guestEntryFor("Dana", at("2027-03-10T18:00:00Z"), list)?.id).toBe("entry-1");
    expect(guestEntryFor("  dANA ", at("2027-03-10T18:00:00Z"), list)?.id).toBe("entry-1");
    expect(guestEntryFor("Dana", at("2027-03-11T18:00:00Z"), list)).toBeNull(); // the day after
    expect(guestEntryFor("Dana", at("2027-03-10T04:00:00Z"), list)).toBeNull(); // still the 9th there
    expect(guestEntryFor("Dan", at("2027-03-10T18:00:00Z"), list)).toBeNull();
    expect(guestEntryFor("Dana Lee", at("2027-03-10T18:00:00Z"), list)).toBeNull();
    for (const name of [undefined, null, "", "   ", 7, {}, ["Dana"]]) {
      expect(guestEntryFor(name, at("2027-03-10T18:00:00Z"), list)).toBeNull();
    }
    expect(guestEntryFor("Dana", at("2027-03-10T18:00:00Z"), [])).toBeNull();
  });

  it("only a plain first name, a real date and a known time zone go on the list", () => {
    expect(validGuestEntry({ firstName: " Dana ", madeOn: DAY, timeZone: ZONE })).toEqual({ ok: true, firstName: "Dana", madeOn: DAY, timeZone: ZONE });
    expect(validGuestEntry({ firstName: "Zoë-Marie O'Neil", madeOn: DAY, timeZone: "UTC" }).ok).toBe(true);
    for (const bad of [
      { firstName: "", madeOn: DAY, timeZone: ZONE }, { firstName: "x".repeat(51), madeOn: DAY, timeZone: ZONE },
      { firstName: "Dana%", madeOn: DAY, timeZone: ZONE }, { firstName: "<script>", madeOn: DAY, timeZone: ZONE },
      { firstName: 7, madeOn: DAY, timeZone: ZONE }, { firstName: "Dana", madeOn: "2027-02-30", timeZone: ZONE },
      { firstName: "Dana", madeOn: "10/03/2027", timeZone: ZONE }, { firstName: "Dana", madeOn: DAY, timeZone: "Nowhere/Invented" },
      { firstName: "Dana", madeOn: DAY }, {},
    ]) expect(validGuestEntry(bad as never).ok, JSON.stringify(bad)).toBe(false);
  });
});

/** The settings row and the accounts table, in memory, with a clock the test moves. */
function world(entries: PrivateGuestEntry[] = [entry()]) {
  const state = { entries: entries as unknown, accounts: [] as PrivateGuestAccount[], broken: false, reads: 0, lookups: 0 };
  const clock = { now: Date.parse("2027-03-10T15:00:00Z") };
  const store: PrivateGuestStore = {
    async readEntries() { state.reads++; if (state.broken) throw new Error("database offline"); return structuredClone(state.entries); },
    async writeEntries(next) { if (state.broken) throw new Error("database offline"); state.entries = structuredClone(next); },
    async accountsNamed(firstName, from, to) {
      state.lookups++;
      if (state.broken) throw new Error("database offline");
      return state.accounts
        .filter((account) => String(account.firstName ?? "").trim().toLowerCase() === firstName.trim().toLowerCase() &&
          account.role === "user" && new Date(account.createdAt as Date).getTime() >= from && new Date(account.createdAt as Date).getTime() <= to)
        .sort((a, b) => new Date(a.createdAt as Date).getTime() - new Date(b.createdAt as Date).getTime() || a.id.localeCompare(b.id));
    },
  };
  let serial = 0;
  return {
    state, clock, store,
    access: () => new PrivateGuestAccess(store, () => clock.now),
    tick(ms: number) { clock.now += ms; },
    signUp(firstName: string, more: Partial<PrivateGuestAccount> = {}) {
      const account = { id: `user-${++serial}`, firstName, createdAt: new Date(clock.now), role: "user", username: `u${serial}`, email: `u${serial}@example.test`, ...more };
      state.accounts.push(account);
      return account;
    },
  };
}
const HOUR = 3_600_000;

describe("the list", () => {
  it("accepts one sign-up with the first name on the day, lets that account in, and shuts the door", async () => {
    const w = world(), access = w.access();
    expect(await access.signUpOpen("Dana")).toBe(true);
    expect(await access.signUpOpen("dana ")).toBe(true);
    expect(await access.signUpOpen("Someone")).toBe(false);
    const dana = w.signUp("Dana");
    // the moment after signing up, with "not made yet" still remembered from the check a moment ago
    expect(await access.admits(dana)).toBe(true);
    expect(await access.signUpOpen("Dana")).toBe(false); // the door is shut
    w.tick(60_000);
    const second = w.signUp("Dana");
    expect(await access.admits(second)).toBe(false); // same first name, same day: not the one
    expect(await access.admits(dana)).toBe(true);
    // for good, and on a server process that has never seen the sign-up
    w.tick(40 * 24 * HOUR);
    expect(await w.access().admits(dana)).toBe(true);
    expect(await w.access().admits(second)).toBe(false);
  });

  it("lets in nobody whose first name or day does not fit, and never an account it was not told about", async () => {
    const w = world(), access = w.access();
    w.tick(-24 * HOUR);
    const early = w.signUp("Dana"); // the day before
    w.tick(24 * HOUR);
    const other = w.signUp("Robin");
    expect(await access.admits(early)).toBe(false);
    expect(await access.admits(other)).toBe(false);
    expect(await access.signUpOpen("Dana")).toBe(true); // the early account does not use up the entry
    expect(await access.admits(null)).toBe(false);
    expect(await access.admits({ id: 5, firstName: "Dana", createdAt: new Date(w.clock.now) })).toBe(false);
    // a forged creation time or first name on the request does not make an account the first one
    const forged = { id: "user-999", firstName: "Dana", createdAt: new Date(w.clock.now), role: "user" };
    expect(await access.admits(forged)).toBe(false);
    // an administrator is not a guest; and an administrator account never uses up an entry
    const admin = w.signUp("Dana", { role: "admin" });
    expect(await access.admits(admin)).toBe(false);
    expect(await access.signUpOpen("Dana")).toBe(true);
  });

  it("closes the sign-up when the day is over, even if nobody came", async () => {
    const w = world(), access = w.access();
    w.tick(14 * HOUR); // 05:00 UTC on the 11th = midnight in Detroit
    expect(await access.signUpOpen("Dana")).toBe(false);
    const late = w.signUp("Dana");
    expect(await access.admits(late)).toBe(false);
    expect((await access.status())[0]).toMatchObject({ signUpOpen: false, account: null });
  });

  it("with an empty list, or one that cannot be read, nobody is let in and no sign-up is open", async () => {
    const empty = world([]);
    const dana = empty.signUp("Dana");
    expect(await empty.access().admits(dana)).toBe(false);
    expect(await empty.access().signUpOpen("Dana")).toBe(false);
    const broken = world();
    const guest = broken.signUp("Dana");
    broken.state.broken = true;
    expect(await broken.access().admits(guest)).toBe(false);
    expect(await broken.access().signUpOpen("Dana")).toBe(false);
    const garbage = world();
    garbage.state.entries = [{ id: "x", firstName: "<b>", madeOn: "never", timeZone: "Nowhere" }, "text", null];
    expect(await garbage.access().signUpOpen("<b>")).toBe(false);
    garbage.state.entries = "not a list";
    expect(await garbage.access().list()).toEqual([]);
  });

  it("the administrator adds and removes entries; removing one locks its account out again", async () => {
    const w = world([]), access = w.access();
    const added = await access.add({ firstName: " Dana ", madeOn: DAY, timeZone: ZONE }, "admin-1");
    expect(added).toMatchObject({ firstName: "Dana", madeOn: DAY, timeZone: ZONE, addedBy: "admin-1" });
    expect(await access.signUpOpen("Dana")).toBe(true);
    const dana = w.signUp("Dana");
    expect(await access.admits(dana)).toBe(true);
    expect(await access.status()).toEqual([expect.objectContaining({
      id: added.id, signUpOpen: false, account: expect.objectContaining({ id: dana.id, username: dana.username }),
    })]);
    await expect(access.add({ firstName: "dana", madeOn: DAY, timeZone: ZONE }, "admin-1")).rejects.toThrow(PrivateGuestError);
    await expect(access.add({ firstName: "Dana", madeOn: "soon", timeZone: ZONE }, "admin-1")).rejects.toThrow("Day must be a real date");
    expect(await access.remove("no-such-entry", "admin-1")).toBe(false);
    expect(await access.remove(added.id, "admin-1")).toBe(true);
    expect(await access.admits(dana)).toBe(false);
    expect(w.state.entries).toEqual([]);
    const full = world(Array.from({ length: MAX_PRIVATE_GUESTS }, (_, index) => entry({ id: `e${index}`, firstName: `Name${"abcdefghij"[index % 10]}${"abcdefghij"[Math.floor(index / 10)]}` })));
    await expect(full.access().add({ firstName: "Dana", madeOn: DAY, timeZone: ZONE }, "admin-1")).rejects.toThrow("at most");
  });

  it("asks the database rarely: the list every 30 seconds, and the account once it is known", async () => {
    const w = world(), access = w.access();
    const dana = w.signUp("Dana");
    const stranger = { id: "user-77", firstName: "Robin", createdAt: new Date(w.clock.now), role: "user" };
    for (let i = 0; i < 40; i++) { await access.admits(dana); await access.admits(stranger); }
    expect(w.state.reads).toBe(1);
    expect(w.state.lookups).toBe(1);
    w.tick(31_000);
    await access.admits(dana);
    expect(w.state.reads).toBe(2);
    expect(w.state.lookups).toBe(1);
  });
});

function response() {
  const res = { status: vi.fn(), json: vi.fn(), setHeader: vi.fn() };
  res.status.mockReturnValue(res); res.json.mockReturnValue(res);
  return res;
}

describe("administrator-only mode with the list", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    fixtures.policyRows.mockReset().mockResolvedValue([]);
    fixtures.admits.mockReset().mockResolvedValue(false);
    fixtures.signUpOpen.mockReset().mockResolvedValue(false);
    vi.spyOn(privateGuestAccess, "admits").mockImplementation(fixtures.admits);
    vi.spyOn(privateGuestAccess, "signUpOpen").mockImplementation(fixtures.signUpOpen);
    vi.stubEnv("MAXBOOSTER_ADMIN_ONLY_MODE", "");
    vi.stubEnv("MAXBOOSTER_PUBLIC_LAUNCH_ENABLED", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  const user = { id: "user-1", role: "user", firstName: "Dana", createdAt: new Date(), subscriptionStatus: "none" };
  const through = async (req: Partial<Request>) => {
    const res = response(), next = vi.fn();
    await enforceMaintenance(req as Request, res as unknown as Response, next);
    return { res, next };
  };

  it("keeps everybody else out and lets the listed account in", async () => {
    const refused = await through({ user } as never);
    expect(refused.res.status).toHaveBeenCalledWith(403);
    expect(refused.res.json).toHaveBeenCalledWith({ error: "Administrator access only", code: "ADMIN_ONLY_MODE" });
    expect(fixtures.admits).toHaveBeenCalledWith(user);
    fixtures.admits.mockResolvedValue(true);
    const admitted = await through({ user } as never);
    expect(admitted.next).toHaveBeenCalledTimes(1);
    expect(admitted.res.status).not.toHaveBeenCalled();
  });

  it("does not consult the list for an administrator, and refuses a visitor who is not signed in", async () => {
    const admin = await through({ user: { ...user, role: "admin" } } as never);
    expect(admin.next).toHaveBeenCalledTimes(1);
    expect(fixtures.admits).not.toHaveBeenCalled();
    fixtures.admits.mockResolvedValue(false);
    const visitor = await through({} as never);
    expect(visitor.res.status).toHaveBeenCalledWith(403);
  });

  it("a listed account is still stopped by maintenance", async () => {
    fixtures.admits.mockResolvedValue(true);
    fixtures.policyRows.mockResolvedValue([{ key: "platform.maintenanceMode", value: true }]);
    const { res, next } = await through({ user } as never);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(next).not.toHaveBeenCalled();
  });

  it("registration stays closed except for the sign-up the list is waiting for", async () => {
    await expect(assertRegistrationEnabled({ firstName: "Robin" })).rejects.toThrow("New registrations are disabled");
    expect(fixtures.signUpOpen).toHaveBeenCalledWith("Robin");
    fixtures.signUpOpen.mockResolvedValue(true);
    await expect(assertRegistrationEnabled({ firstName: "Dana" })).resolves.toBeUndefined();
    // every other way of making an account (Google, paid checkout) hands over no name and stays closed
    fixtures.signUpOpen.mockClear();
    await expect(assertRegistrationEnabled()).rejects.toThrow("New registrations are disabled");
    expect(fixtures.signUpOpen).not.toHaveBeenCalled();
  });

  const boundary = async (method: string, path: string, more: Record<string, unknown> = {}) => {
    const res = response(), next = vi.fn();
    await governanceBoundary({ method, path, headers: {}, get: () => undefined, ...more } as unknown as Request, res as unknown as Response, next);
    return { res, next };
  };

  it("the boundary passes that one sign-up to the registration handler and no other request", async () => {
    const closed = await boundary("POST", "/api/auth/register", { body: { firstName: "Dana", email: "d@example.test" } });
    expect(closed.res.status).toHaveBeenCalledWith(403);
    expect(closed.next).not.toHaveBeenCalled();
    fixtures.signUpOpen.mockResolvedValue(true);
    const open = await boundary("POST", "/api/auth/register", { body: { firstName: "Dana", email: "d@example.test" } });
    expect(open.next).toHaveBeenCalledTimes(1);
    expect(fixtures.signUpOpen).toHaveBeenLastCalledWith("Dana");
    // an open sign-up opens nothing else
    for (const [method, path] of [["POST", "/api/auth/google/signup"], ["GET", "/api/studio/projects"], ["POST", "/api/projects"], ["GET", "/api/admin/users"]]) {
      const other = await boundary(method, path, { body: { firstName: "Dana" } });
      expect(other.res.status, `${method} ${path}`).toHaveBeenCalledWith(403);
      expect(other.next).not.toHaveBeenCalled();
    }
    // and it is not asked for somebody who is already signed in
    fixtures.signUpOpen.mockClear();
    const signedIn = await boundary("POST", "/api/auth/register", { user, body: { firstName: "Dana" } });
    expect(fixtures.signUpOpen).not.toHaveBeenCalled();
    expect(signedIn.res.status).toHaveBeenCalledWith(403);
  });

  it("the sign-up page itself can be opened; it is only the app's shell", async () => {
    expect((await boundary("GET", "/register")).next).toHaveBeenCalledTimes(1);
    expect((await boundary("GET", "/dashboard")).res.status).toHaveBeenCalledWith(403);
  });

  it("once the app is open to everybody the list plays no part", async () => {
    vi.stubEnv("MAXBOOSTER_ADMIN_ONLY_MODE", "false");
    vi.stubEnv("MAXBOOSTER_PUBLIC_LAUNCH_ENABLED", "true");
    const { next } = await through({ user } as never);
    expect(next).toHaveBeenCalledTimes(1);
    expect(fixtures.admits).not.toHaveBeenCalled();
  });
});
