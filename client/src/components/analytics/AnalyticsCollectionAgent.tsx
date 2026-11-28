import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, Clock3, Database, ShieldCheck } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";

interface AgentSource {
  label: string;
  platform: string;
  status: string;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  nextCollectionAt: string | null;
  nextAllowedAt: string | null;
  lastFailureCode: string | null;
  metrics: Record<string, number>;
  audienceGrowthPercent: number | null;
  postsPerWeek: number | null;
}

interface AgentStatus {
  collectionEnabled: boolean;
  retentionDays: number;
  sources: AgentSource[];
  additionalSources: {
    rss: string;
    webMetadata: string;
  };
}

function formatMetric(value: number): string {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value);
}

function formatDate(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
}

function statusLabel(status: string): string {
  return status.replaceAll("_", " ");
}

export function AnalyticsCollectionAgent() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const statusQuery = useQuery<AgentStatus>({
    queryKey: ["/api/analytics/collection-agent"],
    staleTime: 30_000,
    refetchInterval: 60_000,
  });

  const consentMutation = useMutation({
    mutationFn: async (enabled: boolean) => {
      const response = await apiRequest(
        "POST",
        "/api/analytics/collection-agent/consent",
        { enabled },
      );
      return response.json();
    },
    onSuccess: async (result: { collectionEnabled: boolean }) => {
      await queryClient.invalidateQueries({
        queryKey: ["/api/analytics/collection-agent"],
      });
      toast({
        title: result.collectionEnabled
          ? "Collection enabled"
          : "Collection disabled",
        description: result.collectionEnabled
          ? "Only connected-account metrics will be collected."
          : "Stored collection snapshots were deleted.",
      });
    },
    onError: () =>
      toast({
        title: "Could not update collection settings",
        variant: "destructive",
      }),
  });

  const collectMutation = useMutation({
    mutationFn: async () => {
      const response = await apiRequest(
        "POST",
        "/api/analytics/collection-agent/run",
        {},
      );
      return response.json();
    },
    onSuccess: async (result: { queued: number; deferred: number }) => {
      await queryClient.invalidateQueries({
        queryKey: ["/api/analytics/collection-agent"],
      });
      toast({
        title: "Collection queued",
        description: `${result.queued} source(s) queued; ${result.deferred} deferred by policy or rate limits.`,
      });
    },
    onError: (error: Error) =>
      toast({
        title: "Collection was not queued",
        description: error.message,
        variant: "destructive",
      }),
  });

  const status = statusQuery.data;

  return (
    <Card data-testid="card-analytics-collection-agent">
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Activity className="h-5 w-5" />
              Creator Market Intelligence
            </CardTitle>
            <CardDescription className="mt-1">
              Opt-in, API-first collection of connected-account aggregate metrics.
            </CardDescription>
          </div>
          {status && (
            <Badge variant={status.collectionEnabled ? "default" : "secondary"}>
              {status.collectionEnabled ? "Opted in" : "Off"}
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        {statusQuery.isLoading ? (
          <p className="text-sm text-muted-foreground">Loading collection status…</p>
        ) : statusQuery.isError ? (
          <p className="text-sm text-destructive">
            Collection status could not be loaded.
          </p>
        ) : status ? (
          <>
            <div className="flex flex-wrap items-center gap-5">
              <div className="flex items-center gap-2">
                <Switch
                  id="analytics-agent-consent"
                  checked={status.collectionEnabled}
                  disabled={consentMutation.isPending}
                  onCheckedChange={(enabled) => consentMutation.mutate(enabled)}
                  data-testid="switch-analytics-agent-consent"
                />
                <Label htmlFor="analytics-agent-consent">
                  Allow scheduled collection
                </Label>
              </div>
              <Button
                variant="outline"
                onClick={() => collectMutation.mutate()}
                disabled={
                  !status.collectionEnabled ||
                  collectMutation.isPending ||
                  status.sources.length === 0
                }
                data-testid="button-analytics-agent-run"
              >
                Collect now
              </Button>
              <span className="flex items-center gap-1 text-xs text-muted-foreground">
                <Database className="h-3.5 w-3.5" />
                Snapshots expire after {status.retentionDays} days
              </span>
            </div>

            <div className="rounded-md border p-3 text-sm text-muted-foreground">
              <div className="flex items-center gap-2 font-medium text-foreground">
                <ShieldCheck className="h-4 w-4" />
                Data and source limits
              </div>
              <p className="mt-1">
                Collection uses connected official APIs only. It does not fetch
                private pages, post content, or hidden endpoints. RSS and web
                metadata remain disabled until a source has its own verified
                public-access, robots, and terms policy.
              </p>
              <p className="mt-1">
                Cadence is 12 hours at 1M+ followers, 24 hours at 10K–999,999,
                and 48 hours below 10K. A provider rate limit delays that
                source instead of triggering rapid retries.
              </p>
              <p className="mt-1">
                Counts and publishing cadence are collected only where the
                provider exposes them. Hashtags, comments, and best posting
                windows are not inferred when the API does not provide evidence.
              </p>
            </div>

            <div className="space-y-3">
              {status.sources.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No active connected social accounts are available for collection.
                </p>
              ) : (
                status.sources.map((source, index) => (
                  <div
                    key={`${source.platform}-${index}`}
                    className="rounded-md border p-3"
                    data-testid={`analytics-agent-source-${source.platform}-${index}`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-medium capitalize">{source.label}</div>
                      <Badge
                        variant={
                          source.status === "collected"
                            ? "default"
                            : source.status === "authorization_required" ||
                                source.status === "rate_limited"
                              ? "secondary"
                              : "outline"
                        }
                      >
                        {statusLabel(source.status)}
                      </Badge>
                    </div>
                    {Object.keys(source.metrics).length > 0 && (
                      <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2 text-sm">
                        {Object.entries(source.metrics).map(([name, value]) => (
                          <span key={name}>
                            <span className="capitalize text-muted-foreground">
                              {name.replaceAll("_", " ")}:
                            </span>{" "}
                            {formatMetric(value)}
                          </span>
                        ))}
                        {source.audienceGrowthPercent !== null && (
                          <span>
                            <span className="text-muted-foreground">
                              Audience growth:
                            </span>{" "}
                            {formatMetric(source.audienceGrowthPercent)}%
                          </span>
                        )}
                        {source.postsPerWeek !== null && (
                          <span>
                            <span className="text-muted-foreground">
                              Posts / week:
                            </span>{" "}
                            {formatMetric(source.postsPerWeek)}
                          </span>
                        )}
                      </div>
                    )}
                    <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
                      <span className="flex items-center gap-1">
                        <Clock3 className="h-3 w-3" />
                        Last attempt: {formatDate(source.lastAttemptAt)}
                      </span>
                      <span className="flex items-center gap-1">
                        <Clock3 className="h-3 w-3" />
                        Last success: {formatDate(source.lastSuccessAt)}
                      </span>
                      <span>Next due: {formatDate(source.nextCollectionAt)}</span>
                      {source.lastFailureCode && (
                        <span>Reason: {statusLabel(source.lastFailureCode)}</span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
