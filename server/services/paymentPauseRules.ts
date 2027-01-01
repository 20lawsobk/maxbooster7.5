/**
 * The rules of the payment pause, with nothing else in them: no database, no
 * clock of their own. The service and every paywall decide through these.
 *
 * An administrator can pause the requirement to pay. While a pause runs,
 * nobody is asked for a subscription. An account made during a pause keeps
 * that: it stays free after payment is required again. "Made during a pause"
 * is read from the account's own creation time against the record of every
 * pause that was ever run, so there is nothing to write when somebody signs
 * up and nothing that can be lost.
 */

/** One pause, from the moment it was switched on. Kept for good. */
export interface PaymentPauseWindow {
  /** When the pause began. */
  startedAt: string;
  /** When it ends by itself unless it is ended or extended first. */
  endsAt: string;
  /** When it did end; null while it still runs. */
  endedAt: string | null;
  activatedBy: string | null;
  reason: string | null;
}

/** What the administrators' log of a pause holds (payment_bypass_audit). */
export interface PaymentPauseAuditEvent {
  action: "activated" | "deactivated" | "extended";
  adminId: string;
  occurredAt: string;
  reason: string | null;
  expiresAt: string | null;
  durationHours?: number;
}

/** Why an account is not asked to pay: a pause is running, or the account was made during one. */
export type PaymentWaiver = "pause" | "pause_account" | null;

/**
 * The account's creation time is written by the database and a pause's times
 * by the app, so the two clocks may disagree by a moment. An account made
 * within this margin of a pause counts as made during it.
 */
export const PAUSE_ACCOUNT_MARGIN_MS = 5_000;

const time = (value: unknown): number => {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string" || typeof value === "number") return new Date(value).getTime();
  return Number.NaN;
};

/** The moment a pause stopped counting: when it was ended, else when it ran out, else now. */
export function pauseEnd(window: PaymentPauseWindow, now: number): number {
  const ended = time(window.endedAt);
  if (Number.isFinite(ended)) return ended;
  const due = time(window.endsAt);
  return Number.isFinite(due) ? Math.min(due, now) : now;
}

/** Is a pause running right now, by the record alone? */
export function pauseRunning(windows: readonly PaymentPauseWindow[], now: number): boolean {
  return windows.some((window) => window.endedAt === null && time(window.startedAt) <= now && time(window.endsAt) > now);
}

/** Was an account with this creation time made while payment was paused? */
export function accountMadeDuringPause(
  createdAt: unknown,
  windows: readonly PaymentPauseWindow[],
  now: number,
): boolean {
  const made = time(createdAt);
  if (!Number.isFinite(made)) return false;
  return windows.some((window) => {
    const start = time(window.startedAt);
    if (!Number.isFinite(start)) return false;
    return made >= start - PAUSE_ACCOUNT_MARGIN_MS && made <= pauseEnd(window, now) + PAUSE_ACCOUNT_MARGIN_MS;
  });
}

type PauseAccount = {
  createdAt?: unknown;
  subscriptionStatus?: string | null;
} | null | undefined;

/**
 * Is this account excused from paying, and why? A suspended or banned account
 * never is: a pause lifts the need to pay, not a decision about the account.
 */
export function paymentWaiver(
  account: PauseAccount,
  state: { paused: boolean; windows: readonly PaymentPauseWindow[] },
  now: number,
): PaymentWaiver {
  if (!account) return null;
  if (["suspended", "banned"].includes(account.subscriptionStatus ?? "")) return null;
  if (state.paused) return "pause";
  return accountMadeDuringPause(account.createdAt, state.windows, now) ? "pause_account" : null;
}

/** A new pause begins: any pause still open is closed at that moment. */
export function openPause(
  windows: readonly PaymentPauseWindow[],
  pause: { startedAt: string; endsAt: string; activatedBy: string | null; reason: string | null },
): PaymentPauseWindow[] {
  return [...closePause(windows, pause.startedAt), { ...pause, endedAt: null }];
}

/** The running pause is given a new end. */
export function extendPause(windows: readonly PaymentPauseWindow[], endsAt: string): PaymentPauseWindow[] {
  let last = -1;
  windows.forEach((window, index) => { if (window.endedAt === null) last = index; });
  return windows.map((window, index) => (index === last ? { ...window, endsAt } : window));
}

/** Every pause still open ends: at the given moment, or when it ran out if that came first. */
export function closePause(windows: readonly PaymentPauseWindow[], at: string): PaymentPauseWindow[] {
  return windows.map((window) => {
    if (window.endedAt !== null) return window;
    const due = time(window.endsAt), asked = time(at);
    return { ...window, endedAt: Number.isFinite(due) && due < asked ? window.endsAt : at };
  });
}

/**
 * The record of pauses rebuilt from the administrators' log, oldest event
 * first. Used once, for the pauses that were run before the record was kept.
 */
export function windowsFromAudit(events: readonly PaymentPauseAuditEvent[]): PaymentPauseWindow[] {
  let windows: PaymentPauseWindow[] = [];
  const ordered = [...events].sort((a, b) => time(a.occurredAt) - time(b.occurredAt));
  for (const event of ordered) {
    if (!Number.isFinite(time(event.occurredAt))) continue;
    if (event.action === "activated") {
      const hours = Number.isFinite(event.durationHours) ? Number(event.durationHours) : 0;
      const endsAt = Number.isFinite(time(event.expiresAt))
        ? String(event.expiresAt)
        : new Date(time(event.occurredAt) + hours * 3_600_000).toISOString();
      windows = openPause(windows, { startedAt: event.occurredAt, endsAt, activatedBy: event.adminId ?? null, reason: event.reason ?? null });
    } else if (event.action === "extended") {
      if (Number.isFinite(time(event.expiresAt))) windows = extendPause(windows, String(event.expiresAt));
    } else if (event.action === "deactivated") {
      windows = closePause(windows, event.occurredAt);
    }
  }
  return windows;
}
