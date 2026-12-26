import { Router, type Request, type Response } from "express";
import { ssoService, SsoError, type SsoSignInRequest } from "../services/ssoService.js";
import { sessionAuthority } from "../services/sessionAuthority.js";
import { storage } from "../storage.js";
import { logger } from "../logger.js";

const router = Router();
type SsoSession = Request["session"] & { pendingSso?: SsoSignInRequest };

const callbackUrl = () =>
  `${(process.env.APP_URL || "https://maxbooster.replit.app").replace(/\/+$/, "")}/api/sso/callback`;
const save = (req: Request) =>
  new Promise<void>((resolve, reject) =>
    req.session.save((error) => (error ? reject(error) : resolve())));
const regenerate = (req: Request) =>
  new Promise<void>((resolve, reject) =>
    req.session.regenerate((error) => (error ? reject(error) : resolve())));

function fail(res: Response, error: unknown): void {
  const reason = error instanceof SsoError && /^[a-z_]+$/.test(error.message)
    ? error.message : "sso_failed";
  if (reason === "sso_failed") logger.warn({ err: error }, "[SSO] Sign-in failed");
  res.redirect(`/login?error=${reason}`);
}

/** /api/sso/start?email=name@company.com or ?workspace=<id> */
router.get("/start", async (req: Request, res: Response) => {
  try {
    const email = typeof req.query.email === "string" ? req.query.email : undefined;
    const workspaceId = typeof req.query.workspace === "string"
      ? req.query.workspace
      : email ? await ssoService.findWorkspaceForEmail(email) : null;
    if (!workspaceId) return res.redirect("/login?error=sso_not_available");
    const { url, pending } = await ssoService.beginSignIn(workspaceId, callbackUrl(), email);
    (req.session as SsoSession).pendingSso = pending;
    await save(req);
    return res.redirect(url);
  } catch (error) {
    return fail(res, error);
  }
});

router.get("/callback", async (req: Request, res: Response) => {
  const session = req.session as SsoSession;
  const pending = session.pendingSso;
  delete session.pendingSso; // one attempt per request, whatever the outcome
  try {
    if (!pending) throw new SsoError("invalid_state");
    if (req.query.error) throw new SsoError("access_denied");
    const { userId } = await ssoService.completeSignIn(
      pending, { state: req.query.state, code: req.query.code }, callbackUrl());
    // Same session steps as password and Google sign-in, second factor included.
    await regenerate(req);
    const authGeneration = await (await sessionAuthority()).issue(userId);
    const user = await storage.getUser(userId);
    if (!user) throw new SsoError("account_required");
    if (user.twoFactorEnabled) {
      if (!user.twoFactorSecret) throw new SsoError("authenticator_recovery_required");
      Object.assign(req.session, {
        pendingMfa: { userId, generation: authGeneration, expiresAt: Date.now() + 300_000 },
      });
      await save(req);
      return res.redirect("/api/auth/2fa/challenge");
    }
    Object.assign(req.session, {
      userId, authGeneration, reauthenticatedAt: Date.now(), reauthenticatedUserId: userId,
    });
    await save(req);
    return res.redirect(user.onboardingCompleted === false ? "/onboarding" : "/dashboard");
  } catch (error) {
    return fail(res, error);
  }
});

export default router;
