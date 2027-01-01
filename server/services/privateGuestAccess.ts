/**
 * Private access: people the owner lets in while the app is open to
 * administrators only.
 *
 * The list lives in the database (system_settings), not in the code, and only
 * an administrator can change it. Each entry names a first name and a day.
 * It admits ONE account: the first account made on that day (in the entry's
 * time zone) with that first name. While that account does not exist yet and
 * the day is not over, a sign-up with that first name is accepted although
 * registration is otherwise closed. Once the account exists the door is shut:
 * a second account with the same first name is not let in.
 *
 * Nothing else about administrator-only mode changes, and a fault here lets
 * nobody in.
 */
import { randomUUID } from "node:crypto";
import { logger } from "../logger.js";

export interface PrivateGuestEntry {
  id: string;
  /** As the owner typed it; compared without regard to case or outer spaces. */
  firstName: string;
  /** The day the account is made, YYYY-MM-DD, in `timeZone`. */
  madeOn: string;
  timeZone: string;
  addedBy: string | null;
  addedAt: string;
}

export interface PrivateGuestAccount {
  id: string;
  firstName: string | null;
  createdAt: Date | string | null;
  role?: string | null;
  username?: string | null;
  email?: string | null;
}

export const PRIVATE_GUESTS_KEY = "private_launch_guests";
export const MAX_PRIVATE_GUESTS = 50;
const CACHE_TTL_MS = 30_000;

/** The calendar day of a moment in a time zone, as YYYY-MM-DD; null when either is not valid. */
export function localDay(moment: unknown, timeZone: string): string | null {
  const date = moment instanceof Date ? moment : new Date(moment as string | number);
  if (Number.isNaN(date.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(date);
    const part = (type: string) => parts.find((entry) => entry.type === type)?.value;
    return `${part("year")}-${part("month")}-${part("day")}`;
  } catch {
    return null;
  }
}

const folded = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim().toLowerCase() : null;

/** The entry an account with this first name, made at this moment, falls under. */
export function guestEntryFor(
  firstName: unknown,
  madeAt: unknown,
  entries: readonly PrivateGuestEntry[],
): PrivateGuestEntry | null {
  const name = folded(firstName);
  if (!name) return null;
  return entries.find((entry) => folded(entry.firstName) === name && localDay(madeAt, entry.timeZone) === entry.madeOn) ?? null;
}

/** What the owner may put on the list. Returns the entry's fields, or why not. */
export function validGuestEntry(input: { firstName?: unknown; madeOn?: unknown; timeZone?: unknown }):
  { ok: true; firstName: string; madeOn: string; timeZone: string } | { ok: false; error: string } {
  const firstName = typeof input.firstName === "string" ? input.firstName.trim() : "";
  if (!/^[\p{L}][\p{L}\p{M}' .-]{0,49}$/u.test(firstName)) {
    return { ok: false, error: "First name must be 1 to 50 letters" };
  }
  const madeOn = typeof input.madeOn === "string" ? input.madeOn.trim() : "";
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(madeOn);
  const parsed = day ? new Date(Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]))) : null;
  if (!day || !parsed || parsed.toISOString().slice(0, 10) !== madeOn) {
    return { ok: false, error: "Day must be a real date written as YYYY-MM-DD" };
  }
  const timeZone = typeof input.timeZone === "string" ? input.timeZone.trim() : "";
  if (!timeZone || timeZone.length > 64 || localDay(new Date(0), timeZone) === null) {
    return { ok: false, error: "Time zone is not one this server knows" };
  }
  return { ok: true, firstName, madeOn, timeZone };
}

/** Where the list and the accounts are read. The app's own is its database. */
export interface PrivateGuestStore {
  readEntries(): Promise<unknown>;
  writeEntries(entries: PrivateGuestEntry[], updatedBy: string): Promise<void>;
  /** Ordinary accounts with this first name (any case) made between two moments, oldest first. */
  accountsNamed(firstName: string, fromMs: number, toMs: number): Promise<PrivateGuestAccount[]>;
}

