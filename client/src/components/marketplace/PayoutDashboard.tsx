import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/useAuth";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { requestPersistedPayout, confirmNewPayout } from "@/lib/offline/payoutCommand";
import {
  getStripeConnectSetupStatus,
  requireStripeConnectAccountLinkUrl,
  requireStripeExpressDashboardUrl,
} from "@/lib/stripeConnectUrl";
import { getStripePayoutOutcome } from "@/lib/stripePayoutOutcome";
import {
  DollarSign,
  TrendingUp,
  Clock,
  CheckCircle,
  XCircle,
  AlertCircle,
  ArrowRight,
  RefreshCw,
  ExternalLink,
  Info,
} from "lucide-react";
import { formatDistanceToNow } from "date-fns";

interface PayoutBalance {
  availableBalance: number;
  recoveryDebt?: number;
  pendingBalance: number;
  totalEarnings: number;
  currency: string;
  reconciliation?: {
    status: string;
    notice: string;
    orders: unknown[];
    royalties: unknown[];
    payouts: {id:string;amount_cents:number;currency:string;status:string;created_at:string}[];
  };
}

interface Payout {
  id: string;
  userId: string;
  amount: string;
  currency: string;
  stripePayoutId: string | null;
  status: string;
  requestedAt: Date;
  completedAt: Date | null;
  failureReason: string | null;
  metadata: Record<string, unknown>;
}

interface AccountVerification {
  verified: boolean;
  accountId?: string;
  requiresOnboarding?: boolean;
  error?: string;
  missingCapabilities?: string[];
  requirementsDue?: string[];
  pendingVerification?: string[];
  disabledReason?: string | null;
}

export function MarketplacePayoutStatusBadge({ status }: { status: string }) {
  switch (status) {
    case "completed":
      return (
        <Badge className="bg-green-500">
          <CheckCircle className="w-3 h-3 mr-1" />
          Completed
        </Badge>
      );
    case "pending":
      return (
        <Badge variant="secondary">
          <Clock className="w-3 h-3 mr-1" />
          Pending
        </Badge>
      );
    case "review":
      return (
        <Badge className="border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300">
          <AlertCircle className="w-3 h-3 mr-1" />
          Review hold
        </Badge>
      );
    case "failed":
    case "cancelled":
      return (
        <Badge variant="destructive">
          <XCircle className="w-3 h-3 mr-1" />
          Failed
        </Badge>
      );
    default:
      return <Badge variant="outline">{status}</Badge>;
  }
}

