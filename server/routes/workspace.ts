// @ts-nocheck
import { Router, Request, Response } from "express";
import { z } from "zod";
import { workspaceService, workspaceUpdateSchema } from "../services/workspaceService";
import { rbacService, type Permission } from "../services/rbacService";
import {
  APPROVAL_TRIGGERS,
  ApprovalError,
  approvalWorkflowService,
} from "../services/approvalWorkflowService";
import { ssoService, SsoError } from "../services/ssoService";
import { logger } from "../logger.js";
import { requireAuth } from "../middleware/auth.js";
import { db } from "../db";
import {
  workspaceInvitations,
  workspaceMembers,
  workspaceRoles,
} from "@shared/schema";
import { eq, and } from "drizzle-orm";

const router = Router();

interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email: string;
  };
}

const requireWorkspaceMember = async (
  req: AuthenticatedRequest,
  res: Response,
  next: Function,
) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const workspaceId = (req.params.id as string) || (req.params.workspaceId as string);
    const isMember = await workspaceService?.isWorkspaceMember(
      workspaceId,
      req.user.id,
    );

    if (!isMember) {
      return res.status(403).json({ error: "Not a member of this workspace" });
    }
    next();
  } catch (error) {
    logger.warn("Error in workspace member check:", (error as any)?.message);
    res.status(500).json({ error: "Failed to process request" });
  }
};

const requireWorkspaceAdmin = async (
  req: AuthenticatedRequest,
  res: Response,
  next: Function,
) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const workspaceId = (req.params.id as string) || (req.params.workspaceId as string);
    const [workspace, member] = await Promise.all([
      workspaceService.getWorkspace(workspaceId),
      workspaceService.getMember(workspaceId, req.user.id),
    ]);
    const isAdmin = workspace && member?.status === "active" &&
      (workspace.ownerId === req.user.id || member.role === "admin");

    if (!isAdmin) {
      return res.status(403).json({ error: "Admin access required" });
    }
    next();
  } catch (error) {
    logger.warn("Error in workspace admin check:", (error as any)?.message);
    res.status(500).json({ error: "Failed to process request" });
  }
};

const createWorkspaceSchema = z.object({
  name: z.string().min(1).max(255),
  type: z.enum(["artist", "label", "agency", "management"]),
  description: z.string().optional(),
  settings: z
    .object({
      allowMemberInvites: z.boolean().optional(),
      requireApprovalForReleases: z.boolean().optional(),
      requireApprovalForPayouts: z.boolean().optional(),
      defaultMemberRole: z.string().optional(),
      catalogVisibility: z.enum(["private", "team", "public"]).optional(),
    })
    .optional(),
  branding: z
    .object({
      logo: z.string().optional(),
      colors: z
        .object({
          primary: z.string().optional(),
          secondary: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
});

router.post(
  "/create",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const validatedData = createWorkspaceSchema?.parse(req.body);

      const result = await workspaceService?.createWorkspace({
        ...validatedData,
        ownerId: req.user!.id,
      });

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.status(201).json({ workspace: result.workspace });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .status(400)
          .json({ error: "Invalid request data", details: error.issues });
      }
      logger.warn({ err: error }, "Create workspace error:");
      res.status(500).json({ error: "Failed to create workspace" });
    }
  },
);

router.get(
  "/:id",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const workspace = await workspaceService?.getWorkspace((req.params.id as string));

      if (!workspace) {
        return res.status(404).json({ error: "Workspace not found" });
      }

      res.json({ workspace });
    } catch (error) {
      logger.warn({ err: error }, "Get workspace error:");
      res.status(500).json({ error: "Failed to get workspace" });
    }
  },
);

router.get(
  "/user/workspaces",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const workspaces = await workspaceService?.getUserWorkspaces(req.user!.id);
      res.json({ workspaces });
    } catch (error) {
      logger.warn({ err: error }, "Get user workspaces error:");
      res.status(500).json({ error: "Failed to get workspaces" });
    }
  },
);

