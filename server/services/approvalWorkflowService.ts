/**
 * Multi-step workspace approvals.
 *
 * Every lookup is scoped to the workspace in the URL, and only a step's named
 * approver, a holder of its role, or a workspace administrator (for "any
 * admin" steps) can decide it. A requester cannot approve their own request
 * unless they own the workspace.
 */
import { inTransaction, sqlPool, type SqlClient } from "../lib/sqlTransaction.js";
import { logger } from "../logger.js";
import { notificationService } from "./notificationService.js";

export const APPROVAL_TRIGGERS = [
  "release", "payout", "social_post", "royalty_split", "contract", "catalog_change",
] as const;
export type ApprovalTrigger = (typeof APPROVAL_TRIGGERS)[number];

export interface WorkflowStep {
  name: string;
  approverType: "user" | "role" | "any_admin";
  approverId?: string;
  approverRoleId?: string;
  required: boolean;
  timeoutHours?: number;
}
export interface EscalationPolicy {
  enabled: boolean;
  timeoutHours: number;
  escalateTo?: string | null;
}
export interface WorkflowInput {
  name: string;
  description?: string;
  trigger: ApprovalTrigger;
  steps: WorkflowStep[];
  escalationPolicy?: EscalationPolicy;
  isActive?: boolean;
}

/** A request the caller can correct; the message is safe to show. */
export class ApprovalError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

type Notify = (options: {
  userId: string; type: string; title: string; message: string; link?: string;
  metadata?: Record<string, unknown>;
}) => Promise<unknown>;
const OPEN = "('pending', 'in_progress', 'escalated')";
const DEFAULT_TIMEOUT_HOURS = 48;

const presentWorkflow = (row: any) => ({
  id: row.id, workspaceId: row.workspace_id, name: row.name, description: row.description,
  trigger: row.resource_type, steps: row.steps, escalationPolicy: row.escalation_policy,
  isActive: row.is_active, createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at,
});
const presentRequest = (row: any) => ({
  id: row.id, workspaceId: row.workspace_id, workflowId: row.workflow_id,
  requesterId: row.requester_id, requesterName: row.requester_name ?? undefined,
  resourceType: row.resource_type, resourceId: row.resource_id, status: row.status,
  currentStep: row.current_step, totalSteps: row.total_steps, notes: row.notes,
  metadata: row.metadata, dueAt: row.due_at, escalatedAt: row.escalated_at,
  completedAt: row.completed_at, createdAt: row.created_at,
  ...(row.can_decide === undefined ? {} : { canDecide: row.can_decide }),
});
const presentStep = (row: any) => ({
  id: row.id, stepNumber: row.step_order, name: row.name, approverType: row.approver_type,
  approverId: row.approver_id, approverRoleId: row.approver_role_id, required: row.required,
  status: row.status, comment: row.comment, decidedBy: row.decided_by, decidedAt: row.action_taken_at,
});

/** SQL: may member m of workspace w decide step s of request r? */
const MAY_DECIDE = `(m.status = 'active' AND (r.requester_id <> m.user_id OR w.owner_id = m.user_id) AND (
  (s.approver_type = 'user' AND s.approver_id = m.user_id)
  OR (s.approver_type = 'role' AND s.approver_role_id = m.role_id)
  OR (s.approver_type = 'any_admin' AND (m.role = 'admin' OR w.owner_id = m.user_id))
  OR (r.status = 'escalated' AND r.escalated_to = m.user_id)))`;

export class ApprovalWorkflowService {
  constructor(
    private readonly database: SqlClient = sqlPool,
    private readonly transaction: typeof inTransaction = inTransaction,
    private readonly notify: Notify = (options) => notificationService.send(options),
  ) {}

  private async checkApprovers(workspaceId: string, input: Pick<WorkflowInput, "steps" | "escalationPolicy">) {
    const people = new Set<string>(), roles = new Set<string>();
    if (!input.steps.some((step) => step.required))
      throw new ApprovalError("At least one step must be required");
    for (const step of input.steps) {
      if (step.approverType === "user") {
        if (!step.approverId) throw new ApprovalError(`Step "${step.name}" needs an approver`);
        people.add(step.approverId);
      } else if (step.approverType === "role") {
        if (!step.approverRoleId) throw new ApprovalError(`Step "${step.name}" needs a role`);
        roles.add(step.approverRoleId);
      }
    }
    if (input.escalationPolicy?.enabled) {
      if (!input.escalationPolicy.escalateTo) throw new ApprovalError("Choose who receives escalations");
      people.add(input.escalationPolicy.escalateTo);
    }
    const found = await this.database.query(
      `SELECT (SELECT count(DISTINCT user_id)::int FROM workspace_members
                WHERE workspace_id = $1 AND status = 'active' AND user_id = ANY($2::text[])) AS people,
              (SELECT count(*)::int FROM workspace_roles
                WHERE workspace_id = $1 AND id = ANY($3::text[])) AS roles`,
      [workspaceId, [...people], [...roles]]);
    if (found.rows[0].people !== people.size)
      throw new ApprovalError("Every approver must be an active member of this workspace");
    if (found.rows[0].roles !== roles.size)
      throw new ApprovalError("A step refers to a role this workspace does not have");
  }

