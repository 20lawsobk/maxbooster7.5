import type { RequestHandler } from "express";

const ALWAYS = /^\/(?:healthz|ready|api|uploads)?\/?$|^\/api\/(?:health|healthz|ready|concurrency)/;

/**
 * Answers at once when too many requests are being worked on, instead of letting
 * them pile up until everybody times out. What is accepted runs to completion.
 */
export function requestLimit(most: number): RequestHandler {
  let active = 0;
  return (req, res, next) => {
    if (ALWAYS.test(req.path)) return next();
    if (active >= most) {
      res.setHeader("Retry-After", "2");
      res.status(503).json({ detail: "MaxCore is busy. Please try again in a moment.", code: "MAXCORE_BUSY" });
      return;
    }
    active++;
    res.once("close", () => { active--; });
    next();
  };
}