router.put(
  "/:id",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const updates = workspaceUpdateSchema.parse(req.body);
      const result = await workspaceService?.updateWorkspace(
        (req.params.id as string),
        updates,
        req.user!.id,
      );

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ workspace: result.workspace });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid request data", details: error.issues });
      }
      logger.warn({ err: error }, "Update workspace error:");
      res.status(500).json({ error: "Failed to update workspace" });
    }
  },
);

router.delete(
  "/:id",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await workspaceService?.deleteWorkspace(
        (req.params.id as string),
        req.user!.id,
      );

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true });
    } catch (error) {
      logger.warn({ err: error }, "Delete workspace error:");
      res.status(500).json({ error: "Failed to delete workspace" });
    }
  },
);

router.get(
  "/:id/members",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const members = await workspaceService?.getMembers((req.params.id as string));
      res.json({ members });
    } catch (error) {
      logger.warn({ err: error }, "Get members error:");
      res.status(500).json({ error: "Failed to get members" });
    }
  },
);

const inviteSchema = z.object({
  email: z.string().email(),
  role: z.enum(["admin", "manager", "member", "viewer"]),
  roleId: z.string().optional(),
  message: z.string().optional(),
});

router.post(
  "/:id/invite",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const validatedData = inviteSchema?.parse(req.body);

      const result = await workspaceService?.inviteMember({
        workspaceId: (req.params.id as string),
        email: validatedData.email,
        role: validatedData.role,
        roleId: validatedData.roleId,
        invitedBy: req.user!.id,
        message: validatedData.message,
      });

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res
        .status(201)
        .json({ invitation: result.invitation, emailSent: result.emailSent });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .status(400)
          .json({ error: "Invalid request data", details: error.issues });
      }
      logger.warn({ err: error }, "Invite member error:");
      res.status(500).json({ error: "Failed to send invitation" });
    }
  },
);

router.post(
  "/invitations/accept",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { token } = req.body;

      if (!token) {
        return res.status(400).json({ error: "Invitation token is required" });
      }

      const [invitation] = await db
        .select({ email: workspaceInvitations.email })
        .from(workspaceInvitations)
        .where(eq(workspaceInvitations.token, token))
        .limit(1);

      if (!invitation) {
        return res.status(400).json({ error: "Invalid invitation token" });
      }

      if (invitation.email.trim().toLowerCase() !== req.user!.email.trim().toLowerCase()) {
        return res.status(403).json({
          error: "This invitation was sent to a different email address",
        });
      }

      const result = await workspaceService?.acceptInvitation(
        token,
        req.user!.id,
      );

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true });
    } catch (error) {
      logger.warn({ err: error }, "Accept invitation error:");
      res.status(500).json({ error: "Failed to accept invitation" });
    }
  },
);

router.get(
  "/:id/invitations",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const invitations = await workspaceService?.getPendingInvitations(
        (req.params.id as string),
      );
      res.json({ invitations });
    } catch (error) {
      logger.warn({ err: error }, "Get invitations error:");
      res.status(500).json({ error: "Failed to get invitations" });
    }
  },
);

router.delete(
  "/:id/invitations/:invitationId",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const [invitation] = await db
        .select({ workspaceId: workspaceInvitations.workspaceId })
        .from(workspaceInvitations)
        .where(eq(workspaceInvitations.id, req.params.invitationId as string))
        .limit(1);

      if (!invitation || invitation.workspaceId !== req.params.id) {
        return res.status(404).json({ error: "Invitation not found" });
      }

      const result = await workspaceService?.cancelInvitation(
        (req.params.invitationId as string),
        req.user!.id,
      );

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true });
    } catch (error) {
      logger.warn({ err: error }, "Cancel invitation error:");
      res.status(500).json({ error: "Failed to cancel invitation" });
    }
  },
);

const updateMemberRoleSchema = z.object({
  role: z.enum(["admin", "manager", "member", "viewer"]),
  roleId: z.string().optional(),
});

