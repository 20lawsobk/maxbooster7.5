import { publicPaymentPreferences } from "../lib/paymentPreferencePrivacy.js";
import { Router, Request, Response, NextFunction } from "express";
import { paymentWaiverFor } from "../services/paymentWaiver.js";

const paidRouter = Router();

// Middleware to require paid subscription
async function requirePaid(req: Request, res: Response, next: NextFunction) {
  const unpaid = !req.user ||
    req.user.subscriptionTier === "free" ||
    req.user.subscriptionStatus !== "active";
  // Payment paused for everybody, or an account made during a pause, passes too.
  if (unpaid && !(await paymentWaiverFor(req.user))) {
    return res.status(403).json({ error: "Paid subscription required" });
  }
  next();
}

// Example: Paid user dashboard
paidRouter?.get("/dashboard", requirePaid, (req, res) => {
  const { password, twoFactorSecret, passwordResetToken, emailVerificationToken, ...safeUser } =
    req.user as Record<string, unknown>;
  res.json({ message: "Welcome to the paid user dashboard!", user: { ...safeUser, preferences: publicPaymentPreferences(safeUser.preferences) } });
});

// Example: Paid-only feature
paidRouter?.get("/feature", requirePaid, (_req, res) => {
  res.json({ message: "This is a paid feature.", available: true });
});

export default paidRouter;
