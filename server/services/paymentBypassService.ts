import { logger } from "../logger";
import {
  closePause,
  extendPause,
  openPause,
  pauseEnd,
  paymentWaiver,
  windowsFromAudit,
  type PaymentPauseAuditEvent,
  type PaymentPauseWindow,
  type PaymentWaiver,
} from "./paymentPauseRules";

export type { PaymentPauseWindow, PaymentWaiver } from "./paymentPauseRules";

interface PaymentBypassConfig {
  enabled: boolean;
  activatedAt: string | null;
  expiresAt: string | null;
  activatedBy: string | null;
  reason: string | null;
}

const PAYMENT_BYPASS_KEY = "payment_bypass";
const PAYMENT_BYPASS_AUDIT_KEY = "payment_bypass_audit";
/**
 * Every pause that was ever run, kept for good. An account made inside one of
 * them stays free after payment is required again, so this record is what the
 * promise to those accounts rests on. It is never trimmed.
 */
const PAYMENT_BYPASS_WINDOWS_KEY = "payment_bypass_windows";
const DEFAULT_BYPASS_DURATION_HOURS = 24;
const MAX_AUDIT_EVENTS = 500;
const STATUS_WINDOWS = 20;

type PaymentBypassAuditEvent = PaymentPauseAuditEvent;

/** Where the pause keeps its three settings. The app's own is the system_settings table. */
export interface PaymentPauseStore {
  read(key: string): Promise<unknown>;
  write(key: string, value: unknown, description: string, updatedBy: string): Promise<void>;
  /** How many accounts were made between two moments (for the administrators' view). */
  countAccounts?(fromMs: number, toMs: number): Promise<number>;
}

/** The database is loaded only when it is first needed, so the rules can be used without one. */
const databaseStore: PaymentPauseStore = {
  async read(key) {
    const [{ db }, { systemSettings }, { eq }] = await Promise.all([
      import("../db"), import("@shared/schema"), import("drizzle-orm"),
    ]);
    const [setting] = await db.select({ value: systemSettings.value }).from(systemSettings)
      .where(eq(systemSettings.key, key)).limit(1);
    return setting?.value;
  },
  async write(key, value, description, updatedBy) {
    const [{ db }, { systemSettings }] = await Promise.all([import("../db"), import("@shared/schema")]);
    await db.insert(systemSettings).values({ key, value, description, updatedBy })
      .onConflictDoUpdate({ target: systemSettings.key, set: { value, updatedBy, updatedAt: new Date() } });
  },
  async countAccounts(fromMs, toMs) {
    const [{ db }, { users }, { and, gte, lte, sql }] = await Promise.all([
      import("../db"), import("@shared/schema"), import("drizzle-orm"),
    ]);
    const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(users)
      .where(and(gte(users.createdAt, new Date(fromMs)), lte(users.createdAt, new Date(toMs))));
    return Number(row?.count ?? 0);
  },
};

interface PauseState {
  config: PaymentBypassConfig;
  windows: PaymentPauseWindow[];
}

export class PaymentBypassService {
  private cached: PauseState | null = null;
  private cacheExpiry = 0;
  private loading: Promise<PauseState> | null = null;
  private readonly CACHE_TTL_MS = 30000;

  constructor(
    private readonly store: PaymentPauseStore = databaseStore,
    private readonly now: () => number = Date.now,
  ) {}

  private getDefaultConfig(): PaymentBypassConfig {
    return { enabled: false, activatedAt: null, expiresAt: null, activatedBy: null, reason: null };
  }

  private keep(state: PauseState): PauseState {
    this.cached = state;
    this.cacheExpiry = this.now() + this.CACHE_TTL_MS;
    return state;
  }

  private async readWindows(): Promise<PaymentPauseWindow[]> {
    const stored = await this.store.read(PAYMENT_BYPASS_WINDOWS_KEY);
    if (Array.isArray(stored)) return stored as PaymentPauseWindow[];
    // The pauses run before this record was kept are rebuilt once from the administrators' log.
    const audit = await this.store.read(PAYMENT_BYPASS_AUDIT_KEY);
    const rebuilt = windowsFromAudit(Array.isArray(audit) ? (audit as PaymentBypassAuditEvent[]) : []);
    try {
      await this.saveWindows(rebuilt, "system");
    } catch (error) {
      logger.warn({ err: error }, "[PaymentBypass] Could not store the record of earlier pauses; using it from the log");
    }
    return rebuilt;
  }

  private async saveWindows(windows: PaymentPauseWindow[], updatedBy: string): Promise<void> {
    await this.store.write(PAYMENT_BYPASS_WINDOWS_KEY, windows,
      "Every payment pause ever run; accounts made inside one stay free", updatedBy);
  }