router.put(
  "/:id/members/:memberId/role",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const validatedData = updateMemberRoleSchema?.parse(req.body);

      const result = await workspaceService?.updateMemberRole(
        (req.params.id as string),
        (req.params.memberId as string),
        validatedData?.role,
        validatedData?.roleId,
        req.user!.id,
      );

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .status(400)
          .json({ error: "Invalid request data", details: error.issues });
      }
      logger.warn({ err: error }, "Update member role error:");
      res.status(500).json({ error: "Failed to update member role" });
    }
  },
);

router.delete(
  "/:id/members/:memberId",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await workspaceService?.removeMember(
        (req.params.id as string),
        (req.params.memberId as string),
        req.user!.id,
      );

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true });
    } catch (error) {
      logger.warn({ err: error }, "Remove member error:");
      res.status(500).json({ error: "Failed to remove member" });
    }
  },
);

router.get(
  "/:id/roles",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const roles = await rbacService?.getWorkspaceRoles((req.params.id as string));
      res.json({ roles });
    } catch (error) {
      logger.warn({ err: error }, "Get roles error:");
      res.status(500).json({ error: "Failed to get roles" });
    }
  },
);

const createRoleSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().optional(),
  permissions: z.array(
    z.object({
      resource: z.enum([
        "releases",
        "analytics",
        "royalties",
        "social",
        "settings",
        "team",
        "catalog",
        "billing",
      ]),
      actions: z.array(
        z.enum([
          "create",
          "read",
          "update",
          "delete",
          "approve",
          "publish",
          "export",
        ]),
      ),
    }),
  ),
  parentRoleId: z.string().optional(),
  priority: z.number().optional(),
});

router.post(
  "/:id/roles",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const validatedData = createRoleSchema?.parse(req.body);

      const result = await rbacService?.createRole((req.params.id as string), {
        name: validatedData.name,
        description: validatedData.description,
        permissions: validatedData.permissions as Permission[],
        parentRoleId: validatedData.parentRoleId,
        priority: validatedData.priority,
      });

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.status(201).json({ role: result.role });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .status(400)
          .json({ error: "Invalid request data", details: error.issues });
      }
      logger.warn({ err: error }, "Create role error:");
      res.status(500).json({ error: "Failed to create role" });
    }
  },
);

router.put(
  "/:id/roles/:roleId",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const [role] = await db
        .select({ workspaceId: workspaceRoles.workspaceId })
        .from(workspaceRoles)
        .where(eq(workspaceRoles.id, req.params.roleId as string))
        .limit(1);

      if (!role || role.workspaceId !== req.params.id) {
        return res.status(404).json({ error: "Role not found" });
      }

      const updates = createRoleSchema
        .omit({ parentRoleId: true })
        .partial()
        .parse(req.body);
      const result = await rbacService?.updateRole(
        req.params.roleId as string,
        updates as Parameters<typeof rbacService.updateRole>[1],
      );

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ role: result.role });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .status(400)
          .json({ error: "Invalid request data", details: error.issues });
      }
      logger.warn({ err: error }, "Update role error:");
      res.status(500).json({ error: "Failed to update role" });
    }
  },
);

router.delete(
  "/:id/roles/:roleId",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const [role] = await db
        .select({ workspaceId: workspaceRoles.workspaceId })
        .from(workspaceRoles)
        .where(eq(workspaceRoles.id, req.params.roleId as string))
        .limit(1);

      if (!role || role.workspaceId !== req.params.id) {
        return res.status(404).json({ error: "Role not found" });
      }

      const result = await rbacService?.deleteRole((req.params.roleId as string));

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true });
    } catch (error) {
      logger.warn({ err: error }, "Delete role error:");
      res.status(500).json({ error: "Failed to delete role" });
    }
  },
);

router.get(
  "/roles/templates",
  requireAuth,
  async (_req: AuthenticatedRequest, res: Response) => {
    try {
      const templates = rbacService?.getRoleTemplates();
      res.json({ templates });
    } catch (error) {
      logger.warn({ err: error }, "Get role templates error:");
      res.status(500).json({ error: "Failed to get role templates" });
    }
  },
);

router.get(
  "/:id/my-permissions",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const permissions = await rbacService?.getUserPermissions(
        (req.params.id as string),
        req.user!.id,
      );
      res.json({ permissions });
    } catch (error) {
      logger.warn({ err: error }, "Get my permissions error:");
      res.status(500).json({ error: "Failed to get permissions" });
    }
  },
);