const databaseStore: PrivateGuestStore = {
  async readEntries() {
    const [{ db }, { systemSettings }, { eq }] = await Promise.all([
      import("../db.js"), import("../../shared/schema.js"), import("drizzle-orm"),
    ]);
    const [row] = await db.select({ value: systemSettings.value }).from(systemSettings)
      .where(eq(systemSettings.key, PRIVATE_GUESTS_KEY)).limit(1);
    return row?.value;
  },
  async writeEntries(entries, updatedBy) {
    const [{ db }, { systemSettings }] = await Promise.all([import("../db.js"), import("../../shared/schema.js")]);
    await db.insert(systemSettings).values({
      key: PRIVATE_GUESTS_KEY, value: entries, updatedBy,
      description: "Accounts let in while the app is open to administrators only",
    }).onConflictDoUpdate({ target: systemSettings.key, set: { value: entries, updatedBy, updatedAt: new Date() } });
  },
  async accountsNamed(firstName, fromMs, toMs) {
    const [{ db }, { users }, { and, asc, eq, gte, lte, sql }] = await Promise.all([
      import("../db.js"), import("../../shared/schema.js"), import("drizzle-orm"),
    ]);
    return db.select({
      id: users.id, firstName: users.firstName, createdAt: users.createdAt,
      role: users.role, username: users.username, email: users.email,
    }).from(users)
      .where(and(
        eq(sql`lower(trim(${users.firstName}))`, firstName.trim().toLowerCase()),
        eq(users.role, "user"),
        gte(users.createdAt, new Date(fromMs)),
        lte(users.createdAt, new Date(toMs)),
      ))
      .orderBy(asc(users.createdAt), asc(users.id))
      .limit(200);
  },
};

const DAY_MS = 86_400_000;

export class PrivateGuestAccess {
  private entries: PrivateGuestEntry[] | null = null;
  private entriesExpiry = 0;
  private readonly chosen = new Map<string, { account: PrivateGuestAccount | null; expires: number }>();

  constructor(
    private readonly store: PrivateGuestStore = databaseStore,
    private readonly now: () => number = Date.now,
  ) {}

  /** The list, at most 30 seconds old. If it cannot be read, nobody is on it. */
  async list(): Promise<PrivateGuestEntry[]> {
    if (this.entries && this.now() < this.entriesExpiry) return this.entries;
    try {
      const stored = await this.store.readEntries();
      this.entries = Array.isArray(stored)
        ? (stored as PrivateGuestEntry[]).filter((entry) => entry && typeof entry.id === "string" &&
            validGuestEntry(entry).ok)
        : [];
    } catch (error) {
      logger.warn({ err: error }, "[PrivateAccess] Could not read the guest list; nobody is let in by it");
      this.entries = [];
    }
    this.entriesExpiry = this.now() + CACHE_TTL_MS;
    return this.entries;
  }

  /** The one account an entry admits: the first ordinary account made on its day with its first name. */
  async accountFor(entry: PrivateGuestEntry, fresh = false): Promise<PrivateGuestAccount | null> {
    const known = this.chosen.get(entry.id);
    // "Not made yet" is remembered for a few seconds only, and never against the
    // account itself: the moment after it signs up it must be let in.
    if (known && this.now() < known.expires && (known.account || !fresh)) return known.account;
    // The day in the entry's time zone lies inside this wider stretch; the exact day is checked per account.
    const noon = Date.parse(`${entry.madeOn}T12:00:00.000Z`);
    const candidates = await this.store.accountsNamed(entry.firstName, noon - 2 * DAY_MS, noon + 2 * DAY_MS);
    const account = candidates.find((candidate) => candidate.role !== "admin" &&
      guestEntryFor(candidate.firstName, candidate.createdAt, [entry]) !== null) ?? null;
    // Once it exists it stays the first; until then look again soon, so a sign-up takes effect at once.
    this.chosen.set(entry.id, { account, expires: this.now() + (account ? 5 * 60_000 : 5_000) });
    return account;
  }

