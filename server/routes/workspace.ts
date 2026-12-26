// @ts-nocheck
import { Router, Request, Response } from "express";
import { z } from "zod";
import { workspaceService, workspaceUpdateSchema } from "../services/workspaceService";
import { rbacService, type Permission } from "../services/rbacService";
import {
  approvalWorkflowService,
  type WorkflowStep,
} from "../services/approvalWorkflowService";
import {
  ssoService,
  type SAMLMetadata,
  type OIDCMetadata,
} from "../services/ssoService";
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

router.get(
  "/:id/workflows",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const workflows = await approvalWorkflowService?.getWorkspaceWorkflows(
        (req.params.id as string),
      );
      res.json({ workflows });
    } catch (error) {
      logger.warn({ err: error }, "Get workflows error:");
      res.status(500).json({ error: "Failed to get workflows" });
    }
  },
);

const createWorkflowSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().optional(),
  trigger: z.enum([
    "release",
    "payout",
    "social_post",
    "royalty_split",
    "contract",
    "catalog_change",
  ]),
  steps: z.array(
    z.object({
      stepNumber: z.number(),
      name: z.string(),
      approverType: z.enum(["user", "role", "any_admin"]),
      approverId: z.string().optional(),
      approverRoleId: z.string().optional(),
      required: z.boolean(),
      timeoutHours: z.number().optional(),
    }),
  ),
  escalationPolicy: z
    .object({
      enabled: z.boolean(),
      timeoutHours: z.number(),
      escalateTo: z.string().optional().nullable(),
      notifyOnEscalate: z.boolean().optional(),
    })
    .optional(),
  conditions: z.any().optional(),
});

router.post(
  "/:id/workflows",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const validatedData = createWorkflowSchema?.parse(req.body);

      const result = await approvalWorkflowService?.createWorkflow({
        workspaceId: (req.params.id as string),
        name: validatedData.name,
        description: validatedData.description,
        trigger: validatedData.trigger,
        steps: validatedData.steps as WorkflowStep[],
        escalationPolicy: validatedData.escalationPolicy,
        conditions: validatedData.conditions,
        createdBy: req.user!.id,
      });

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.status(201).json({ workflow: result.workflow });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .status(400)
          .json({ error: "Invalid request data", details: error.issues });
      }
      logger.warn({ err: error }, "Create workflow error:");
      res.status(500).json({ error: "Failed to create workflow" });
    }
  },
);

router.put(
  "/:id/workflows/:workflowId",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await approvalWorkflowService?.updateWorkflow(
        (req.params.workflowId as string),
        req.body,
        req.user!.id,
      );

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ workflow: result.workflow });
    } catch (error) {
      logger.warn({ err: error }, "Update workflow error:");
      res.status(500).json({ error: "Failed to update workflow" });
    }
  },
);

router.delete(
  "/:id/workflows/:workflowId",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await approvalWorkflowService?.deleteWorkflow(
        (req.params.workflowId as string),
        req.user!.id,
      );

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true });
    } catch (error) {
      logger.warn({ err: error }, "Delete workflow error:");
      res.status(500).json({ error: "Failed to delete workflow" });
    }
  },
);

router.get(
  "/:id/approvals/pending",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const pendingApprovals =
        await approvalWorkflowService?.getPendingApprovals(
          (req.params.id as string),
          req.user!.id,
        );
      res.json({ approvals: pendingApprovals });
    } catch (error) {
      logger.warn({ err: error }, "Get pending approvals error:");
      res.status(500).json({ error: "Failed to get pending approvals" });
    }
  },
);

router.get(
  "/:id/approvals/history",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const limit = Math.min(parseInt(req.query.limit as string) || 50, 500);
      const history = await approvalWorkflowService?.getApprovalHistory(
        (req.params.id as string),
        limit,
      );
      res.json({ history });
    } catch (error) {
      logger.warn({ err: error }, "Get approval history error:");
      res.status(500).json({ error: "Failed to get approval history" });
    }
  },
);

router.get(
  "/:id/approvals/:requestId",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await approvalWorkflowService?.getApprovalRequestWithSteps(
        (req.params.requestId as string),
      );

      if (!result) {
        return res.status(404).json({ error: "Approval request not found" });
      }

      res.json(result);
    } catch (error) {
      logger.warn({ err: error }, "Get approval request error:");
      res.status(500).json({ error: "Failed to get approval request" });
    }
  },
);

const approvalDecisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  comment: z.string().optional(),
});

router.post(
  "/:id/approvals/:requestId/decide",
  requireAuth,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const validatedData = approvalDecisionSchema?.parse(req.body);
      const { stepNumber } = req.body;

      const result = await approvalWorkflowService?.processApprovalDecision(
        (req.params.requestId as string),
        stepNumber,
        validatedData?.decision,
        req.user!.id,
        validatedData?.comment,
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
      logger.warn({ err: error }, "Process approval decision error:");
      res.status(500).json({ error: "Failed to process decision" });
    }
  },
);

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