/** Shared wrapper: known problems keep their message, the rest stay private. */
const answer =
  (failure: string, work: (req: AuthenticatedRequest) => Promise<unknown>, status = 200) =>
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      return res.status(status).json(await work(req));
    } catch (error) {
      if (error instanceof z.ZodError)
        return res.status(400).json({ error: "Invalid request data", details: error.issues });
      if (error instanceof ApprovalError)
        return res.status(error.status).json({ error: error.message });
      if (error instanceof SsoError)
        return res.status(400).json({ error: error.message });
      logger.error({ err: error }, failure);
      return res.status(500).json({ error: failure });
    }
  };
const param = (req: Request, name: string) => String(req.params[name]);

const workflowSchema = z.object({
  name: z.string().trim().min(1).max(255),
  description: z.string().max(2000).optional(),
  trigger: z.enum(APPROVAL_TRIGGERS),
  steps: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(255),
        approverType: z.enum(["user", "role", "any_admin"]),
        approverId: z.string().max(64).optional(),
        approverRoleId: z.string().max(64).optional(),
        required: z.boolean(),
        timeoutHours: z.number().int().min(1).max(8760).optional(),
      }),
    )
    .min(1)
    .max(20),
  escalationPolicy: z
    .object({
      enabled: z.boolean(),
      timeoutHours: z.number().int().min(1).max(8760),
      escalateTo: z.string().max(64).optional().nullable(),
    })
    .optional(),
  isActive: z.boolean().optional(),
});

router.get("/:id/workflows", requireAuth, requireWorkspaceMember,
  answer("Failed to get workflows", async (req) => ({
    workflows: await approvalWorkflowService.listWorkflows(param(req, "id")),
  })));
router.post("/:id/workflows", requireAuth, requireWorkspaceAdmin,
  answer("Failed to create workflow", async (req) => ({
    workflow: await approvalWorkflowService.createWorkflow(
      param(req, "id"), workflowSchema.parse(req.body), req.user!.id),
  }), 201));
router.put("/:id/workflows/:workflowId", requireAuth, requireWorkspaceAdmin,
  answer("Failed to update workflow", async (req) => ({
    workflow: await approvalWorkflowService.updateWorkflow(
      param(req, "id"), param(req, "workflowId"), workflowSchema.partial().parse(req.body), req.user!.id),
  })));
router.delete("/:id/workflows/:workflowId", requireAuth, requireWorkspaceAdmin,
  answer("Failed to delete workflow", async (req) => {
    await approvalWorkflowService.deleteWorkflow(param(req, "id"), param(req, "workflowId"), req.user!.id);
    return { success: true };
  }));

const approvalSubmitSchema = z.object({
  trigger: z.enum(APPROVAL_TRIGGERS),
  resourceId: z.string().min(1).max(64),
  notes: z.string().max(2000).optional(),
});
router.post("/:id/approvals", requireAuth, requireWorkspaceMember,
  answer("Failed to submit for approval", async (req) => {
    const request = await approvalWorkflowService.submit(
      param(req, "id"), req.user!.id, approvalSubmitSchema.parse(req.body));
    return { approvalRequired: request !== null, request };
  }));
router.get("/:id/approvals/pending", requireAuth, requireWorkspaceMember,
  answer("Failed to get pending approvals", async (req) => ({
    approvals: await approvalWorkflowService.listOpen(param(req, "id"), req.user!.id),
  })));
router.get("/:id/approvals/history", requireAuth, requireWorkspaceMember,
  answer("Failed to get approval history", async (req) => ({
    history: await approvalWorkflowService.history(param(req, "id"),
      Math.min(Math.max(parseInt(String(req.query.limit)) || 50, 1), 500)),
  })));
router.get("/:id/approvals/:requestId", requireAuth, requireWorkspaceMember,
  answer("Failed to get approval request", (req) =>
    approvalWorkflowService.getWithSteps(param(req, "id"), param(req, "requestId"))));

const approvalDecisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  comment: z.string().max(2000).optional(),
});
router.post("/:id/approvals/:requestId/decide", requireAuth, requireWorkspaceMember,
  answer("Failed to process decision", async (req) => {
    const { decision, comment } = approvalDecisionSchema.parse(req.body);
    return { success: true, request: await approvalWorkflowService.decide(
      param(req, "id"), param(req, "requestId"), req.user!.id, decision, comment) };
  }));

router.get(
  "/:id/activity",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const limit = Math.min(parseInt(req.query.limit as string) || 50, 500);
      const offset = Math.min(
        Math.max(parseInt(req.query.offset as string) || 0, 0),
        100_000,
      );
      const activities = await workspaceService?.getAuditLog(
        (req.params.id as string),
        limit,
        offset,
      );

      const formattedActivities = activities?.map((log) => ({
        id: log.id,
        type: log.action,
        userId: log.userId,
        userName: log.userName || "Unknown",
        timestamp: log.createdAt,
        resourceType: log.resourceType,
        resourceId: log.resourceId,
        previousValues: log.previousValues,
        newValues: log.newValues,
        metadata: log.changes,
      }));

      res.json({ activities: formattedActivities });
    } catch (error) {
      logger.warn({ err: error }, "Get activity error:");
      res.status(500).json({ error: "Failed to get activity" });
    }
  },
);

router.get(
  "/:id/audit/export",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const format = (req.query.format as string) || "json";
      const startDate = req.query.startDate as string;
      const endDate = req.query.endDate as string;

      const logs = await workspaceService?.getAuditLog((req.params.id as string), 1000, 0);

      let filteredLogs = logs;
      if (startDate) {
        filteredLogs = filteredLogs?.filter(
          (log) => new Date(log?.createdAt) >= new Date(startDate),
        );
      }
      if (endDate) {
        filteredLogs = filteredLogs?.filter(
          (log) => new Date(log?.createdAt) <= new Date(endDate),
        );
      }

      await workspaceService?.logAuditEvent({
        workspaceId: (req.params.id as string),
        userId: req.user!.id,
        action: "audit.exported",
        resourceType: "audit",
        resourceId: (req.params.id as string),
        newValues: { format, recordCount: filteredLogs.length },
      });

      if (format === "csv") {
        const csvHeaders =
          "id,action,resourceType,resourceId,userId,userName,timestamp\n";
        const csvRows = filteredLogs
          .map(
            (log) =>
              `${log?.id},${log?.action},${log?.resourceType || ""},${log?.resourceId || ""},${log?.userId},${log?.userName || ""},${log?.createdAt}`,
          )
          .join("\n");

        // Strip non-safe characters to prevent HTTP response splitting via header injection.
        const safeId = (req.params.id as string)
          .replace(/[^a-zA-Z0-9_\-]/g, "")
          .slice(0, 64);
        res.setHeader("Content-Type", "text/csv");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename=audit-log-${safeId}.csv`,
        );
        res.send(csvHeaders + csvRows);
      } else {
        const safeId = (req.params.id as string)
          .replace(/[^a-zA-Z0-9_\-]/g, "")
          .slice(0, 64);
        res.setHeader("Content-Type", "application/json");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename=audit-log-${safeId}.json`,
        );
        res.json({ logs: filteredLogs, exportedAt: new Date().toISOString() });
      }
    } catch (error) {
      logger.warn({ err: error }, "Export audit log error:");
      res.status(500).json({ error: "Failed to export audit log" });
    }
  },
);

const shareProjectSchema = z.object({
  memberIds: z.array(z.string()),
  permission: z.enum(["view", "comment", "edit", "admin"]),
});

router.post(
  "/:id/projects/:projectId/share",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const validatedData = shareProjectSchema?.parse(req.body);

      const result = await workspaceService?.shareProject({
        workspaceId: (req.params.id as string),
        projectId: (req.params.projectId as string),
        memberIds: validatedData.memberIds,
        permission: validatedData.permission,
        sharedBy: req.user!.id,
      });

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ shares: result.shares });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .status(400)
          .json({ error: "Invalid request data", details: error.issues });
      }
      logger.warn({ err: error }, "Share project error:");
      res.status(500).json({ error: "Failed to share project" });
    }
  },
);

