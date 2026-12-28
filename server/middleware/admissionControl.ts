import { monitorEventLoopDelay } from "node:perf_hooks";
import type { NextFunction, Request, Response } from "express";
import { logger } from "../logger.js";

/**
 * Overload protection: when more arrives than this worker can answer, some
 * requests are refused at once and politely, so that the others stay quick.
 * Without it every visitor waits longer and longer until nobody gets an answer.
 *
 * It watches how late the worker is with its own work and how many requests are
 * open. It asks nobody else for that: a shared counter used to cost three calls
 * for every request, and was the first thing to give way under load.
 */
export interface AdmissionSettings {
  /** Requests of the last seconds that may be open at once. */
  mostOpen: number;
  /** Everything that may be open, long uploads and AI work included. */
  mostOpenAtAll: number;
  /** The worker is overloaded when its own timers run this late. */
  lateMs: number;
}

const whole = (value: string | undefined, fallback: number) => {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
};
export const defaultSettings = (): AdmissionSettings => ({
  mostOpen: whole(process.env.MAX_ACTIVE_REQUESTS, 600),
  mostOpenAtAll: whole(process.env.MAX_OPEN_REQUESTS, 3_000),
  lateMs: 120,
});

const TICK_MS = 250;
const SECONDS = 5;

/** Machines that report payments or messages do not try again like a person does. */
const ALWAYS = /^\/(?:health|healthz|ready|api\/(?:health|ready|version|boot-status|webhooks|billing|checkout|stripe)|webhooks)(?:\/|$)/;

export class Admission {
  private share = 1;
  private open = 0;
  private readonly recent = new Array<number>(SECONDS).fill(0);
  private second = 0;
  private refused = 0;
  private reported = 0;
  private quiet = 0;

  constructor(private readonly settings: AdmissionSettings, private readonly random: () => number = Math.random) {}

  /** Called four times a second with how late the worker was in between. */
  tick(lateMs: number, now = Date.now()): void {
    this.turn(now);
    if (lateMs > this.settings.lateMs) { this.share = Math.max(0.05, this.share * 0.8); this.quiet = 0; }
    else if (++this.quiet >= 2) this.share = Math.min(1, this.share + 0.05);
    if (this.refused > this.reported && now - this.lastReport >= 10_000) {
      logger.warn({ refused: this.refused - this.reported, open: this.open, lateMs: Math.round(lateMs) }, "[Overload] Some requests were asked to come back in a moment");
      this.reported = this.refused;
      this.lastReport = now;
    }
  }
  private lastReport = 0;

  private turn(now: number): void {
    const second = Math.floor(now / 1000);
    for (let step = Math.min(SECONDS, second - this.second); step > 0; step--) this.recent[(second - step + 1) % SECONDS] = 0;
    this.second = Math.max(this.second, second);
  }

  /** Returns what to call when the request is over, or null when it is refused. */
  enter(path: string, signedIn: boolean, now = Date.now()): (() => void) | null {
    this.turn(now);
    if (!ALWAYS.test(path)) {
      const recent = this.recent.reduce((sum, count) => sum + count, 0);
      const crowded = Math.max(recent / this.settings.mostOpen, this.open / this.settings.mostOpenAtAll);
      // Who is signed in is in the middle of something: strangers are asked first.
      const share = Math.min(this.share, crowded >= 1 ? 0 : 1) + (signedIn && crowded < 1.25 ? Math.min(0.4, this.share) : 0);
      if (this.random() >= share) { this.refused++; return null; }
    }
    const slot = this.second % SECONDS, since = this.second;
    this.recent[slot]++;
    this.open++;
    let over = false;
    return () => {
      if (over) return;
      over = true;
      this.open--;
      if (this.second - since < SECONDS && this.recent[slot] > 0) this.recent[slot]--;
    };
  }

  status() {
    return { open: this.open, admittedShare: Number(this.share.toFixed(2)), refused: this.refused, ...this.settings };
  }
}

export const admission = new Admission(defaultSettings());

/** Mounted first, so that a refusal costs next to nothing. */
export function admissionControl() {
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  setInterval(() => {
    // The histogram counts the 20 ms between its own samples as delay.
    admission.tick(Math.max(0, delay.percentile(50) / 1e6 - 20));
    delay.reset();
  }, TICK_MS).unref();

  return (req: Request, res: Response, next: NextFunction): void => {
    const done = admission.enter(req.path, req.headers.cookie?.includes("sessionId=") ?? false);
    if (!done) {
      res.setHeader("Retry-After", "2");
      res.setHeader("Cache-Control", "no-store");
      res.status(503);
      if (req.path.startsWith("/api/")) res.json({ error: "Max Booster is very busy. Please try again in a moment.", code: "BUSY", retryAfter: 2 });
      else res.type("html").send(BUSY_PAGE);
      return;
    }
    res.once("close", done);
    next();
  };
}

/** Tries again by itself, so that nobody has to press anything. */
const BUSY_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="3"><title>One moment</title></head><body style="font-family:system-ui,sans-serif;background:#0b0b12;color:#fff;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center"><main><h1>One moment</h1><p>Many people are here right now. This page opens by itself in a few seconds.</p></main></body></html>`;