router.get(
  "/:id/sso/config",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const config = await ssoService?.getSSOConfig((req.params.id as string));
      res.json({ config });
    } catch (error) {
      logger.warn({ err: error }, "Get SSO config error:");
      res.status(500).json({ error: "Failed to get SSO config" });
    }
  },
);

const samlConfigSchema = z.object({
  entityId: z.string(),
  ssoUrl: z.string().url(),
  sloUrl: z.string().url().optional(),
  certificate: z.string(),
  signatureAlgorithm: z.string().optional(),
  digestAlgorithm: z.string().optional(),
});

const oidcConfigSchema = z.object({
  issuer: z.string().url(),
  authorizationEndpoint: z.string().url(),
  tokenEndpoint: z.string().url(),
  userinfoEndpoint: z.string().url(),
  jwksUri: z.string().url(),
  clientId: z.string(),
  clientSecret: z.string().optional(),
  scopes: z.array(z.string()),
});

const ssoConfigSchema = z.object({
  provider: z.enum(["saml", "oidc"]),
  metadata: z.union([samlConfigSchema, oidcConfigSchema]),
  attributeMapping: z
    .object({
      email: z.string(),
      firstName: z.string(),
      lastName: z.string(),
      groups: z.string().optional(),
    })
    .optional(),
  allowedDomains: z.array(z.string()).optional(),
  autoProvision: z.boolean().optional(),
  jitProvisioning: z.boolean().optional(),
  defaultRoleId: z.string().optional(),
});

router.put(
  "/:id/sso/config",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const validatedData = ssoConfigSchema?.parse(req.body);

      let result;
      if (validatedData?.provider === "saml") {
        result = await ssoService?.configureSAML(
          (req.params.id as string),
          validatedData?.metadata as SAMLMetadata,
          {
            attributeMapping: validatedData.attributeMapping,
            allowedDomains: validatedData.allowedDomains,
            autoProvision: validatedData.autoProvision,
            jitProvisioning: validatedData.jitProvisioning,
            defaultRoleId: validatedData.defaultRoleId,
            configuredBy: req.user!.id,
          },
        );
      } else {
        result = await ssoService?.configureOIDC(
          (req.params.id as string),
          validatedData?.metadata as OIDCMetadata,
          {
            attributeMapping: validatedData.attributeMapping,
            allowedDomains: validatedData.allowedDomains,
            autoProvision: validatedData.autoProvision,
            jitProvisioning: validatedData.jitProvisioning,
            defaultRoleId: validatedData.defaultRoleId,
            configuredBy: req.user!.id,
          },
        );
      }

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ config: result.config });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .status(400)
          .json({ error: "Invalid request data", details: error.issues });
      }
      logger.warn({ err: error }, "Configure SSO error:");
      res.status(500).json({ error: "Failed to configure SSO" });
    }
  },
);

router.post(
  "/:id/sso/enable",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await ssoService?.enableSSO((req.params.id as string), req.user!.id);

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true });
    } catch (error) {
      logger.warn({ err: error }, "Enable SSO error:");
      res.status(500).json({ error: "Failed to enable SSO" });
    }
  },
);

router.post(
  "/:id/sso/disable",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await ssoService?.disableSSO((req.params.id as string), req.user!.id);

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true });
    } catch (error) {
      logger.warn({ err: error }, "Disable SSO error:");
      res.status(500).json({ error: "Failed to disable SSO" });
    }
  },
);

router.post(
  "/:id/sso/test",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await ssoService?.testSSOConnection((req.params.id as string));

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true, message: result.message });
    } catch (error) {
      logger.warn({ err: error }, "Test SSO error:");
      res.status(500).json({ error: "Failed to test SSO connection" });
    }
  },
);

router.post(
  "/:id/scim/enable",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await ssoService?.enableSCIM((req.params.id as string), req.user!.id);

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({
        success: true,
        token: result.token,
        endpoint: result.endpoint,
      });
    } catch (error) {
      logger.warn({ err: error }, "Enable SCIM error:");
      res.status(500).json({ error: "Failed to enable SCIM" });
    }
  },
);

router.post(
  "/:id/scim/disable",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await ssoService?.disableSCIM((req.params.id as string), req.user!.id);

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true });
    } catch (error) {
      logger.warn({ err: error }, "Disable SCIM error:");
      res.status(500).json({ error: "Failed to disable SCIM" });
    }
  },
);

router.post(
  "/:id/scim/rotate-token",
  requireAuth,
  requireWorkspaceAdmin,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await ssoService?.rotateSCIMToken(
        (req.params.id as string),
        req.user!.id,
      );

      if (!result?.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ success: true, token: result.token });
    } catch (error) {
      logger.warn({ err: error }, "Rotate SCIM token error:");
      res.status(500).json({ error: "Failed to rotate SCIM token" });
    }
  },
);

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