router.get(
  "/:id/projects/:projectId/shares",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const shares = await workspaceService?.getProjectShares(
        (req.params.projectId as string),
      );
      res.json({ shares });
    } catch (error) {
      logger.warn({ err: error }, "Get project shares error:");
      res.status(500).json({ error: "Failed to get project shares" });
    }
  },
);

router.put(
  "/:id/projects/:projectId/shares/:shareId",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { permission } = req.body;
      const result = await workspaceService?.updateSharePermission(
        (req.params.shareId as string),
        permission,
        req.user!.id,
      );

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true });
    } catch (error) {
      logger.warn({ err: error }, "Update share permission error:");
      res.status(500).json({ error: "Failed to update share permission" });
    }
  },
);

router.delete(
  "/:id/projects/:projectId/shares/:shareId",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await workspaceService?.revokeShare(
        (req.params.shareId as string),
        req.user!.id,
      );

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true });
    } catch (error) {
      logger.warn({ err: error }, "Revoke share error:");
      res.status(500).json({ error: "Failed to revoke share" });
    }
  },
);

const createShareLinkSchema = z.object({
  permission: z.enum(["view", "comment", "edit", "admin"]),
  expirationDays: z.number().optional(),
  password: z.string().optional(),
  allowDownload: z.boolean().optional(),
  requireSignIn: z.boolean().optional(),
});

router.post(
  "/:id/projects/:projectId/share-links",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const validatedData = createShareLinkSchema?.parse(req.body);

      const result = await workspaceService?.createShareLink({
        workspaceId: (req.params.id as string),
        projectId: (req.params.projectId as string),
        ...validatedData,
        createdBy: req.user!.id,
      });

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.status(201).json({ link: result.link });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .status(400)
          .json({ error: "Invalid request data", details: error.issues });
      }
      logger.warn({ err: error }, "Create share link error:");
      res.status(500).json({ error: "Failed to create share link" });
    }
  },
);

router.get(
  "/:id/projects/:projectId/share-links",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const links = await workspaceService?.getShareLinks((req.params.projectId as string));
      res.json({ links });
    } catch (error) {
      logger.warn({ err: error }, "Get share links error:");
      res.status(500).json({ error: "Failed to get share links" });
    }
  },
);

router.delete(
  "/:id/projects/:projectId/share-links/:linkId",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await workspaceService?.revokeShareLink(
        (req.params.linkId as string),
        req.user!.id,
      );

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true });
    } catch (error) {
      logger.warn({ err: error }, "Revoke share link error:");
      res.status(500).json({ error: "Failed to revoke share link" });
    }
  },
);

router.get(
  "/:id/presence",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const presence = await workspaceService?.getWorkspacePresence(
        (req.params.id as string),
      );
      res.json({ presence });
    } catch (error) {
      logger.warn({ err: error }, "Get workspace presence error:");
      res.status(500).json({ error: "Failed to get presence" });
    }
  },
);

router.post(
  "/:id/presence/heartbeat",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const workspaceId = (req.params.id as string);
      await db
        .update(workspaceMembers)
        .set({ lastActiveAt: new Date() })
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            eq(workspaceMembers.userId, userId),
          ),
        );
      res.json({ ok: true, ts: new Date().toISOString() });
    } catch (error) {
      logger.warn({ err: error }, "Presence heartbeat error:");
      res.status(500).json({ error: "Heartbeat failed" });
    }
  },
);

const ssoConfigSchema = z.object({
  provider: z.literal("oidc", { message: "Only OpenID Connect (oidc) is supported" }),
  issuer: z.string().url().max(500),
  clientId: z.string().trim().min(1).max(500),
  clientSecret: z.string().min(1).max(2000).optional(),
  autoJoin: z.boolean().optional(),
});

router.get("/:id/sso/config", requireAuth, requireWorkspaceAdmin,
  answer("Failed to get SSO config", async (req) => ({ config: await ssoService.getConfig(param(req, "id")) })));
