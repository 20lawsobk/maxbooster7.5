import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const TRIGGERS = {
  release: "Release",
  payout: "Payout",
  social_post: "Social post",
  royalty_split: "Royalty split",
  contract: "Contract",
  catalog_change: "Catalog change",
} as const;
type Trigger = keyof typeof TRIGGERS;

interface ApprovalRequest {
  id: string;
  resourceType: Trigger;
  resourceId: string;
  requesterName?: string;
  status: string;
  currentStep: number;
  totalSteps: number;
  canDecide?: boolean;
}
interface Workflow {
  id: string;
  name: string;
  trigger: Trigger;
  isActive: boolean;
  steps: Array<{ name: string }>;
}
interface Person {
  userId: string;
  name: string;
}

const selectClass =
  "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";

export function ApprovalsPanel({
  workspaceId,
  people,
  canManage,
}: {
  workspaceId: string;
  people: Person[];
  canManage: boolean;
}) {
  const base = `/api/workspace/${workspaceId}`;
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [name, setName] = useState("");
  const [trigger, setTrigger] = useState<Trigger>("release");
  const [approvers, setApprovers] = useState<string[]>([""]);

  const open = useQuery<{ approvals: ApprovalRequest[] }>({
    queryKey: [`${base}/approvals/pending`],
  });
  const workflows = useQuery<{ workflows: Workflow[] }>({
    queryKey: [`${base}/workflows`],
  });
  const fail = (title: string) => (error: Error) =>
    toast({ title, description: error.message, variant: "destructive" });
  const refresh = (path: string) =>
    queryClient.invalidateQueries({ queryKey: [`${base}/${path}`] });

  const decide = useMutation({
    mutationFn: (input: { id: string; decision: "approved" | "rejected" }) =>
      apiRequest("POST", `${base}/approvals/${input.id}/decide`, {
        decision: input.decision,
      }),
    onSuccess: () => refresh("approvals/pending"),
    onError: fail("Decision not saved"),
  });
  const create = useMutation({
    mutationFn: () =>
      apiRequest("POST", `${base}/workflows`, {
        name: name.trim(),
        trigger,
        steps: approvers.map((approver, index) => ({
          name: `Step ${index + 1}`,
          required: true,
          ...(approver
            ? { approverType: "user", approverId: approver }
            : { approverType: "any_admin" }),
        })),
      }),
    onSuccess: () => {
      setName("");
      setApprovers([""]);
      return refresh("workflows");
    },
    onError: fail("Workflow not created"),
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiRequest("DELETE", `${base}/workflows/${id}`),
    onSuccess: () => refresh("workflows"),
    onError: fail("Workflow not deleted"),
  });

  return (
    <div className="space-y-8">
      <section className="space-y-3">
        <h3 className="font-semibold">Waiting for a decision</h3>
        {open.isLoading && <p className="text-sm">Loading…</p>}
        {open.isError && (
          <p role="alert" className="text-sm text-destructive">
            Approvals could not be loaded.
          </p>
        )}
        {open.data?.approvals.length === 0 && (
          <p className="text-sm text-muted-foreground">Nothing is waiting.</p>
        )}
        <ul className="divide-y">
          {open.data?.approvals.map((request) => (
            <li
              key={request.id}
              className="flex flex-wrap items-center justify-between gap-3 py-3"
            >
              <div className="text-sm">
                <p className="font-medium">
                  {TRIGGERS[request.resourceType] ?? request.resourceType}
                  {request.requesterName && ` from ${request.requesterName}`}
                </p>
                <p className="text-muted-foreground">
                  Step {request.currentStep} of {request.totalSteps}
                  {request.status === "escalated" && ", overdue"}
                </p>
              </div>
              {request.canDecide && (
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    disabled={decide.isPending}
                    onClick={() =>
                      decide.mutate({ id: request.id, decision: "approved" })
                    }
                  >
                    Approve
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={decide.isPending}
                    onClick={() =>
                      decide.mutate({ id: request.id, decision: "rejected" })
                    }
                  >
                    Reject
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>

      <section className="space-y-3">
        <h3 className="font-semibold">Workflows</h3>
        {workflows.isError && (
          <p role="alert" className="text-sm text-destructive">
            Workflows could not be loaded.
          </p>
        )}
        {workflows.data?.workflows.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No workflows yet, so nothing needs approval.
          </p>
        )}
        <ul className="divide-y">
          {workflows.data?.workflows.map((workflow) => (
            <li
              key={workflow.id}
              className="flex items-center justify-between gap-3 py-3 text-sm"
            >
              <span>
                <span className="font-medium">{workflow.name}</span>{" "}
                <span className="text-muted-foreground">
                  {TRIGGERS[workflow.trigger] ?? workflow.trigger},{" "}
                  {workflow.steps.length} step
                  {workflow.steps.length === 1 ? "" : "s"}
                </span>
              </span>
              {canManage && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(workflow.id)}
                >
                  Delete
                </Button>
              )}
            </li>
          ))}
        </ul>

        {canManage && (
          <form
            className="max-w-md space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              create.mutate();
            }}
          >
            <div className="space-y-1">
              <Label htmlFor="workflow-name">Name</Label>
              <Input
                id="workflow-name"
                required
                maxLength={255}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="workflow-trigger">Applies to</Label>
              <select
                id="workflow-trigger"
                className={selectClass}
                value={trigger}
                onChange={(event) => setTrigger(event.target.value as Trigger)}
              >
                {Object.entries(TRIGGERS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            {approvers.map((approver, index) => (
              <div key={index} className="space-y-1">
                <Label htmlFor={`workflow-step-${index}`}>
                  Step {index + 1} approver
                </Label>
                <select
                  id={`workflow-step-${index}`}
                  className={selectClass}
                  value={approver}
                  onChange={(event) =>
                    setApprovers((current) =>
                      current.map((value, at) =>
                        at === index ? event.target.value : value,
                      ),
                    )
                  }
                >
                  <option value="">Any administrator</option>
                  {people.map((person) => (
                    <option key={person.userId} value={person.userId}>
                      {person.name}
                    </option>
                  ))}
                </select>
              </div>
            ))}
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={approvers.length >= 20}
                onClick={() => setApprovers((current) => [...current, ""])}
              >
                Add step
              </Button>
              <Button type="submit" disabled={create.isPending}>
                {create.isPending ? "Creating…" : "Create workflow"}
              </Button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
