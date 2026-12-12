import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Activity, BarChart3, FlaskConical, MousePointerClick, Target } from "lucide-react";

interface MeasurementSummary {
  windowDays: number;
  model: string;
  source: string;
  totals: {
    impressions: number;
    clicks: number;
    conversions: number;
    revenue: number;
    visitors: number;
    clickThroughRate: number;
    conversionRate: number;
  };
  channels: Array<{
    channel: string;
    impressions: number;
    clicks: number;
    conversions: number;
    credit: number;
  }>;
}

interface ExperimentDecision {
  decision: "collecting" | "continue" | "winner" | "no_difference";
  winnerKey: string | null;
  confidence: number;
  pValue: number | null;
  lift: number | null;
  requiredSampleSize: number;
  reason: string;
}

interface Experiment {
  id: string;
  name: string;
  status: string;
  metric: string;
  winnerCreativeId: string | null;
  variants: Array<{ key: string; name: string; trials: number; successes: number }>;
  decision: ExperimentDecision | null;
}

export function FirstPartyMeasurement() {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const { data: summary, isError: summaryError } = useQuery<MeasurementSummary>({
    queryKey: ["/api/advertising/attribution/summary?window=30&model=position-based"],
  });

  const { data: experimentsData } = useQuery<{ experiments: Experiment[] }>({
    queryKey: ["/api/advertising/experiments"],
  });

  const { data: campaigns = [] } = useQuery<
    Array<{ id: string; name: string; creativeIds?: string[] | null }>
  >({
    queryKey: ["/api/advertising/campaigns"],
  });

  const createMutation = useMutation({
    mutationFn: async (campaignId: string) => {
      const response = await apiRequest("POST", "/api/advertising/experiments", {
        campaignId,
      });
      return response.json();
    },
    onSuccess: () => {
      toast({
        title: "Experiment started",
        description: "The experiment collects measured delivery until it has a winner.",
      });
      void queryClient.invalidateQueries({ queryKey: ["/api/advertising/experiments"] });
    },
    onError: (error: Error) => {
      toast({
        title: "Experiment not started",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const decideMutation = useMutation({
    mutationFn: async (experimentId: string) => {
      const response = await apiRequest(
        "POST",
        `/api/advertising/experiments/${experimentId}/decide`,
        { apply: true },
      );
      return response.json();
    },
    onSuccess: () => {
      toast({
        title: "Experiment decided",
        description: "The winning creative now goes first and losing creatives are paused.",
      });
      void queryClient.invalidateQueries({ queryKey: ["/api/advertising/experiments"] });
      void queryClient.invalidateQueries({ queryKey: ["/api/advertising/campaigns"] });
    },
    onError: (error: Error) => {
      toast({
        title: "No winner yet",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const experiments = experimentsData?.experiments ?? [];
  const totals = summary?.totals;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Activity className="w-5 h-5 text-emerald-600" />
          First-Party Measurement
        </CardTitle>
        <p className="text-sm text-muted-foreground">
          Clicks and conversions are recorded by this app with signed links.
          Numbers stay at zero until real visitors arrive.
        </p>
      </CardHeader>
      <CardContent className="space-y-5">
        {summaryError && (
          <p role="alert" className="text-sm text-destructive">
            Measurement data could not be loaded.
          </p>
        )}

        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div className="rounded-lg border p-3">
            <p className="text-xs text-muted-foreground">Measured clicks</p>
            <p className="text-2xl font-bold flex items-center gap-1">
              <MousePointerClick className="w-4 h-4 text-blue-500" />
              {(totals?.clicks ?? 0).toLocaleString()}
            </p>
          </div>
          <div className="rounded-lg border p-3">
            <p className="text-xs text-muted-foreground">Conversions</p>
            <p className="text-2xl font-bold flex items-center gap-1">
              <Target className="w-4 h-4 text-emerald-500" />
              {(totals?.conversions ?? 0).toLocaleString()}
            </p>
          </div>
          <div className="rounded-lg border p-3">
            <p className="text-xs text-muted-foreground">Click-through rate</p>
            <p className="text-2xl font-bold">{(totals?.clickThroughRate ?? 0).toFixed(2)}%</p>
          </div>
          <div className="rounded-lg border p-3">
            <p className="text-xs text-muted-foreground">Visitors</p>
            <p className="text-2xl font-bold flex items-center gap-1">
              <BarChart3 className="w-4 h-4 text-violet-500" />
              {(totals?.visitors ?? 0).toLocaleString()}
            </p>
          </div>
        </div>

        {summary && summary.channels.length > 0 && (
          <div className="space-y-2">
            <p className="text-sm font-medium">Credit by profile</p>
            {summary.channels.map((channel) => {
              const share =
                totals && totals.conversions > 0
                  ? (channel.credit / totals.conversions) * 100
                  : 0;
              return (
                <div key={channel.channel} className="space-y-1">
                  <div className="flex justify-between text-sm">
                    <span className="capitalize">{channel.channel}</span>
                    <span className="text-muted-foreground">
                      {channel.conversions} conversions · {share.toFixed(1)}% credit
                    </span>
                  </div>
                  <Progress value={Math.min(100, share)} />
                </div>
              );
            })}
          </div>
        )}

        <div className="space-y-3">
          <p className="text-sm font-medium flex items-center gap-2">
            <FlaskConical className="w-4 h-4 text-purple-500" />
            Creative experiments
          </p>
          {campaigns.filter(
            (campaign) =>
              Array.isArray(campaign.creativeIds) &&
              campaign.creativeIds.length >= 2,
          ).length > 0 && (
            <div className="flex flex-wrap gap-2">
              {campaigns
                .filter(
                  (campaign) =>
                    Array.isArray(campaign.creativeIds) &&
                    campaign.creativeIds.length >= 2,
                )
                .slice(0, 4)
                .map((campaign) => (
                  <Button
                    key={campaign.id}
                    size="sm"
                    variant="outline"
                    disabled={createMutation.isPending}
                    onClick={() => createMutation.mutate(campaign.id)}
                  >
                    Start experiment: {campaign.name}
                  </Button>
                ))}
            </div>
          )}
          {experiments.length === 0 && (
            <p className="text-sm text-muted-foreground">
              Add two or more creatives to a campaign, then start an experiment.
            </p>
          )}
          {experiments.map((experiment) => (
            <div key={experiment.id} className="rounded-lg border p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-medium">{experiment.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {experiment.metric.replace(/_/g, " ")} · {experiment.status}
                  </p>
                </div>
                <Badge variant={experiment.decision?.decision === "winner" ? "default" : "secondary"}>
                  {experiment.decision?.decision ?? "collecting"}
                </Badge>
              </div>
              <div className="space-y-1">
                {experiment.variants.map((variant) => {
                  const rate =
                    variant.trials > 0 ? (variant.successes / variant.trials) * 100 : 0;
                  return (
                    <div key={variant.key} className="flex justify-between text-xs">
                      <span className="truncate max-w-[60%]">{variant.name}</span>
                      <span className="text-muted-foreground">
                        {rate.toFixed(2)}% · {variant.trials} trials
                      </span>
                    </div>
                  );
                })}
              </div>
              {experiment.decision && (
                <p className="text-xs text-muted-foreground">
                  {experiment.decision.reason}
                  {experiment.decision.lift != null
                    ? ` · lift ${(experiment.decision.lift * 100).toFixed(1)}%`
                    : ""}
                  {experiment.decision.requiredSampleSize > 0
                    ? ` · needs ${experiment.decision.requiredSampleSize} per variant`
                    : ""}
                </p>
              )}
              {experiment.status === "running" && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={decideMutation.isPending}
                  onClick={() => decideMutation.mutate(experiment.id)}
                >
                  Apply measured winner
                </Button>
              )}
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