router.put("/:id/sso/config", requireAuth, requireWorkspaceAdmin,
  answer("Failed to configure SSO", async (req) => ({
    config: await ssoService.configure(param(req, "id"), ssoConfigSchema.parse(req.body), req.user!.id),
  })));
router.post("/:id/sso/domains/verify", requireAuth, requireWorkspaceAdmin,
  answer("Failed to verify the domain", async (req) => ({
    config: await ssoService.verifyDomain(param(req, "id"),
      z.object({ domain: z.string().min(4).max(253) }).parse(req.body).domain, req.user!.id),
  })));
router.post("/:id/sso/enable", requireAuth, requireWorkspaceAdmin,
  answer("Failed to enable SSO", async (req) => ({
    success: true, config: await ssoService.setActive(param(req, "id"), true, req.user!.id) })));
router.post("/:id/sso/disable", requireAuth, requireWorkspaceAdmin,
  answer("Failed to disable SSO", async (req) => ({
    success: true, config: await ssoService.setActive(param(req, "id"), false, req.user!.id) })));
router.post("/:id/sso/test", requireAuth, requireWorkspaceAdmin,
  answer("Failed to test SSO", async (req) => ({
    success: true, ...(await ssoService.testConnection(param(req, "id"))) })));

const issueScimToken = answer("Failed to issue a SCIM token", async (req) => ({
  success: true,
  token: await ssoService.issueScimToken(param(req, "id"), req.user!.id),
  endpoint: `/api/scim/v2/${param(req, "id")}`,
}));
router.post("/:id/scim/enable", requireAuth, requireWorkspaceAdmin, issueScimToken);
router.post("/:id/scim/rotate-token", requireAuth, requireWorkspaceAdmin, issueScimToken);
router.post("/:id/scim/disable", requireAuth, requireWorkspaceAdmin,
  answer("Failed to disable SCIM", async (req) => {
    await ssoService.disableScim(param(req, "id"), req.user!.id);
    return { success: true };
  }));

router.get(
  "/:id/audit-log",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const limit = Math.min(parseInt(req.query.limit as string) || 100, 500);
      const offset = Math.min(
        Math.max(parseInt(req.query.offset as string) || 0, 0),
        100_000,
      );

      const logs = await workspaceService?.getAuditLog(
        (req.params.id as string),
        limit,
        offset,
      );
      res.json({ logs });
    } catch (error) {
      logger.warn({ err: error }, "Get audit log error:");
      res.status(500).json({ error: "Failed to get audit log" });
    }
  },
);

router.get(
  "/:id/catalog",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const catalog = await workspaceService?.getCatalog((req.params.id as string));
      res.json({ catalog });
    } catch (error) {
      logger.warn({ err: error }, "Get catalog error:");
      res.status(500).json({ error: "Failed to get catalog" });
    }
  },
);

router.post(
  "/:id/catalog",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const hasPermission = await rbacService?.checkPermission(
        (req.params.id as string),
        req.user!.id,
        "catalog",
        "create",
      );
      if (!hasPermission) {
        return res.status(403).json({ error: "Permission denied" });
      }

      const { projectId } = req.body;
      const result = await workspaceService?.addToCatalog(
        (req.params.id as string),
        projectId,
        req.user!.id,
      );

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true });
    } catch (error) {
      logger.warn({ err: error }, "Add to catalog error:");
      res.status(500).json({ error: "Failed to add to catalog" });
    }
  },
);

router.delete(
  "/:id/catalog/:projectId",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const hasPermission = await rbacService?.checkPermission(
        (req.params.id as string),
        req.user!.id,
        "catalog",
        "delete",
      );
      if (!hasPermission) {
        return res.status(403).json({ error: "Permission denied" });
      }

      const result = await workspaceService?.removeFromCatalog(
        (req.params.id as string),
        (req.params.projectId as string),
        req.user!.id,
      );

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true });
    } catch (error) {
      logger.warn({ err: error }, "Remove from catalog error:");
      res.status(500).json({ error: "Failed to remove from catalog" });
    }
  },
);

export default router;
