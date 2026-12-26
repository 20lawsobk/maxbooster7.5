import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { logger } from "../logger.js";
import { requireAuth } from "../middleware/auth.js";
import { createHardenedUpload } from "../middleware/uploadHandler.js";
import {
  RoyaltyImportError,
  royaltiesCSVImportService as service,
} from "../services/royaltiesCSVImportService.js";

const router = Router();
const csv = createHardenedUpload({
  maxFileSize: 20 * 1024 * 1024,
  allowedMimes: ["text/csv", "application/csv", "application/vnd.ms-excel"],
  allowedExtensions: [".csv"],
  label: "royalty statement",
}).single("file");
const column = z.string().max(200).optional();
const mappingSchema = z
  .object({
    source: column, amount: column, occurredAt: column, currency: column,
    title: column, isrc: column, territory: column, units: column,
  })
  .strict();

function mapping(req: Request) {
  if (!req.body?.mapping) return undefined;
  try {
    return mappingSchema.parse(JSON.parse(String(req.body.mapping)));
  } catch {
    throw new RoyaltyImportError("The column choices could not be read");
  }
}
function file(req: Request) {
  if (!req.file?.buffer?.length) throw new RoyaltyImportError("Choose a CSV file");
  return req.file;
}
const answer = (work: (req: Request) => Promise<unknown>, status = 200) =>
  async (req: Request, res: Response) => {
    try {
      return res.status(status).json(await work(req));
    } catch (error) {
      if (error instanceof RoyaltyImportError)
        return res.status(error.status).json({ message: error.message });
      logger.error({ err: error }, "Royalty import request failed");
      return res.status(500).json({ message: "The royalty import could not be completed" });
    }
  };

router.use(requireAuth);
router.get("/", answer(async (req) => ({ imports: await service.list(req.user!.id) })));
router.get("/summary", answer(async (req) => ({ rows: await service.summary(req.user!.id) })));
router.post("/preview", csv, answer((req) => service.preview(file(req).buffer, req.user!.id, mapping(req))));
router.post("/", csv, answer((req) =>
  service.start(file(req).buffer, file(req).originalname, req.user!.id, mapping(req)), 202));
router.delete("/:importId", answer(async (req) => {
  await service.remove(String(req.params.importId), req.user!.id);
  return { success: true };
}));

export default router;