  /** Is this signed-in account the one an entry admits? */
  async admits(user: { id?: unknown; role?: unknown; firstName?: unknown; createdAt?: unknown } | null | undefined): Promise<boolean> {
    if (!user || typeof user.id !== "string" || user.role === "admin") return false;
    // Nearly every account has no first name on file or is not on the list: no lookup for those.
    if (!folded(user.firstName)) return false;
    try {
      const entry = guestEntryFor(user.firstName, user.createdAt, await this.list());
      if (!entry) return false;
      return (await this.accountFor(entry, true))?.id === user.id;
    } catch (error) {
      logger.warn({ err: error }, "[PrivateAccess] Could not tell whether an account is a private guest; it is not let in");
      return false;
    }
  }

  /** May a sign-up with this first name go ahead right now although registration is closed? */
  async signUpOpen(firstName: unknown): Promise<boolean> {
    if (!folded(firstName)) return false;
    try {
      const entry = guestEntryFor(firstName, new Date(this.now()), await this.list());
      if (!entry) return false;
      return (await this.accountFor(entry)) === null;
    } catch (error) {
      logger.warn({ err: error }, "[PrivateAccess] Could not tell whether a private sign-up is open; it is not");
      return false;
    }
  }

  /** For the admin panel: every entry with the account it admits (if made) and whether its sign-up is open. */
  async status(): Promise<Array<PrivateGuestEntry & {
    account: { id: string; username: string | null; email: string | null; createdAt: string | null } | null;
    signUpOpen: boolean;
  }>> {
    this.entriesExpiry = 0;
    const entries = await this.list();
    const today = new Date(this.now());
    return Promise.all(entries.map(async (entry) => {
      this.chosen.delete(entry.id);
      const account = await this.accountFor(entry).catch(() => null);
      return {
        ...entry,
        account: account ? {
          id: account.id, username: account.username ?? null, email: account.email ?? null,
          createdAt: account.createdAt ? new Date(account.createdAt).toISOString() : null,
        } : null,
        signUpOpen: !account && localDay(today, entry.timeZone) === entry.madeOn,
      };
    }));
  }

  async add(input: { firstName?: unknown; madeOn?: unknown; timeZone?: unknown }, adminId: string): Promise<PrivateGuestEntry> {
    const valid = validGuestEntry(input);
    if (!valid.ok) throw new PrivateGuestError(valid.error);
    this.entriesExpiry = 0;
    const entries = await this.list();
    if (entries.some((entry) => folded(entry.firstName) === folded(valid.firstName) &&
        entry.madeOn === valid.madeOn && entry.timeZone === valid.timeZone)) {
      throw new PrivateGuestError("That first name and day are already on the list");
    }
    if (entries.length >= MAX_PRIVATE_GUESTS) throw new PrivateGuestError(`The list holds at most ${MAX_PRIVATE_GUESTS} entries`);
    const entry: PrivateGuestEntry = {
      id: randomUUID(), firstName: valid.firstName, madeOn: valid.madeOn, timeZone: valid.timeZone,
      addedBy: adminId, addedAt: new Date(this.now()).toISOString(),
    };
    const next = [...entries, entry];
    await this.store.writeEntries(next, adminId);
    this.entries = next;
    this.entriesExpiry = this.now() + CACHE_TTL_MS;
    logger.info(`[PrivateAccess] Entry ${entry.id} added by ${adminId} for ${entry.madeOn}`);
    return entry;
  }

  /** Takes an entry off the list. The account it admitted is locked out again from that moment. */
  async remove(id: string, adminId: string): Promise<boolean> {
    this.entriesExpiry = 0;
    const entries = await this.list();
    const next = entries.filter((entry) => entry.id !== id);
    if (next.length === entries.length) return false;
    await this.store.writeEntries(next, adminId);
    this.entries = next;
    this.entriesExpiry = this.now() + CACHE_TTL_MS;
    this.chosen.delete(id);
    logger.info(`[PrivateAccess] Entry ${id} removed by ${adminId}`);
    return true;
  }
}

export class PrivateGuestError extends Error {
  readonly statusCode = 400;
}

export const privateGuestAccess = new PrivateGuestAccess();