  async listWorkflows(workspaceId: string) {
    const { rows } = await this.database.query(
      "SELECT * FROM approval_workflows WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 100", [workspaceId]);
    return rows.map(presentWorkflow);
  }

  async createWorkflow(workspaceId: string, input: WorkflowInput, actorId: string) {
    await this.checkApprovers(workspaceId, input);
    const { rows } = await this.database.query(
      `INSERT INTO approval_workflows
         (workspace_id, name, description, resource_type, steps, escalation_policy, is_active, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [workspaceId, input.name, input.description ?? null, input.trigger, JSON.stringify(input.steps),
        input.escalationPolicy ? JSON.stringify(input.escalationPolicy) : null, input.isActive ?? true, actorId]);
    await this.audit(this.database, workspaceId, actorId, "workflow.created", rows[0].id, { name: input.name });
    return presentWorkflow(rows[0]);
  }

  async updateWorkflow(workspaceId: string, workflowId: string, changes: Partial<WorkflowInput>, actorId: string) {
    const current = (await this.database.query(
      "SELECT * FROM approval_workflows WHERE workspace_id = $1 AND id = $2", [workspaceId, workflowId])).rows[0];
    if (!current) throw new ApprovalError("Workflow not found", 404);
    const next: WorkflowInput = {
      name: current.name, description: current.description ?? undefined, trigger: current.resource_type,
      steps: current.steps, escalationPolicy: current.escalation_policy ?? undefined, isActive: current.is_active,
      ...changes,
    };
    await this.checkApprovers(workspaceId, next);
    const { rows } = await this.database.query(
      `UPDATE approval_workflows SET name = $3, description = $4, resource_type = $5, steps = $6,
         escalation_policy = $7, is_active = $8, updated_at = now()
       WHERE workspace_id = $1 AND id = $2 RETURNING *`,
      [workspaceId, workflowId, next.name, next.description ?? null, next.trigger, JSON.stringify(next.steps),
        next.escalationPolicy ? JSON.stringify(next.escalationPolicy) : null, next.isActive]);
    if (!rows[0]) throw new ApprovalError("Workflow not found", 404);
    await this.audit(this.database, workspaceId, actorId, "workflow.updated", workflowId, { fields: Object.keys(changes) });
    return presentWorkflow(rows[0]);
  }

  async deleteWorkflow(workspaceId: string, workflowId: string, actorId: string): Promise<void> {
    const { rows } = await this.database.query(
      `DELETE FROM approval_workflows f WHERE workspace_id = $1 AND id = $2 AND NOT EXISTS
         (SELECT 1 FROM approval_requests r WHERE r.workflow_id = f.id AND r.status IN ${OPEN})
       RETURNING id`, [workspaceId, workflowId]);
    if (!rows[0]) {
      const exists = await this.database.query(
        "SELECT 1 FROM approval_workflows WHERE workspace_id = $1 AND id = $2", [workspaceId, workflowId]);
      if (exists.rows[0]) throw new ApprovalError("This workflow still has open requests", 409);
      throw new ApprovalError("Workflow not found", 404);
    }
    await this.audit(this.database, workspaceId, actorId, "workflow.deleted", workflowId);
  }

  /** Null when the workspace has no active workflow for this kind of item. */
  async submit(
    workspaceId: string, requesterId: string,
    item: { trigger: ApprovalTrigger; resourceId: string; notes?: string; metadata?: Record<string, unknown> },
  ) {
    const created = await this.transaction(async (client) => {
      const workflow = (await client.query(
        `SELECT * FROM approval_workflows WHERE workspace_id = $1 AND resource_type = $2 AND is_active
         ORDER BY created_at DESC LIMIT 1 FOR SHARE`, [workspaceId, item.trigger])).rows[0];
      if (!workflow) return null;
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [`approval:${workspaceId}:${item.trigger}:${item.resourceId}`]);
      const open = await client.query(
        `SELECT 1 FROM approval_requests WHERE workspace_id = $1 AND resource_type = $2
           AND resource_id = $3 AND status IN ${OPEN}`, [workspaceId, item.trigger, item.resourceId]);
      if (open.rows[0]) throw new ApprovalError("This item is already waiting for approval", 409);
      const steps: WorkflowStep[] = workflow.steps;
      const request = (await client.query(
        `INSERT INTO approval_requests (workspace_id, requester_id, resource_type, resource_id, status,
           notes, workflow_id, current_step, total_steps, metadata, due_at)
         VALUES ($1, $2, $3, $4, 'pending', $5, $6, 1, $7, $8, now() + make_interval(hours => $9)) RETURNING *`,
        [workspaceId, requesterId, item.trigger, item.resourceId, item.notes ?? null, workflow.id, steps.length,
          JSON.stringify(item.metadata ?? {}), steps[0].timeoutHours ?? DEFAULT_TIMEOUT_HOURS])).rows[0];
      for (const [index, step] of steps.entries())
        await client.query(
          `INSERT INTO approval_steps (request_id, step_order, name, approver_type, approver_id,
             approver_role_id, required, timeout_hours, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [request.id, index + 1, step.name, step.approverType,
            step.approverType === "user" ? step.approverId : null,
            step.approverType === "role" ? step.approverRoleId : null,
            step.required, step.timeoutHours ?? DEFAULT_TIMEOUT_HOURS, index === 0 ? "pending" : "waiting"]);
      await this.audit(client, workspaceId, requesterId, "approval.submitted", request.id,
        { trigger: item.trigger, resourceId: item.resourceId });
      return request;
    });
    if (!created) return null;
    await this.notifyApprovers(created);
    return presentRequest(created);
  }

  async decide(
    workspaceId: string, requestId: string, userId: string,
    decision: "approved" | "rejected", comment?: string,
  ) {
    const outcome = await this.transaction(async (client) => {
      // Locked, so two approvers cannot both act on the same step.
      const request = (await client.query(
        `SELECT * FROM approval_requests WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
        [workspaceId, requestId])).rows[0];
      if (!request) throw new ApprovalError("Approval request not found", 404);
      if (request.status === "approved" || request.status === "rejected")
        throw new ApprovalError("This request is already finished", 409);
      const step = (await client.query(
        `SELECT s.*, ${MAY_DECIDE} AS allowed FROM approval_steps s
         JOIN approval_requests r ON r.id = s.request_id JOIN workspaces w ON w.id = r.workspace_id
         JOIN workspace_members m ON m.workspace_id = r.workspace_id AND m.user_id = $2
         WHERE s.request_id = $1 AND s.step_order = r.current_step ORDER BY allowed DESC LIMIT 1`,
        [requestId, userId])).rows[0];
      if (!step?.allowed) throw new ApprovalError("You are not an approver for this step", 403);
      await client.query(
        `UPDATE approval_steps SET status = $2, comment = $3, decided_by = $4, action_taken_at = now() WHERE id = $1`,
        [step.id, decision, comment ?? null, userId]);
      const last = request.current_step >= request.total_steps;
      const status = decision === "rejected" && step.required ? "rejected" : last ? "approved" : "in_progress";
      let updated;
      if (status === "in_progress") {
        const next = (await client.query(
          "UPDATE approval_steps SET status = 'pending' WHERE request_id = $1 AND step_order = $2 RETURNING *",
          [requestId, request.current_step + 1])).rows[0];
        updated = await client.query(
          `UPDATE approval_requests SET status = 'in_progress', current_step = current_step + 1, updated_at = now(),
             escalated_at = NULL, escalated_to = NULL, due_at = now() + make_interval(hours => $2)
           WHERE id = $1 RETURNING *`, [requestId, next.timeout_hours ?? DEFAULT_TIMEOUT_HOURS]);
      } else {
        updated = await client.query(
          `UPDATE approval_requests SET status = $2, approver_id = $3, completed_at = now(), updated_at = now(),
             approved_at = CASE WHEN $2 = 'approved' THEN now() END,
             rejected_at = CASE WHEN $2 = 'rejected' THEN now() END WHERE id = $1 RETURNING *`,
          [requestId, status, userId]);
      }
      await this.audit(client, workspaceId, userId, `approval.${decision}`, requestId, { step: step.step_order, status });
      return updated.rows[0];
    });
    if (outcome.status === "in_progress") await this.notifyApprovers(outcome);
    else await this.tell([outcome.requester_id], outcome,
      outcome.status === "approved" ? "Request approved" : "Request rejected",
      `Your ${label(outcome)} request was ${outcome.status}${comment ? `: ${comment}` : "."}`);
    return presentRequest(outcome);
  }

  async listOpen(workspaceId: string, userId: string) {
    const { rows } = await this.database.query(
      `SELECT r.*, u.first_name AS requester_name, COALESCE(bool_or(${MAY_DECIDE}), false) AS can_decide
       FROM approval_requests r JOIN workspaces w ON w.id = r.workspace_id
       LEFT JOIN users u ON u.id = r.requester_id
       LEFT JOIN approval_steps s ON s.request_id = r.id AND s.step_order = r.current_step
       LEFT JOIN workspace_members m ON m.workspace_id = r.workspace_id AND m.user_id = $2
       WHERE r.workspace_id = $1 AND r.status IN ${OPEN}
       GROUP BY r.id, u.first_name ORDER BY r.created_at DESC LIMIT 100`, [workspaceId, userId]);
    return rows.map(presentRequest);
  }

  async history(workspaceId: string, limit = 50) {
    const { rows } = await this.database.query(
      `SELECT r.*, u.first_name AS requester_name FROM approval_requests r
       LEFT JOIN users u ON u.id = r.requester_id
       WHERE r.workspace_id = $1 AND r.status IN ('approved', 'rejected')
       ORDER BY r.completed_at DESC NULLS LAST LIMIT $2`, [workspaceId, limit]);
    return rows.map(presentRequest);
  }

  async getWithSteps(workspaceId: string, requestId: string) {
    const { rows } = await this.database.query(
      "SELECT * FROM approval_requests WHERE workspace_id = $1 AND id = $2", [workspaceId, requestId]);
    if (!rows[0]) throw new ApprovalError("Approval request not found", 404);
    const steps = await this.database.query(
      "SELECT * FROM approval_steps WHERE request_id = $1 ORDER BY step_order", [requestId]);
    return { request: presentRequest(rows[0]), steps: steps.rows.map(presentStep) };
  }

  /** Hourly job: sends overdue requests to the person the workflow names. */
  async escalateOverdue(): Promise<number> {
    const { rows } = await this.database.query(
      `UPDATE approval_requests r SET status = 'escalated', escalated_at = now(), updated_at = now(),
         escalated_to = f.escalation_policy->>'escalateTo'
       FROM approval_workflows f
       WHERE f.id = r.workflow_id AND r.status IN ('pending', 'in_progress') AND r.due_at <= now()
         AND (f.escalation_policy->>'enabled')::boolean
         AND EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = r.workspace_id
           AND m.status = 'active' AND m.user_id = f.escalation_policy->>'escalateTo')
       RETURNING r.*`);
    for (const row of rows)
      await this.tell([row.escalated_to], row, "Approval overdue",
        `A ${label(row)} request is past its deadline and now needs you.`);
    return rows.length;
  }

  private async notifyApprovers(request: any): Promise<void> {
    const { rows } = await this.database.query(
      `SELECT DISTINCT m.user_id FROM approval_steps s JOIN approval_requests r ON r.id = s.request_id
       JOIN workspaces w ON w.id = r.workspace_id JOIN workspace_members m ON m.workspace_id = r.workspace_id
       WHERE r.id = $1 AND s.step_order = r.current_step AND ${MAY_DECIDE} LIMIT 50`, [request.id]);
    if (!rows.length)
      logger.warn({ requestId: request.id }, "[Approvals] No one can currently decide this step");
    await this.tell(rows.map((row) => row.user_id), request, "Approval needed",
      `A ${label(request)} request is waiting for your decision.`);
  }

  /** The decision is already saved, so a failed notice is logged, not thrown. */
  private async tell(userIds: string[], request: any, title: string, message: string): Promise<void> {
    for (const userId of userIds)
      await this.notify({ userId, type: "approval", title, message, link: "/workspaces",
        metadata: { requestId: request.id, workspaceId: request.workspace_id } })
        .catch((err) => logger.error({ err, requestId: request.id }, "[Approvals] Notification failed"));
  }

  private async audit(
    client: SqlClient, workspaceId: string, userId: string, action: string, id: string, values: object = {},
  ): Promise<void> {
    await client.query(
      `INSERT INTO workspace_audit_log (workspace_id, user_id, action, resource_type, resource_id, new_values)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [workspaceId, userId, action, action.startsWith("workflow") ? "approval_workflow" : "approval_request",
        id, JSON.stringify(values)]);
  }
}

const label = (request: any) => String(request.resource_type).replace(/_/g, " ");

export const approvalWorkflowService = new ApprovalWorkflowService();