  private async saveConfig(config: PaymentBypassConfig, updatedBy: string): Promise<void> {
    await this.store.write(PAYMENT_BYPASS_KEY, config, "Payment requirements bypass configuration", updatedBy);
  }

  private async appendAuditEvent(event: PaymentBypassAuditEvent): Promise<void> {
    const existing = await this.store.read(PAYMENT_BYPASS_AUDIT_KEY);
    const events = [...(Array.isArray(existing) ? (existing as PaymentBypassAuditEvent[]) : []), event].slice(-MAX_AUDIT_EVENTS);
    await this.store.write(PAYMENT_BYPASS_AUDIT_KEY, events,
      "Immutable-style payment bypass administrative audit trail", event.adminId);
  }

  private async getAuditTrail(): Promise<PaymentBypassAuditEvent[]> {
    const stored = await this.store.read(PAYMENT_BYPASS_AUDIT_KEY);
    return Array.isArray(stored) ? (stored as PaymentBypassAuditEvent[]).slice().reverse() : [];
  }

  /**
   * The pause as the database has it. A pause whose time is up is ended here,
   * at the moment it ran out, whoever notices first.
   */
  private async load(): Promise<PauseState> {
    const stored = await this.store.read(PAYMENT_BYPASS_KEY);
    let config = stored && typeof stored === "object" ? (stored as PaymentBypassConfig) : this.getDefaultConfig();
    let windows = await this.readWindows();
    if (config.enabled && config.activatedAt && config.expiresAt) {
      // A running pause always has its entry in the record, with the end it has now,
      // whichever version of the app switched it on or extended it.
      const open = windows.find((window) => window.endedAt === null);
      if (!open || open.endsAt !== config.expiresAt) {
        windows = open ? extendPause(windows, config.expiresAt) : openPause(windows, {
          startedAt: config.activatedAt, endsAt: config.expiresAt, activatedBy: config.activatedBy, reason: config.reason,
        });
        await this.saveWindows(windows, "system");
      }
    }
    if (!config.enabled && windows.some((window) => window.endedAt === null)) {
      // No pause runs, so none may stay open in the record (an end that was only half written).
      windows = closePause(windows, new Date(this.now()).toISOString());
      await this.saveWindows(windows, "system");
    }
    if (config.enabled && config.expiresAt && new Date(config.expiresAt).getTime() <= this.now()) {
      logger.info("[PaymentBypass] Bypass has expired, auto-disabling");
      const expiredAt = config.expiresAt;
      config = this.getDefaultConfig();
      windows = closePause(windows, expiredAt);
      await this.saveConfig(config, "system");
      await this.saveWindows(windows, "system");
      await this.appendAuditEvent({
        action: "deactivated", adminId: "system", occurredAt: expiredAt,
        reason: "Auto-expired after time limit", expiresAt: null,
      });
    }
    return { config, windows };
  }

  /**
   * The pause and the record of pauses, at most 30 seconds old. If the
   * database cannot be read, what was last known is kept: an outage must not
   * take free access away from the accounts that were promised it, and it
   * never starts a pause by itself.
   */
  private async state(): Promise<PauseState> {
    if (this.cached && this.now() < this.cacheExpiry) return this.cached;
    this.loading ??= this.load()
      .then((state) => this.keep(state))
      .catch((error) => {
        logger.warn({ err: error }, "[PaymentBypass] Failed to load the pause:");
        return this.keep(this.cached ?? { config: this.getDefaultConfig(), windows: [] });
      })
      .finally(() => { this.loading = null; });
    return this.loading;
  }

  private running(state: PauseState): boolean {
    const { config } = state;
    return config.enabled === true && (!config.expiresAt || new Date(config.expiresAt).getTime() > this.now());
  }

  async isPaymentBypassed(): Promise<boolean> {
    let state = await this.state();
    if (state.config.enabled && !this.running(state)) {
      // Ran out since it was last read: end it now instead of waiting for the next read.
      this.cacheExpiry = 0;
      state = await this.state();
    }
    return this.running(state);
  }

  /**
   * Is this account excused from paying, and why? "pause": payment is paused
   * for everybody right now. "pause_account": the account was made during a
   * pause and stays free for good. null: the usual rules apply.
   */
  async waiverFor(account: { createdAt?: unknown; subscriptionStatus?: string | null } | null | undefined): Promise<PaymentWaiver> {
    if (!account) return null;
    const paused = await this.isPaymentBypassed();
    const { windows } = await this.state();
    return paymentWaiver(account, { paused, windows }, this.now());
  }