export function PayoutDashboard() {
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [payoutAmount, setPayoutAmount] = useState("");

  // Fetch payout balance
  const {
    data: balance,
    isLoading: balanceLoading,
    refetch: refetchBalance,
  } = useQuery<PayoutBalance>({
    queryKey: ["/api/payouts/balance"],
    enabled: !!user,
    staleTime: 30000, // 30 seconds
  });

  // Fetch payout history
  const {
    data: payoutHistory,
    isLoading: historyLoading,
    isFetching: historyRefreshing,
    refetch: refetchPayoutHistory,
  } = useQuery<{
    payouts: Payout[];
  }>({
    queryKey: ["/api/payouts/history", { sourceKind: "marketplace" }],
    enabled: !!user,
    staleTime: 60000, // 1 minute
  });

  // Fetch account verification status
  const { data: verification } =
    useQuery<AccountVerification>({
      queryKey: ["/api/payouts/verify"],
      enabled: !!user,
      staleTime: 60000, // 1 minute
    });

  // Setup Stripe Connect mutation
  const setupStripeMutation = useMutation({
    mutationFn: async () => {
      const response = await apiRequest("POST", "/api/payouts/setup", {});
      const data = (await response.json()) as { url?: unknown } | null;
      return { url: requireStripeConnectAccountLinkUrl(data?.url) };
    },
    onSuccess: ({ url }) => {
      window.location.assign(url);
    },
    onError: (error: Error) => {
      const errorMessage =
        error instanceof Error
          ? error.message
          : "Failed to setup payout account";
      toast({
        title: "Setup Failed",
        description: errorMessage,
        variant: "destructive",
      });
    },
  });

  const stripeDashboardMutation = useMutation({
    mutationFn: async () => {
      const response = await apiRequest("GET", "/api/payouts/dashboard");
      const data = (await response.json()) as { url?: unknown } | null;
      return { url: requireStripeExpressDashboardUrl(data?.url) };
    },
    onSuccess: ({ url }) => {
      window.location.assign(url);
    },
    onError: (error: Error) => {
      toast({
        title: "Stripe dashboard unavailable",
        description: error.message || "Could not open your Stripe Express dashboard.",
        variant: "destructive",
      });
    },
  });

  useEffect(() => {
    if (!user) return;
    const setupStatus = getStripeConnectSetupStatus(window.location.search);
    if (!setupStatus) return;

    const url = new URL(window.location.href);
    url.searchParams.delete("setup");
    window.history.replaceState(
      {},
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );

    if (setupStatus === "complete") {
      toast({
        title: "Stripe onboarding returned",
        description:
          "We are checking your payout capabilities. You can resume onboarding if Stripe still needs information.",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/payouts/verify"] });
      queryClient.invalidateQueries({ queryKey: ["/api/payouts/balance"] });
      return;
    }

    toast({
      title: "Stripe onboarding link expired",
      description: "Getting a fresh secure link so you can continue onboarding.",
    });
    queryClient.invalidateQueries({ queryKey: ["/api/payouts/verify"] });
    setupStripeMutation.mutate();
  }, [queryClient, setupStripeMutation.mutate, toast, user]);

  // Request instant payout mutation
  const requestPayoutMutation = useMutation({
    mutationFn: async (amountCents: number) => {
      if(!user) throw new Error("Sign in before withdrawing");
      return requestPersistedPayout(user.id,amountCents,async(intent)=>{
      const response = await apiRequest("POST", "/api/payouts/instant", {
        amountCents: intent.amountCents,
        currency: "usd",
      }, { headers: { "Idempotency-Key": intent.key } });
      return response.json();
      });
    },
    onSuccess: (data) => {
      const responseData = data as { message?: string; state?: string; providerError?: string };
      const outcome = getStripePayoutOutcome(
        responseData.state,
        responseData.message,
        responseData.providerError,
      );
      toast({
        title: outcome.title,
        description: outcome.description,
        ...(outcome.variant ? { variant: outcome.variant } : {}),
      });
      setPayoutAmount("");
      queryClient.invalidateQueries({ queryKey: ["/api/payouts/balance"] });
      queryClient.invalidateQueries({ queryKey: ["/api/payouts/history"] });
    },
    onError: (error: Error) => {
      const errorMessage =
        error instanceof Error
          ? error.message
          : "Failed to process payout request";
      toast({
        title: "Payout Failed",
        description: errorMessage,
        variant: "destructive",
      });
    },
  });

  const handleRequestPayout = () => {
    const amount = Number(payoutAmount);
    const amountCents = Math.round(amount * 100);

    if (!/^\d+(\.\d{1,2})?$/.test(payoutAmount) || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
      toast({
        title: "Invalid Amount",
        description: "Please enter a valid payout amount",
        variant: "destructive",
      });
      return;
    }

    if (!user || requestPayoutMutation.isPending) return;
    // A replay may exceed the now-reserved balance; the server recognizes its key.
    requestPayoutMutation.mutate(amountCents);
  };

  if (!user) {
    return (
      <Card>
        <CardContent className="pt-6">
          <p className="text-center text-muted-foreground">
            Please login to view your payouts
          </p>
        </CardContent>
      </Card>
    );
  }

  // Show Stripe Connect onboarding if needed
  if (verification?.requiresOnboarding) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <DollarSign className="w-5 h-5" />
            Setup Stripe Payouts
          </CardTitle>
          <CardDescription>
            Connect your Stripe account to receive standard payouts from
            marketplace sales
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
            <div className="flex items-start gap-3">
              <Info className="w-5 h-5 text-blue-600 mt-0.5" />
              <div className="space-y-2">
                <h4 className="font-semibold text-blue-900">
                  Stripe Connect payouts
                </h4>
                <p className="text-sm text-blue-700">
                  Withdraw settled marketplace earnings by standard bank payout.
                  Arrival depends on provider processing and your bank.
                </p>
                <ul className="text-sm text-blue-700 space-y-1 list-disc list-inside">
                  <li>Withdraw your available settled earnings</li>
                  <li>Secure bank account connection via Stripe</li>
                  <li>Track all payouts in one place</li>
                  <li>Automatic balance calculations</li>
                </ul>
              </div>
            </div>
          </div>

          <Button
            onClick={() => setupStripeMutation.mutate()}
            disabled={setupStripeMutation.isPending}
            className="w-full"
            size="lg"
          >
            {setupStripeMutation.isPending ? (
              <>
                <RefreshCw className="w-4 h-4 mr-2 animate-spin" />
                Connecting...
              </>
            ) : (
              <>
                Connect Stripe Account
                <ArrowRight className="w-4 h-4 ml-2" />
              </>
            )}
          </Button>

          <p className="text-xs text-muted-foreground text-center">
            You'll be redirected to Stripe to securely finish Connect onboarding
          </p>
          {verification.error && verification.error !== "No Stripe account connected" && (
            <div className="text-sm text-muted-foreground space-y-1" role="status">
              <p>{verification.error}</p>
              {!!verification.missingCapabilities?.length && (
                <p>Missing capabilities: {verification.missingCapabilities.join(", ")}.</p>
              )}
              {!!verification.requirementsDue?.length && (
                <p>Stripe still needs: {verification.requirementsDue.join(", ")}.</p>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    );
  }

  // Show error if verification failed
  if (verification && !verification.verified && verification.error) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-destructive">
            <AlertCircle className="w-5 h-5" />
            Account Verification Required
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-muted-foreground">{verification.error}</p>
          {!!verification.missingCapabilities?.length && (
            <p className="text-sm text-muted-foreground">
              Missing Stripe capabilities: {verification.missingCapabilities.join(", ")}.
            </p>
          )}
          {!!verification.requirementsDue?.length && (
            <p className="text-sm text-muted-foreground">
              Stripe still needs: {verification.requirementsDue.join(", ")}.
            </p>
          )}
          {!!verification.pendingVerification?.length && (
            <p className="text-sm text-muted-foreground">
              Under review by Stripe: {verification.pendingVerification.join(", ")}.
            </p>
          )}
          <Button
            onClick={() => setupStripeMutation.mutate()}
            disabled={setupStripeMutation.isPending}
          >
            Complete Verification
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {!!balance?.recoveryDebt && balance.recoveryDebt > 0 && (
        <Card className="border-amber-300 bg-amber-50/60" role="status">
          <CardHeader>
            <CardTitle className="text-amber-950">
              Marketplace recovery debt
            </CardTitle>
            <CardDescription className="text-amber-900">
              A refund followed a withdrawal, leaving this amount to recover. It
              reduces your net balance; new earnings offset it, and withdrawals
              remain limited to positive net funds.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-semibold text-amber-950">
              ${balance.recoveryDebt.toFixed(2)} USD
            </p>
            <p className="mt-1 text-xs text-amber-900">
              Outstanding recovery amount
            </p>
          </CardContent>
        </Card>
      )}

      {/* Balance Overview */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Card>
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between gap-3">
              <CardTitle className="text-sm font-medium text-muted-foreground">
                Available Balance
              </CardTitle>
              {verification?.verified && (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="button-stripe-express-dashboard"
                  onClick={() => stripeDashboardMutation.mutate()}
                  disabled={stripeDashboardMutation.isPending}
                >
                  {stripeDashboardMutation.isPending
                    ? "Opening..."
                    : "Stripe dashboard"}
                  <ExternalLink className="w-3 h-3 ml-2" />
                </Button>
              )}
            </div>
          </CardHeader>
          <CardContent>
            <div className="flex items-baseline gap-2">
              <span className="text-3xl font-bold">
                $
                {balanceLoading
                  ? "..."
                  : balance?.availableBalance.toFixed(2) || "0.00"}
              </span>
              <span className="text-muted-foreground">USD</span>
            </div>
            <p className="text-xs text-muted-foreground mt-2">
              Ready to withdraw
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Pending Balance
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex items-baseline gap-2">
              <span className="text-3xl font-bold">
                $
                {balanceLoading
                  ? "..."
                  : balance?.pendingBalance.toFixed(2) || "0.00"}
              </span>
              <span className="text-muted-foreground">USD</span>
            </div>
            <p className="text-xs text-muted-foreground mt-2">
              From recent sales
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Net Earnings
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex items-baseline gap-2">
              <span className="text-3xl font-bold text-green-600">
                $
                {balanceLoading
                  ? "..."
                  : balance?.totalEarnings.toFixed(2) || "0.00"}
              </span>
              <span className="text-muted-foreground">USD</span>
            </div>
            <p className="text-xs text-muted-foreground mt-2">
              All time after refunds; withdrawals do not change earnings
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Instant Payout Request */}
      {balance?.reconciliation && (
        <Card>
          <CardHeader>
            <CardTitle>Historical balances — reconciliation required</CardTitle>
            <CardDescription>{balance.reconciliation.notice}</CardDescription>
          </CardHeader>
          <CardContent>
            {balance.reconciliation.orders.length} historical sales,{" "}
            {balance.reconciliation.royalties.length} royalty records and{" "}
            {balance.reconciliation.payouts.length} prior payouts are preserved separately.
            These records are not withdrawable credit.
            <details className="mt-3">
              <summary>Prior payout records (unreconciled)</summary>
              <ul className="mt-2 space-y-2">
                {balance.reconciliation.payouts.map((payout) => (
                  <li key={payout.id} className="text-sm">
                    {payout.id}: {payout.amount_cents} minor units {payout.currency?.toUpperCase()} —{" "}
                    stored status: {payout.status}. These historical statuses are not newly verified.
                  </li>
                ))}
              </ul>
            </details>
          </CardContent>
        </Card>
      )}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <TrendingUp className="w-5 h-5" />
            Request Bank Payout
          </CardTitle>
          <CardDescription>
            Withdraw your available balance by standard bank payout
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="payout-amount">Amount (USD)</Label>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
                  $
                </span>
                <Input
                  id="payout-amount"
                  type="number"
                  placeholder="0.00"
                  value={payoutAmount}
                  onChange={(e) => setPayoutAmount(e.target.value)}
                  className="pl-7"
                  min="0"
                  max={balance?.availableBalance || 0}
                  step="0.01"
                />
              </div>
              <Button
                onClick={handleRequestPayout}
                disabled={
                  requestPayoutMutation.isPending ||
                  !payoutAmount ||
                  parseFloat(payoutAmount) <= 0
                }
                className="whitespace-nowrap"
              >
                {requestPayoutMutation.isPending ? (
                  <>
                    <RefreshCw className="w-4 h-4 mr-2 animate-spin" />
                    Processing...
                  </>
                ) : (
                  <>
                    Request Payout
                    <ArrowRight className="w-4 h-4 ml-2" />
                  </>
                )}
              </Button>
            </div>
            <div className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">
                Available: ${balance?.availableBalance.toFixed(2) || "0.00"}
              </span>
              <Button
                variant="link"
                size="sm"
                onClick={() =>
                  setPayoutAmount(balance?.availableBalance.toString() || "0")
                }
                className="h-auto p-0"
              >
                Use max
              </Button>
            </div>
          </div>

          <div className="bg-muted/50 rounded-lg p-3 text-sm space-y-1">
            <p className="font-medium">Standard Bank Payout Details:</p>
            <ul className="text-muted-foreground space-y-0.5 ml-4 list-disc">
              <li>Arrival depends on provider processing and your bank</li>
              <li>Provider fees and account eligibility may apply</li>
              <li>Requests remain pending until the provider confirms payment</li>
              <li>Minimum: $1.00</li>
            </ul>
          </div>
          <Button variant="outline" disabled={requestPayoutMutation.isPending} onClick={async()=>{
            try {
              await confirmNewPayout(user.id);
              toast({title:"New withdrawal enabled",description:"The prior acknowledged command is closed. Enter the new withdrawal amount."});
            } catch(error) {
              toast({title:"Prior withdrawal needs review",description:error instanceof Error?error.message:String(error),variant:"destructive"});
            }
          }}>
            I reviewed payout history — start another withdrawal
          </Button>
        </CardContent>
      </Card>

      {/* Payout History */}
      <Card id="payout-history">
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle>Payout History</CardTitle>
            <CardDescription>Track all your payout requests</CardDescription>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={historyRefreshing}
            onClick={() => {
              void Promise.all([refetchPayoutHistory(), refetchBalance()]).then(
                ([historyResult]) => {
                  if (historyResult.error) {
                    toast({
                      title: "Unable to refresh payout history",
                      description: "Please try again.",
                      variant: "destructive",
                    });
                  }
                },
              );
            }}
            data-testid="button-refresh-marketplace-payout-history"
          >
            <RefreshCw
              className={`w-4 h-4 mr-2 ${historyRefreshing ? "animate-spin" : ""}`}
            />
            {historyRefreshing ? "Refreshing..." : "Refresh status"}
          </Button>
        </CardHeader>
        <CardContent>
          {historyLoading ? (
            <div className="space-y-3 py-2">
              {[1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="flex items-center justify-between p-4 border rounded-lg"
                >
                  <div className="space-y-1.5">
                    <Skeleton className="h-4 w-28" />
                    <Skeleton className="h-3 w-20" />
                  </div>
                  <div className="text-right space-y-1.5">
                    <Skeleton className="h-4 w-16 ml-auto" />
                    <Skeleton className="h-5 w-14 rounded-full ml-auto" />
                  </div>
                </div>
              ))}
            </div>
          ) : payoutHistory && payoutHistory.payouts.length > 0 ? (
            <div className="space-y-4">
              {payoutHistory.payouts.map((payout) => (
                <div
                  key={payout.id}
                  className="flex items-center justify-between p-4 border rounded-lg hover:bg-muted/50 transition-colors"
                >
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold">
                        ${parseFloat(payout.amount).toFixed(2)}{" "}
                        {payout.currency.toUpperCase()}
                      </span>
                      <MarketplacePayoutStatusBadge status={payout.status} />
                    </div>
                    <p className="text-sm text-muted-foreground">
                      Requested{" "}
                      {formatDistanceToNow(new Date(payout.requestedAt), {
                        addSuffix: true,
                      })}
                    </p>
                    {payout.completedAt && (
                      <p className="text-xs text-muted-foreground">
                        Completed{" "}
                        {formatDistanceToNow(new Date(payout.completedAt), {
                          addSuffix: true,
                        })}
                      </p>
                    )}
                    {payout.failureReason && (
                      <p className="text-xs text-destructive">
                        {payout.failureReason}
                      </p>
                    )}
                    {payout.status === "cancelled" && (
                      <p className="text-xs text-muted-foreground">
                        This withdrawal was cancelled and cannot be retried.
                      </p>
                    )}
                    {payout.status === "review" && (
                      <p className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-300">
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                          A cash reconciliation review is underway. Do not retry
                          this withdrawal; its status will update when the
                          review is resolved.
                        </span>
                      </p>
                    )}
                  </div>
                  {payout.stripePayoutId && (
                    <Button variant="ghost" size="sm" className="gap-2" asChild>
                      <a
                        href={`https://dashboard.stripe.com/payouts/${payout.stripePayoutId}`}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        View in Stripe
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    </Button>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="text-center py-12">
              <DollarSign className="w-12 h-12 mx-auto text-muted-foreground/50 mb-4" />
              <p className="text-muted-foreground">No payouts yet</p>
              <p className="text-sm text-muted-foreground mt-1">
                Request your first payout when you have available balance
              </p>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
