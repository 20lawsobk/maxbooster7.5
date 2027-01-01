/**
 * The owner's private access list (see services/privateGuestAccess.ts):
 * who may sign up and come in while the app is open to administrators only.
 * Administrator role and a completed second sign-in step, like the payment pause.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { require2FA } from "../middleware/auth";
import { logger } from "../logger";
import { PrivateGuestError, privateGuestAccess } from "../services/privateGuestAccess";

const router = Router();

const requireAdmin = (req: Request, res: Response, next: NextFunction) => {
  if (!req.user) return res.status(401).json({ error: "Authentication required" });
  if ((req.user as { role?: string }).role !== "admin") return res.status(403).json({ error: "Admin access required" });
  next();
};

router.use(requireAdmin, require2FA);

router.get("/", async (_req: Request, res: Response) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json({ success: true, guests: await privateGuestAccess.status() });
  } catch (error) {
    logger.warn({ err: error }, "[PrivateAccess] Failed to read the list:");
    res.status(500).json({ error: "Failed to read the private access list" });
  }
});

router.post("/", async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as { firstName?: unknown; madeOn?: unknown; timeZone?: unknown };
    const entry = await privateGuestAccess.add(body, String((req.user as { id: string }).id));
    res.status(201).json({ success: true, entry });
  } catch (error) {
    if (error instanceof PrivateGuestError) return res.status(400).json({ error: error.message });
    logger.warn({ err: error }, "[PrivateAccess] Failed to add an entry:");
    res.status(500).json({ error: "Failed to add to the private access list" });
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  try {
    const removed = await privateGuestAccess.remove(String(req.params.id), String((req.user as { id: string }).id));
    if (!removed) return res.status(404).json({ error: "No such entry" });
    res.json({ success: true });
  } catch (error) {
    logger.warn({ err: error }, "[PrivateAccess] Failed to remove an entry:");
    res.status(500).json({ error: "Failed to remove from the private access list" });
  }
});

export default router;