  async activate(
    adminId: string,
    reason?: string,
    durationHours: number = DEFAULT_BYPASS_DURATION_HOURS,
  ): Promise<PaymentBypassConfig> {
    const now = new Date(this.now());
    const expiresAt = new Date(now.getTime() + durationHours * 60 * 60 * 1000);
    const config: PaymentBypassConfig = {
      enabled: true,
      activatedAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      activatedBy: adminId,
      reason: reason || `Payment bypass activated for ${durationHours} hours`,
    };
    // The record first: the pause must never run without the entry that keeps its accounts free.
    const windows = openPause(await this.readWindows(), {
      startedAt: config.activatedAt!, endsAt: config.expiresAt!, activatedBy: adminId, reason: config.reason,
    });
    await this.saveWindows(windows, adminId);
    await this.saveConfig(config, adminId);
    this.keep({ config, windows });
    await this.appendAuditEvent({
      action: "activated", adminId, occurredAt: now.toISOString(),
      reason: config.reason, expiresAt: config.expiresAt, durationHours,
    });
    logger.info(`[PaymentBypass] Activated by ${adminId} until ${expiresAt.toISOString()}`);
    return config;
  }

  async deactivate(adminId: string, reason?: string): Promise<PaymentBypassConfig> {
    const current = await this.load();
    const wasEnabled = current.config.enabled;
    const at = new Date(this.now()).toISOString();
    const config = this.getDefaultConfig();
    const windows = closePause(current.windows, at);
    await this.saveConfig(config, adminId);
    await this.saveWindows(windows, adminId);
    this.keep({ config, windows });
    await this.appendAuditEvent({
      action: "deactivated", adminId, occurredAt: at,
      reason: reason || "Manual deactivation", expiresAt: null,
    });
    if (wasEnabled) {
      logger.info(`[PaymentBypass] Deactivated by ${adminId}. Reason: ${reason || "Manual deactivation"}`);
    }
    return config;
  }

  async getStatus(): Promise<{
    bypassed: boolean;
    config: PaymentBypassConfig;
    timeRemaining: string | null;
    timeRemainingMs: number | null;
    auditTrail: PaymentBypassAuditEvent[];
    /** The latest pauses, newest first, each with the number of accounts made during it. */
    pauses: Array<PaymentPauseWindow & { running: boolean; accountsMade: number | null }>;
    /** Accounts that stay free because they were made during a pause. */
    accountsKeptFree: number | null;
  }> {
    this.cacheExpiry = 0;
    const bypassed = await this.isPaymentBypassed();
    const { config, windows } = await this.state();
    let timeRemaining: string | null = null;
    let timeRemainingMs: number | null = null;
    if (bypassed && config.expiresAt) {
      const diffMs = new Date(config.expiresAt).getTime() - this.now();
      if (diffMs > 0) {
        timeRemainingMs = diffMs;
        timeRemaining = `${Math.floor(diffMs / 3_600_000)}h ${Math.floor((diffMs % 3_600_000) / 60_000)}m`;
      }
    }
    const now = this.now();
    const count = async (window: PaymentPauseWindow): Promise<number | null> => {
      if (!this.store.countAccounts) return null;
      try {
        return await this.store.countAccounts(new Date(window.startedAt).getTime(), pauseEnd(window, now));
      } catch (error) {
        logger.warn({ err: error }, "[PaymentBypass] Could not count the accounts of a pause");
        return null;
      }
    };
    const counts = await Promise.all(windows.map(count));
    const pauses = windows.map((window, index) => ({
      ...window, running: bypassed && window.endedAt === null, accountsMade: counts[index],
    })).reverse().slice(0, STATUS_WINDOWS);
    const accountsKeptFree = counts.some((value) => value === null) ? null
      : counts.reduce<number>((sum, value) => sum + (value ?? 0), 0);
    return { bypassed, config, timeRemaining, timeRemainingMs, auditTrail: await this.getAuditTrail(), pauses, accountsKeptFree };
  }

  async extendBypass(adminId: string, additionalHours: number): Promise<PaymentBypassConfig> {
    const current = await this.load();
    const config = { ...current.config };
    if (!config.enabled || !config.expiresAt) {
      throw new Error("No active bypass to extend");
    }
    const newExpiry = new Date(new Date(config.expiresAt).getTime() + additionalHours * 60 * 60 * 1000);
    config.expiresAt = newExpiry.toISOString();
    config.reason = `${config.reason} | Extended by ${additionalHours}h by ${adminId}`;
    const windows = extendPause(current.windows, config.expiresAt);
    await this.saveWindows(windows, adminId);
    await this.saveConfig(config, adminId);
    this.keep({ config, windows });
    await this.appendAuditEvent({
      action: "extended", adminId, occurredAt: new Date(this.now()).toISOString(),
      reason: config.reason, expiresAt: config.expiresAt, durationHours: additionalHours,
    });
    logger.info(`[PaymentBypass] Extended by ${adminId} until ${newExpiry.toISOString()}`);
    return config;
  }
}

export const paymentBypassService = new PaymentBypassService();
