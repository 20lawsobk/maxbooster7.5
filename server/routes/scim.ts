/** SCIM 2.0 endpoints, authenticated by the workspace's own bearer token. */
import express, { Router, type NextFunction, type Request, type Response } from "express";
import { ScimError, scimService } from "../services/scimService.js";
import { ssoService } from "../services/ssoService.js";
import { logger } from "../logger.js";

const router = Router({ mergeParams: true });
const problem = (res: Response, status: number, detail: string, scimType?: string) =>
  res.status(status).type("application/scim+json").json({
    schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
    status: String(status), detail, ...(scimType ? { scimType } : {}),
  });

// The app-wide JSON parser does not read SCIM's own content type.
router.use(express.json({ type: ["application/scim+json", "application/json"], limit: "100kb" }));
router.use("/:workspaceId", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const token = /^Bearer (scim_[0-9a-f]{64})$/.exec(req.headers.authorization ?? "")?.[1];
    const domains = token && await ssoService.authenticateScim(String(req.params.workspaceId), token);
    if (!domains) return problem(res, 401, "A valid SCIM token is required");
    res.locals.domains = domains;
    return next();
  } catch (error) {
    logger.error({ err: error }, "[SCIM] Authentication check failed");
    return problem(res, 500, "Could not check the token");
  }
});

const handle = (status: number, work: (req: Request, res: Response) => Promise<unknown>) =>
  async (req: Request, res: Response) => {
    try {
      const body = await work(req, res);
      if (status === 204) return res.status(204).end();
      return res.status(status).type("application/scim+json").json(body);
    } catch (error) {
      if (error instanceof ScimError) return problem(res, error.status, error.message, error.scimType);
      logger.error({ err: error }, "[SCIM] Request failed");
      return problem(res, 500, "The request could not be completed");
    }
  };
const workspace = (req: Request) => String(req.params.workspaceId);
const id = (req: Request) => String(req.params.userId);

router.get("/:workspaceId/ServiceProviderConfig", handle(200, async () => ({
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
  patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
  filter: { supported: true, maxResults: 200 }, changePassword: { supported: false },
  sort: { supported: false }, etag: { supported: false },
  authenticationSchemes: [{ type: "oauthbearertoken", name: "Bearer token", description: "Workspace SCIM token" }],
})));
router.get("/:workspaceId/Users", handle(200, async (req) => scimService.list(
  workspace(req), req.query.filter, Number(req.query.startIndex ?? 1), Number(req.query.count ?? 100))));
router.get("/:workspaceId/Users/:userId", handle(200, async (req) => scimService.get(workspace(req), id(req))));
router.post("/:workspaceId/Users", handle(201, async (req, res) =>
  scimService.create(workspace(req), res.locals.domains, req.body ?? {})));
router.put("/:workspaceId/Users/:userId", handle(200, async (req) =>
  scimService.replace(workspace(req), id(req), req.body ?? {})));
router.patch("/:workspaceId/Users/:userId", handle(200, async (req) =>
  scimService.patch(workspace(req), id(req), req.body ?? {})));
router.delete("/:workspaceId/Users/:userId", handle(204, async (req) =>
  scimService.remove(workspace(req), id(req))));

export default router;
