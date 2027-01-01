import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useRequireAdmin } from "@/hooks/useRequireAuth";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Progress } from "@/components/ui/progress";
import { Textarea } from "@/components/ui/textarea";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Users, DollarSign, Music, Search, Download, UserCheck, Crown, Edit, Trash2, Eye, Ban, Shield, CreditCard, Activity, Server, Database, Cpu, HardDrive, Wifi, AlertTriangle, CheckCircle, XCircle, Power, PowerOff, Flag, Unlock, Lock, MessageSquare, AlertCircle, RefreshCw, Clock, Zap, BarChart3, Settings, Globe, LayoutDashboard, Sliders, Percent, Save, Loader2 } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useLocation } from "wouter";

interface AdminUser {
  id: string;
  username: string;
  email: string;
  role: string;
  subscriptionTier: string | null;
  subscriptionStatus: string | null;
  createdAt: string;
  isSuspended?: boolean;
}

interface Pagination {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

interface UsersResponse {
  users: AdminUser[];
  pagination: Pagination;
}

interface ModerationReport {
  id: string;
  contentType: string;
  contentId: string;
  contentTitle: string;
  reportedBy: string;
  reportedByUsername: string;
  reason: string;
  description: string;
  status: string;
  createdAt: string;
  targetUserId: string;
  targetUsername: string;
  reviewedBy?: string;
  reviewedAt?: string;
  resolution?: string;
}

interface SystemHealth {
  server: {
    uptime: number;
    uptimeFormatted: string;
    memory: {
      heapUsed: number;
      heapTotal: number;
      rss: number;
      percentUsed: number;
    };
    cpu: number | null;
    disk: number | null;
  };
  database: {
    status: string;
    latency: number | null;
    connectionPool: {
      active: number | null;
      idle: number | null;
      max: number | null;
    };
  };
  externalApis: Record<
    string,
    { status: string; latency: number | null; httpStatus: number | null }
  >;
  killSwitch: {
    globalKilled: boolean;
    systemStates: Record<string, boolean>;
    lastAction: string | null;
  };
  errorTracking: {
    scope: "current_process";
    observedSince: string;
    requests: number;
    clientErrors: number;
    serverErrors: number;
    errorResponses: number;
    errorRatePercent: number | null;
    available: boolean;
  };
}

interface AdminAnalytics {
  totalUsers: number;
  totalProjects: number;
  totalRevenue: number;
  totalStreams: number;
  recentSignups: number;
  revenueGrowth: number;
  projectsGrowth: number;
  userGrowthRate: number;
  subscriptionStats: { plan: string; count: number }[];
  featureUsage: { feature: string; usage: number; percentage: number }[];
  newUsers: number;
}

interface ModerationReportsResponse {
  reports: ModerationReport[];
  pagination: Pagination;
  stats: {
    pending: number;
    reviewed: number;
    resolved: number;
  };
}

interface PlatformSettings {
  emailNotifications?: boolean;
  maintenanceMode?: boolean;
  userRegistrationEnabled?: boolean;
  adminOnlyMode?: boolean;
  effectiveUserRegistrationEnabled?: boolean;
  apiRateLimit?: number;
  webhookEndpoint?: string | null;
}

interface RoyaltyRateRow {
  id: number;
  displayName: string;
  baseRatePerStream: number;
  premiumMultiplier: number;
  updatedAt: string;
}

interface TaxTreatyRow {
  id: number;
  countryName: string;
  countryCode: string;
  withholdingRate: number;
  treatyRate: number;
  notes: string | null;
}

interface LabelSettingRow {
  key: string;
  value: string;
  description: string | null;
}

const ADMIN_NAV_ITEMS = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "users", label: "User Management", icon: Users },
  { id: "moderation", label: "Content Moderation", icon: Flag },
  { id: "system", label: "System Health", icon: Server },
  { id: "analytics", label: "Platform Analytics", icon: BarChart3 },
  { id: "financial", label: "Financial Config", icon: Sliders },
  { id: "killswitch", label: "Kill Switch", icon: Power },
  { id: "payment-bypass", label: "Payment Bypass", icon: CreditCard },
  { id: "private-access", label: "Private Access", icon: UserCheck },
  { id: "settings", label: "Settings", icon: Settings },
];

export default function Admin() {
  const { user, isLoading: authLoading } = useRequireAdmin();
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const [activeSection, setActiveSection] = useState("overview");
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [planFilter, setPlanFilter] = useState("all");
  const [usersPage, setUsersPage] = useState(1);
  const [moderationFilter, setModerationFilter] = useState("pending");
  const [showEditUserDialog, setShowEditUserDialog] = useState(false);
  const [showDeleteUserDialog, setShowDeleteUserDialog] = useState(false);
  const [showModerationDialog, setShowModerationDialog] = useState(false);
  const [moderationRequestId, setModerationRequestId] = useState(() => crypto.randomUUID());
  const [showKillSwitchDialog, setShowKillSwitchDialog] = useState(false);
  const [selectedUser, setSelectedUser] = useState<AdminUser | null>(null);
  const [selectedReport, setSelectedReport] = useState<ModerationReport | null>(
    null,
  );
  const [editUserRole, setEditUserRole] = useState("user");
  const [editUserPlan, setEditUserPlan] = useState("free");
  const [editUserStatus, setEditUserStatus] = useState("active");
  const [moderationAction, setModerationAction] = useState("");
  const [moderationNotes, setModerationNotes] = useState("");
  const [killSwitchReason, setKillSwitchReason] = useState("");
  const [, setKillSwitchTarget] = useState<"all" | string>(
    "all",
  );
  const [bypassDuration, setBypassDuration] = useState("2");
  const localToday = () => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  };
  const [guestFirstName, setGuestFirstName] = useState("");
  const [guestDay, setGuestDay] = useState(localToday);
  const guestTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const [bypassReason, setBypassReason] = useState("");
  const [bypassExtendHours, setBypassExtendHours] = useState("1");

  const {
    data: usersData,
    isLoading: usersLoading,
  } = useQuery<UsersResponse>({
    queryKey: [
      "/api/admin/users",
      { search: searchTerm, status: statusFilter, plan: planFilter, page: usersPage },
    ],
    enabled: user?.role === "admin",
  });

  const { data: adminAnalytics, isLoading: analyticsLoading } =
    useQuery<AdminAnalytics>({
      queryKey: ["/api/admin/analytics"],
      enabled: user?.role === "admin",
    });

  const {
    data: systemHealth,
    isLoading: healthLoading,
    refetch: refetchHealth,
  } = useQuery<SystemHealth>({
    queryKey: ["/api/admin/system-health"],
    enabled: user?.role === "admin",
    refetchInterval: 30000,
  });

  const {
    data: dnsResolverStatus,
    isError: dnsResolverError,
    refetch: refetchDnsResolver,
  } = useQuery<{
    ok: boolean;
    cache?: { size: number; maxSize: number };
    version?: string;
    type?: string;
    roots?: number;
    error?: string;
  }>({
    queryKey: ["/api/dns/resolver/status"],
    enabled: user?.role === "admin",
    refetchInterval: 60000,
    retry: 1,
    queryFn: async () => {
      const res = await fetch("/api/dns/resolver/status", {
        credentials: "include",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        return { ok: false, error: body.error || "Resolver unavailable" };
      }
      return res.json();
    },
  });

  const {
    data: moderationReports,
    isLoading: moderationLoading,
    refetch: refetchModeration,
  } = useQuery<ModerationReportsResponse>({
    queryKey: ["/api/admin/moderation/reports", { status: moderationFilter }],
    enabled: user?.role === "admin",
  });

  const { data: platformSettings } = useQuery<PlatformSettings>({
    queryKey: ["/api/admin/settings"],
    enabled: user?.role === "admin",
  });

  const {
    data: bypassStatus,
    isLoading: bypassLoading,
    refetch: refetchBypass,
  } = useQuery<{
    bypassed: boolean;
    config: {
      enabled: boolean;
      activatedAt: string | null;
      expiresAt: string | null;
      activatedBy: string | null;
      reason: string | null;
    };
    timeRemaining: string | null;
    timeRemainingMs: number | null;
    accountsKeptFree?: number | null;
    pauses?: {
      startedAt: string;
      endsAt: string;
      endedAt: string | null;
      reason: string | null;
      running: boolean;
      accountsMade: number | null;
    }[];
      auditTrail?: {
        action: "activated" | "deactivated" | "extended";
        adminId: string;
        occurredAt: string;
        reason: string | null;
        expiresAt: string | null;
        durationHours?: number;
      }[];
  }>({
    queryKey: ["/api/admin/payment-bypass/status"],
    enabled: user?.role === "admin",
    refetchInterval: 30000,
  });

  const { data: privateAccess, isLoading: privateAccessLoading } = useQuery<{
    guests: {
      id: string;
      firstName: string;
      madeOn: string;
      timeZone: string;
      addedAt: string;
      signUpOpen: boolean;
      account: { id: string; username: string | null; email: string | null; createdAt: string | null } | null;
    }[];
  }>({
    queryKey: ["/api/admin/private-access"],
    enabled: user?.role === "admin",
    refetchInterval: 30000,
  });

  const addGuestMutation = useMutation({
    mutationFn: async (entry: { firstName: string; madeOn: string; timeZone: string }) => {
      const response = await apiRequest("POST", "/api/admin/private-access", entry);
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/private-access"] });
      setGuestFirstName("");
      toast({
        title: "Added to private access",
        description: "Allow up to 30 seconds before the sign-up is accepted everywhere.",
      });
    },
    onError: (error: Error) => {
      toast({ title: "Could not add", description: error.message, variant: "destructive" });
    },
  });

  const removeGuestMutation = useMutation({
    mutationFn: async (id: string) => {
      const response = await apiRequest("DELETE", `/api/admin/private-access/${encodeURIComponent(id)}`);
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/private-access"] });
      toast({ title: "Removed from private access" });
    },
    onError: (error: Error) => {
      toast({ title: "Could not remove", description: error.message, variant: "destructive" });
    },
  });

  const updateUserMutation = useMutation({
    mutationFn: async ({
      userId,
      role,
      subscriptionTier,
      subscriptionStatus,
    }: {
      userId: string;
      role?: string;
      subscriptionTier?: string;
      subscriptionStatus?: string;
    }) => {
      const response = await apiRequest("PUT", `/api/admin/users/${userId}`, {
        role,
        subscriptionTier,
        subscriptionStatus,
      });
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      setShowEditUserDialog(false);
      setSelectedUser(null);
      toast({
        title: "User Updated",
        description: "User details have been updated successfully.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Update Failed",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const suspendUserMutation = useMutation({
    mutationFn: async ({
      userId,
      reason,
    }: {
      userId: string;
      reason?: string;
    }) => {
      const response = await apiRequest(
        "POST",
        `/api/admin/users/${userId}/suspend`,
        { reason },
      );
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      toast({
        title: "User Suspended",
        description: "User has been suspended successfully.",
      });
    },
  });

  const reactivateUserMutation = useMutation({
    mutationFn: async (userId: string) => {
      const response = await apiRequest(
        "POST",
        `/api/admin/users/${userId}/reactivate`,
      );
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      toast({
        title: "User Reactivated",
        description: "User has been reactivated successfully.",
      });
    },
  });

  const deleteUserMutation = useMutation({
    mutationFn: async (userId: string) => {
      const response = await apiRequest("DELETE", `/api/admin/users/${userId}`);
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      setShowDeleteUserDialog(false);
      setSelectedUser(null);
      toast({
        title: "User Deleted",
        description: "User has been deleted from the platform.",
      });
    },
  });

  const reviewReportMutation = useMutation({
    mutationFn: async ({
      reportId,
      action,
      notes,
    }: {
      reportId: string;
      action: string;
      notes: string;
    }) => {
      const response = await apiRequest(
        "POST",
        `/api/admin/moderation/reports/${reportId}/review`,
        { action, notes, idempotencyKey: moderationRequestId },
      );
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["/api/admin/moderation/reports"],
      });
      setShowModerationDialog(false);
      setSelectedReport(null);
      setModerationAction("");
      setModerationNotes("");
      toast({
        title: "Report Reviewed",
        description: "The moderation report has been processed.",
      });
    },
  });

  const killAllMutation = useMutation({
    mutationFn: async (reason: string) => {
      const response = await apiRequest("POST", "/api/kill-switch/kill-all", {
        reason,
      });
      return response.json();
    },
    onSuccess: () => {
      refetchHealth();
      setShowKillSwitchDialog(false);
      setKillSwitchReason("");
      toast({
        title: "Emergency Stop Activated",
        description: "All autonomous systems have been stopped.",
        variant: "destructive",
      });
    },
  });

  const resumeAllMutation = useMutation({
    mutationFn: async (reason: string) => {
      const response = await apiRequest("POST", "/api/kill-switch/resume-all", {
        reason,
      });
      return response.json();
    },
    onSuccess: () => {
      refetchHealth();
      toast({
        title: "Systems Resumed",
        description: "All autonomous systems have been resumed.",
      });
    },
  });

  const activateBypassMutation = useMutation({
    mutationFn: async ({
      durationHours,
      reason,
    }: {
      durationHours: number;
      reason: string;
    }) => {
      const response = await apiRequest(
        "POST",
        "/api/admin/payment-bypass/activate",
        { durationHours, reason },
      );
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["/api/admin/payment-bypass/status"],
      });
      refetchBypass();
      setBypassReason("");
      toast({
        title: "Payment Bypass Activated",
        description: `Payment requirements bypassed for ${bypassDuration} hours.`,
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Activation Failed",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const deactivateBypassMutation = useMutation({
    mutationFn: async () => {
      const response = await apiRequest(
        "POST",
        "/api/admin/payment-bypass/deactivate",
        {},
      );
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["/api/admin/payment-bypass/status"],
      });
      refetchBypass();
      toast({
        title: "Payment Bypass Deactivated",
        description: "Payment requirements are back in effect.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Deactivation Failed",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const extendBypassMutation = useMutation({
    mutationFn: async (additionalHours: number) => {
      const response = await apiRequest(
        "POST",
        "/api/admin/payment-bypass/extend",
        { additionalHours },
      );
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["/api/admin/payment-bypass/status"],
      });
      refetchBypass();
      toast({
        title: "Bypass Extended",
        description: `Extended by ${bypassExtendHours} hour(s).`,
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Extension Failed",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const exportUsersMutation = useMutation({
    mutationFn: async () => {
      const response = await apiRequest("GET", "/api/admin/users/export");
      return response.json();
    },
    onSuccess: (data) => {
      const blob = new Blob([JSON.stringify(data, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `users-export-${new Date().toISOString()}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast({
        title: "Export Successful",
        description: "User data has been exported.",
      });
    },
  });

  const updatePlatformSettingsMutation = useMutation({
    mutationFn: async (settings: Partial<PlatformSettings>) => {
      const response = await apiRequest("PUT", "/api/admin/settings", settings);
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/settings"] });
      toast({ title: "Settings updated" });
    },
    onError: (error: Error) => {
      toast({
        title: "Settings update failed",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  if (authLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="flex flex-col items-center gap-4">
          <Loader2 className="w-8 h-8 animate-spin text-primary" />
          <p className="text-muted-foreground">Loading admin panel…</p>
        </div>
      </div>
    );
  }

  if (!user || user.role !== "admin") return null;

  const users = usersData?.users || [];
  const reports = moderationReports?.reports || [];

  const getStatusColor = (status: string) => {
    switch (status) {
      case "active":
        return "bg-green-100 text-green-800";
      case "inactive":
        return "bg-gray-100 text-gray-800";
      case "cancelled":
        return "bg-red-100 text-red-800";
      case "suspended":
      case "banned":
        return "bg-red-200 text-red-900";
      case "past_due":
        return "bg-yellow-100 text-yellow-800";
      default:
        return "bg-gray-100 text-gray-800";
    }
  };

  const getApiStatusColor = (status: string) => {
    switch (status) {
      case "unreachable":
        return "text-red-600";
      case "response_received":
        return "text-blue-600";
      default:
        return "text-gray-600";
    }
  };

  const getApiStatusIcon = (status: string) => {
    switch (status) {
      case "unreachable":
        return <XCircle className="h-4 w-4 text-red-600" />;
      case "response_received":
        return <Activity className="h-4 w-4 text-blue-600" />;
      default:
        return <AlertCircle className="h-4 w-4 text-gray-600" />;
    }
  };

  const renderSidebar = () => (
    <div className="w-64 bg-gray-900 text-white min-h-screen p-4 flex-shrink-0">
      <div className="mb-8">
        <h2 className="text-xl font-bold flex items-center gap-2">
          <Shield className="h-6 w-6 text-blue-400" />
          Admin Panel
        </h2>
        <p className="text-gray-400 text-sm mt-1">Max Booster Control Center</p>
      </div>
      <nav className="space-y-1">
        {ADMIN_NAV_ITEMS.map((item) => (
          <button
            key={item.id}
            onClick={() => setActiveSection(item.id)}
            className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg transition-colors ${
              activeSection === item.id
                ? "bg-blue-600 text-white"
                : "text-gray-300 hover:bg-gray-800 hover:text-white"
            }`}
          >
            <item.icon className="h-5 w-5" />
            <span className="text-sm font-medium">{item.label}</span>
          </button>
        ))}
      </nav>
      {systemHealth?.killSwitch?.globalKilled && (
        <div className="mt-8 p-3 bg-red-900/50 border border-red-700 rounded-lg">
          <div className="flex items-center gap-2 text-red-400">
            <PowerOff className="h-4 w-4" />
            <span className="text-sm font-medium">Kill Switch Active</span>
          </div>
          <p className="text-xs text-red-300 mt-1">All systems are paused</p>
        </div>
      )}
    </div>
  );

  const renderOverview = () => (
    <div className="space-y-6">
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <Card className="bg-gradient-to-br from-blue-500 to-blue-600 text-white">
          <CardContent className="p-6">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-blue-100 text-sm">Total Users</p>
                <p className="text-3xl font-bold">
                  {adminAnalytics?.totalUsers?.toLocaleString() || "0"}
                </p>
                <p className="text-blue-200 text-sm">
                  +{adminAnalytics?.recentSignups || 0} this month
                </p>
              </div>
              <Users className="h-12 w-12 text-blue-200" />
            </div>
          </CardContent>
        </Card>
        <Card className="bg-gradient-to-br from-green-500 to-green-600 text-white">
          <CardContent className="p-6">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-green-100 text-sm">Total Revenue</p>
                <p className="text-3xl font-bold">
                  ${adminAnalytics?.totalRevenue?.toLocaleString() || "0"}
                </p>
                <p className="text-green-200 text-sm">
                  +{adminAnalytics?.revenueGrowth || 0}% growth
                </p>
              </div>
              <DollarSign className="h-12 w-12 text-green-200" />
            </div>
          </CardContent>
        </Card>
        <Card className="bg-gradient-to-br from-purple-500 to-purple-600 text-white">
          <CardContent className="p-6">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-purple-100 text-sm">Total Projects</p>
                <p className="text-3xl font-bold">
                  {adminAnalytics?.totalProjects?.toLocaleString() || "0"}
                </p>
                <p className="text-purple-200 text-sm">
                  +{adminAnalytics?.projectsGrowth || 0}% growth
                </p>
              </div>
              <Music className="h-12 w-12 text-purple-200" />
            </div>
          </CardContent>
        </Card>
        <Card className="bg-gradient-to-br from-orange-500 to-orange-600 text-white">
          <CardContent className="p-6">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-orange-100 text-sm">System Uptime</p>
                <p className="text-3xl font-bold">
                  {systemHealth?.server?.uptimeFormatted || "N/A"}
                </p>
                <p className="text-orange-200 text-sm">
                  {systemHealth?.server?.uptime
                    ? `Since last restart`
                    : "Checking..."}
                </p>
              </div>
              <Activity className="h-12 w-12 text-orange-200" />
            </div>
          </CardContent>
        </Card>
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Server className="h-5 w-5" />
              Quick System Status
            </CardTitle>
          </CardHeader>
          <CardContent>
            {healthLoading ? (
              <Skeleton className="h-32" />
            ) : (
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <span className="text-sm">Database</span>
                  <Badge
                    variant={
                      systemHealth?.database?.status === "connected"
                        ? "default"
                        : "destructive"
                    }
                  >
                    {systemHealth?.database?.status || "Unknown"}
                  </Badge>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sm">Host CPU (sampled)</span>
                  <span className="text-sm font-medium">
                    {typeof systemHealth?.server?.cpu === "number"
                      ? `${systemHealth.server.cpu}%`
                      : "Measuring"}
                  </span>
                </div>
                {typeof systemHealth?.server?.cpu === "number" && (
                  <Progress value={systemHealth.server.cpu} className="h-2" />
                )}
                <div className="flex items-center justify-between">
                  <span className="text-sm">Node Heap Usage</span>
                  <span className="text-sm font-medium">
                    {typeof systemHealth?.server?.memory?.percentUsed ===
                    "number"
                      ? `${systemHealth.server.memory.percentUsed}%`
                      : "Unavailable"}
                  </span>
                </div>
                {typeof systemHealth?.server?.memory?.percentUsed ===
                  "number" && (
                  <Progress
                    value={systemHealth.server.memory.percentUsed}
                    className="h-2"
                  />
                )}
                <div className="flex items-center justify-between">
                  <span className="text-sm">HTTP Error Rate (process)</span>
                  <Badge variant="outline">
                    {typeof systemHealth?.errorTracking?.errorRatePercent === "number"
                      ? `${systemHealth.errorTracking.errorRatePercent.toFixed(2)}%`
                      : "Not measured"}
                  </Badge>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Flag className="h-5 w-5" />
              Moderation Queue
            </CardTitle>
          </CardHeader>
          <CardContent>
            {moderationLoading ? (
              <Skeleton className="h-32" />
            ) : (
              <div className="space-y-4">
                <div className="flex items-center justify-between p-3 bg-yellow-50 rounded-lg">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="h-5 w-5 text-yellow-600" />
                    <span className="font-medium">Pending Reports</span>
                  </div>
                  <Badge variant="outline" className="bg-yellow-100">
                    {moderationReports?.stats?.pending || 0}
                  </Badge>
                </div>
                <div className="flex items-center justify-between p-3 bg-blue-50 rounded-lg">
                  <div className="flex items-center gap-2">
                    <Eye className="h-5 w-5 text-blue-600" />
                    <span className="font-medium">Reviewed Today</span>
                  </div>
                  <Badge variant="outline" className="bg-blue-100">
                    {moderationReports?.stats?.reviewed || 0}
                  </Badge>
                </div>
                <Button
                  variant="outline"
                  className="w-full"
                  onClick={() => setActiveSection("moderation")}
                >
                  View All Reports
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );

  const renderUserManagement = () => (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h2 className="text-2xl font-bold">User Management</h2>
          <p className="text-gray-500">
            Manage platform users and subscriptions
          </p>
        </div>
        <Button
          onClick={() => exportUsersMutation.mutate()}
          disabled={exportUsersMutation.isPending}
        >
          <Download className="h-4 w-4 mr-2" />
          Export Users
        </Button>
      </div>
      <Card>
        <CardHeader>
          <div className="flex flex-col sm:flex-row gap-4">
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 h-4 w-4" />
              <Input
                placeholder="Search users..."
                value={searchTerm}
                onChange={(e) => {
                  setSearchTerm(e.target.value);
                  setUsersPage(1);
                }}
                className="pl-10"
              />
            </div>
            <Select value={statusFilter} onValueChange={(value) => {
              setStatusFilter(value);
              setUsersPage(1);
            }}>
              <SelectTrigger className="w-40">
                <SelectValue placeholder="Status" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Status</SelectItem>
                <SelectItem value="active">Active</SelectItem>
                <SelectItem value="inactive">Inactive</SelectItem>
                <SelectItem value="suspended">Suspended</SelectItem>
                <SelectItem value="banned">Banned</SelectItem>
              </SelectContent>
            </Select>
            <Select value={planFilter} onValueChange={(value) => {
              setPlanFilter(value);
              setUsersPage(1);
            }}>
              <SelectTrigger className="w-40">
                <SelectValue placeholder="Plan" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Plans</SelectItem>
                <SelectItem value="free">Free</SelectItem>
                <SelectItem value="monthly">Monthly</SelectItem>
                <SelectItem value="yearly">Yearly</SelectItem>
                <SelectItem value="lifetime">Lifetime</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
        <CardContent>
          {usersLoading ? (
            <Skeleton className="h-64" />
          ) : (
            <ScrollArea className="h-[500px]">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>User</TableHead>
                    <TableHead>Role</TableHead>
                    <TableHead>Plan</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Joined</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {users.map((u) => (
                    <TableRow key={u.id}>
                      <TableCell>
                        <div>
                          <p className="font-medium">{u.username || "N/A"}</p>
                          <p className="text-sm text-gray-500">{u.email}</p>
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={u.role === "admin" ? "default" : "secondary"}
                        >
                          {u.role === "admin" && (
                            <Crown className="h-3 w-3 mr-1" />
                          )}
                          {u.role || "user"}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline">
                          {u.subscriptionTier || "free"}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <Badge
                          className={getStatusColor(
                            u.subscriptionStatus || "inactive",
                          )}
                        >
                          {u.subscriptionStatus || "inactive"}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        {u.createdAt
                          ? new Date(u.createdAt).toLocaleDateString()
                          : "N/A"}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => {
                              setSelectedUser(u);
                              setEditUserRole(u.role || "user");
                              setEditUserPlan(u.subscriptionTier || "free");
                              setEditUserStatus(
                                u.subscriptionStatus || "active",
                              );
                              setShowEditUserDialog(true);
                            }}
                          >
                            <Edit className="h-4 w-4" />
                          </Button>
                          {u.subscriptionStatus === "suspended" ||
                          u.isSuspended ? (
                            <Button
                              variant="ghost"
                              size="icon"
                              onClick={() =>
                                reactivateUserMutation.mutate(u.id)
                              }
                            >
                              <UserCheck className="h-4 w-4 text-green-600" />
                            </Button>
                          ) : (
                            <Button
                              variant="ghost"
                              size="icon"
                              onClick={() =>
                                suspendUserMutation.mutate({ userId: u.id })
                              }
                            >
                              <Ban className="h-4 w-4 text-yellow-600" />
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => {
                              setSelectedUser(u);
                              setShowDeleteUserDialog(true);
                            }}
                          >
                            <Trash2 className="h-4 w-4 text-red-600" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </ScrollArea>
          )}
          {usersData?.pagination && (
            <div className="flex items-center justify-between mt-4">
              <p className="text-sm text-gray-500">
                Showing {users.length} of {usersData.pagination.total} users
              </p>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={usersData.pagination.page <= 1}
                  onClick={() => setUsersPage((page) => Math.max(1, page - 1))}
                >
                  Previous
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={
                    usersData.pagination.page >= usersData.pagination.totalPages
                  }
                  onClick={() =>
                    setUsersPage((page) =>
                      Math.min(usersData.pagination.totalPages, page + 1),
                    )
                  }
                >
                  Next
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );

  const renderModeration = () => (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h2 className="text-2xl font-bold">Content Moderation</h2>
          <p className="text-gray-500">Review and manage reported content</p>
        </div>
        <div className="flex gap-2">
          <Select value={moderationFilter} onValueChange={setModerationFilter}>
            <SelectTrigger className="w-40">
              <SelectValue placeholder="Filter" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Reports</SelectItem>
              <SelectItem value="pending">Pending</SelectItem>
              <SelectItem value="reviewed">Reviewed</SelectItem>
              <SelectItem value="resolved">Resolved</SelectItem>
            </SelectContent>
          </Select>
          <Button variant="outline" onClick={() => refetchModeration()}>
            <RefreshCw className="h-4 w-4 mr-2" />
            Refresh
          </Button>
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Card className="bg-yellow-50 border-yellow-200">
          <CardContent className="p-4 flex items-center justify-between">
            <div>
              <p className="text-yellow-800 font-medium">Pending</p>
              <p className="text-2xl font-bold text-yellow-900">
                {moderationReports?.stats?.pending || 0}
              </p>
            </div>
            <AlertTriangle className="h-8 w-8 text-yellow-600" />
          </CardContent>
        </Card>
        <Card className="bg-blue-50 border-blue-200">
          <CardContent className="p-4 flex items-center justify-between">
            <div>
              <p className="text-blue-800 font-medium">Reviewed</p>
              <p className="text-2xl font-bold text-blue-900">
                {moderationReports?.stats?.reviewed || 0}
              </p>
            </div>
            <Eye className="h-8 w-8 text-blue-600" />
          </CardContent>
        </Card>
        <Card className="bg-green-50 border-green-200">
          <CardContent className="p-4 flex items-center justify-between">
            <div>
              <p className="text-green-800 font-medium">Resolved</p>
              <p className="text-2xl font-bold text-green-900">
                {moderationReports?.stats?.resolved || 0}
              </p>
            </div>
            <CheckCircle className="h-8 w-8 text-green-600" />
          </CardContent>
        </Card>
      </div>
      <Card>
        <CardHeader>
          <CardTitle>Reported Content Queue</CardTitle>
        </CardHeader>
        <CardContent>
          {moderationLoading ? (
            <Skeleton className="h-64" />
          ) : reports.length > 0 ? (
            <div className="space-y-4">
              {reports.map((report: ModerationReport) => (
                <div
                  key={report.id}
                  className="p-4 border rounded-lg hover:bg-gray-50 transition-colors"
                >
                  <div className="flex items-start justify-between">
                    <div className="flex-1">
                      <div className="flex items-center gap-2 mb-2">
                        <Badge variant="outline">{report.contentType}</Badge>
                        <Badge
                          variant={
                            report.status === "pending"
                              ? "destructive"
                              : "default"
                          }
                        >
                          {report.status}
                        </Badge>
                        <Badge variant="secondary">
                          {report.reason.replace("_", " ")}
                        </Badge>
                      </div>
                      <h4 className="font-medium">{report.contentTitle}</h4>
                      <p className="text-sm text-gray-600 mt-1">
                        {report.description}
                      </p>
                      <div className="flex items-center gap-4 mt-2 text-sm text-gray-500">
                        <span>Reported by: {report.reportedByUsername}</span>
                        <span>Target: {report.targetUsername}</span>
                        <span>
                          {new Date(report.createdAt).toLocaleDateString()}
                        </span>
                      </div>
                    </div>
                    <Button
                      variant="outline"
                      onClick={() => {
                        setSelectedReport(report);
                        setShowModerationDialog(true);
                        setModerationRequestId(crypto.randomUUID());
                      }}
                    >
                      Review
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-center py-12">
              <CheckCircle className="h-12 w-12 text-green-500 mx-auto mb-4" />
              <p className="text-gray-600">No pending reports</p>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );

  const renderSystemHealth = () => (
    <div className="space-y-6">
      <div className="flex justify-between items-center">
        <div>
          <h2 className="text-2xl font-bold">System Health</h2>
          <p className="text-gray-500">
            Monitor platform infrastructure and services
          </p>
        </div>
        <Button variant="outline" onClick={() => refetchHealth()}>
          <RefreshCw className="h-4 w-4 mr-2" />
          Refresh
        </Button>
      </div>
      {healthLoading ? (
        <Skeleton className="h-96" />
      ) : (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            <Card>
              <CardContent className="p-6">
                <div className="flex items-center justify-between mb-4">
                  <Cpu className="h-8 w-8 text-blue-600" />
                  <span className="text-2xl font-bold">
                    {typeof systemHealth?.server?.cpu === "number"
                      ? `${systemHealth.server.cpu}%`
                      : "Measuring"}
                  </span>
                </div>
                <p className="text-sm text-gray-500">Host CPU (sampled)</p>
                {typeof systemHealth?.server?.cpu === "number" && (
                  <Progress value={systemHealth.server.cpu} className="mt-2" />
                )}
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-6">
                <div className="flex items-center justify-between mb-4">
                  <HardDrive className="h-8 w-8 text-green-600" />
                  <span className="text-2xl font-bold">
                    {typeof systemHealth?.server?.memory?.percentUsed ===
                    "number"
                      ? `${systemHealth.server.memory.percentUsed}%`
                      : "Unavailable"}
                  </span>
                </div>
                <p className="text-sm text-gray-500">Node Heap Usage</p>
                {typeof systemHealth?.server?.memory?.percentUsed ===
                  "number" && (
                  <Progress
                    value={systemHealth.server.memory.percentUsed}
                    className="mt-2"
                  />
                )}
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-6">
                <div className="flex items-center justify-between mb-4">
                  <Database className="h-8 w-8 text-purple-600" />
                  <span className="text-2xl font-bold">
                    {typeof systemHealth?.server?.disk === "number"
                      ? `${systemHealth.server.disk}%`
                      : "Unavailable"}
                  </span>
                </div>
                <p className="text-sm text-gray-500">Runtime filesystem</p>
                {typeof systemHealth?.server?.disk === "number" && (
                  <Progress value={systemHealth.server.disk} className="mt-2" />
                )}
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-6">
                <div className="flex items-center justify-between mb-4">
                  <Clock className="h-8 w-8 text-orange-600" />
                  <span className="text-xl font-bold">
                    {systemHealth?.server?.uptimeFormatted || "N/A"}
                  </span>
                </div>
                <p className="text-sm text-gray-500">Server Uptime</p>
              </CardContent>
            </Card>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Database className="h-5 w-5" />
                  Database Status
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="space-y-4">
                  <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
                    <span>Connection Status</span>
                    <Badge
                      variant={
                        systemHealth?.database?.status === "connected"
                          ? "default"
                          : "destructive"
                      }
                    >
                      {systemHealth?.database?.status === "connected" ? (
                        <>
                          <CheckCircle className="h-3 w-3 mr-1" /> Connected
                        </>
                      ) : (
                        <>
                          <XCircle className="h-3 w-3 mr-1" /> Disconnected
                        </>
                      )}
                    </Badge>
                  </div>
                  <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
                    <span>Query Latency</span>
                    <span className="font-medium">
                      {typeof systemHealth?.database?.latency === "number"
                        ? `${systemHealth.database.latency}ms`
                        : "Unavailable"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
                    <span>Connection Pool</span>
                    <span className="font-medium">
                      {typeof systemHealth?.database?.connectionPool?.active ===
                        "number" &&
                      typeof systemHealth?.database?.connectionPool?.max ===
                        "number"
                        ? `${systemHealth.database.connectionPool.active} / ${systemHealth.database.connectionPool.max}`
                        : "Unavailable"}
                    </span>
                  </div>
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Globe className="h-5 w-5" />
                  External API Reachability
                </CardTitle>
                <p className="text-xs text-gray-500">
                  A HEAD response only confirms network reachability. Provider
                  authentication and business operations are not verified here.
                </p>
              </CardHeader>
              <CardContent>
                <div className="space-y-3">
                  {systemHealth?.externalApis &&
                    Object.entries(systemHealth.externalApis).map(
                      ([api, data]) => (
                        <div
                          key={api}
                          className="flex items-center justify-between p-2 hover:bg-gray-50 rounded"
                        >
                          <div className="flex items-center gap-2">
                            {getApiStatusIcon(data.status)}
                            <span className="capitalize">
                              {api.replace("_", " ")}
                            </span>
                          </div>
                          <div className="flex items-center gap-2">
                            <Badge
                              variant="outline"
                              className={getApiStatusColor(data.status)}
                            >
                              {data.status.replaceAll("_", " ")}
                            </Badge>
                            <span className="text-sm text-gray-500">
                              {data.latency === null
                                ? "—"
                                : `${data.latency}ms`}
                              {data.httpStatus === null
                                ? ""
                                : ` · HTTP ${data.httpStatus}`}
                            </span>
                          </div>
                        </div>
                      ),
                    )}
                </div>
              </CardContent>
            </Card>
          </div>
          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="flex items-center gap-2">
                <Wifi className="h-5 w-5" />
                DNS Resolver Status
              </CardTitle>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => refetchDnsResolver()}
                className="h-8 px-2"
              >
                <RefreshCw className="h-3 w-3" />
              </Button>
            </CardHeader>
            <CardContent className="pt-4">
              {dnsResolverError || dnsResolverStatus?.ok === false ? (
                <div className="flex items-start gap-3 p-4 bg-red-50 border border-red-200 rounded-lg">
                  <XCircle className="h-5 w-5 text-red-600 mt-0.5 shrink-0" />
                  <div>
                    <p className="font-medium text-red-800">
                      Resolver Unavailable
                    </p>
                    <p className="text-sm text-red-600 mt-1">
                      {dnsResolverStatus?.error ||
                        "The recursive DNS resolver module failed to load. Public DNS resolution is degraded. Restart the server to reload it."}
                    </p>
                  </div>
                </div>
              ) : dnsResolverStatus?.ok ? (
                <div className="space-y-3">
                  <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
                    <span>Status</span>
                    <Badge className="bg-green-100 text-green-800 hover:bg-green-100">
                      <CheckCircle className="h-3 w-3 mr-1" /> Operational
                    </Badge>
                  </div>
                  <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
                    <span>Resolver Type</span>
                    <span className="font-medium text-sm">
                      {dnsResolverStatus.type ?? "iterative"} ·{" "}
                      {dnsResolverStatus.roots ?? 13} root servers
                    </span>
                  </div>
                  {dnsResolverStatus.cache && (
                    <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
                      <span>Cache Entries</span>
                      <span className="font-medium">
                        {dnsResolverStatus.cache.size.toLocaleString()} /{" "}
                        {dnsResolverStatus.cache.maxSize.toLocaleString()}
                      </span>
                    </div>
                  )}
                  <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
                    <span>Version</span>
                    <span className="font-medium text-sm">
                      {dnsResolverStatus.version ?? "1.0.0"}
                    </span>
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-2 p-4 text-gray-500">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span className="text-sm">Checking resolver status...</span>
                </div>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <AlertTriangle className="h-5 w-5" />
                Error Tracking
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="p-4 bg-red-50 rounded-lg">
                  <p className="text-red-800 text-sm">
                    Requests since process start
                  </p>
                  <p className="text-3xl font-bold text-red-900">
                    {systemHealth?.errorTracking?.requests ?? "Unavailable"}
                  </p>
                </div>
                <div className="p-4 bg-orange-50 rounded-lg">
                  <p className="text-orange-800 text-sm">
                    HTTP 4xx/5xx since start
                  </p>
                  <p className="text-3xl font-bold text-orange-900">
                    {systemHealth?.errorTracking?.errorResponses ??
                      "Unavailable"}
                  </p>
                </div>
                <div className="p-4 bg-gray-50 rounded-lg">
                  <p className="text-gray-800 text-sm">
                    HTTP error response rate
                  </p>
                  <p className="text-3xl font-bold text-gray-900">
                    {typeof systemHealth?.errorTracking?.errorRatePercent ===
                    "number"
                      ? `${systemHealth.errorTracking.errorRatePercent.toFixed(2)}%`
                      : "Not measured"}
                  </p>
                </div>
              </div>
              <p className="mt-3 text-xs text-gray-500">
                In-memory counters cover only this process lifetime. Historical
                24-hour and 7-day counts are not configured.
              </p>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );

  const renderAnalytics = () => (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold">Platform Analytics</h2>
        <p className="text-gray-500">
          Revenue, growth, and feature usage metrics
        </p>
      </div>
      {analyticsLoading ? (
        <Skeleton className="h-96" />
      ) : (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            <Card>
              <CardContent className="p-6">
                <p className="text-sm text-gray-500">Monthly Revenue</p>
                <p className="text-3xl font-bold">
                  ${adminAnalytics?.totalRevenue?.toLocaleString() || "0"}
                </p>
                <p className="text-sm text-green-600">
                  +{adminAnalytics?.revenueGrowth || 0}% from last month
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-6">
                <p className="text-sm text-gray-500">New Users (30d)</p>
                <p className="text-3xl font-bold">
                  {adminAnalytics?.newUsers || 0}
                </p>
                <p className="text-sm text-green-600">
                  +{adminAnalytics?.userGrowthRate?.toFixed(1) || 0}% growth
                  rate
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-6">
                <p className="text-sm text-gray-500">Total Streams</p>
                <p className="text-3xl font-bold">
                  {adminAnalytics?.totalStreams?.toLocaleString() || "0"}
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-6">
                <p className="text-sm text-gray-500">Active Projects</p>
                <p className="text-3xl font-bold">
                  {adminAnalytics?.totalProjects?.toLocaleString() || "0"}
                </p>
              </CardContent>
            </Card>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <Card>
              <CardHeader>
                <CardTitle>Subscription Distribution</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="space-y-4">
                  {adminAnalytics?.subscriptionStats?.map((stat) => (
                    <div
                      key={stat.plan}
                      className="flex items-center justify-between"
                    >
                      <div className="flex items-center gap-2">
                        <div
                          className={`w-3 h-3 rounded-full ${
                            stat.plan === "lifetime"
                              ? "bg-purple-500"
                              : stat.plan === "yearly"
                                ? "bg-blue-500"
                                : stat.plan === "monthly"
                                  ? "bg-green-500"
                                  : "bg-gray-400"
                          }`}
                        />
                        <span className="capitalize">
                          {stat.plan || "free"}
                        </span>
                      </div>
                      <span className="font-medium">{stat.count} users</span>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>Feature Usage</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="space-y-4">
                  {adminAnalytics?.featureUsage?.map((feature) => (
                    <div key={feature.feature}>
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-sm">{feature.feature}</span>
                        <span className="text-sm font-medium">
                          {feature.percentage}%
                        </span>
                      </div>
                      <Progress value={feature.percentage} className="h-2" />
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          </div>
        </>
      )}
    </div>
  );

  const renderKillSwitch = () => (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-red-600 flex items-center gap-2">
          <Power className="h-6 w-6" />
          Kill Switch Control
        </h2>
        <p className="text-gray-500">
          Emergency controls for autonomous systems
        </p>
      </div>
      <Card
        className={
          systemHealth?.killSwitch?.globalKilled
            ? "border-red-500 bg-red-50"
            : ""
        }
      >
        <CardHeader>
          <CardTitle className="flex items-center justify-between">
            <span>Global Kill Switch</span>
            <Badge
              variant={
                systemHealth?.killSwitch?.globalKilled
                  ? "destructive"
                  : "default"
              }
            >
              {systemHealth?.killSwitch?.globalKilled
                ? "ACTIVATED"
                : "INACTIVE"}
            </Badge>
          </CardTitle>
          <CardDescription>
            Emergency stop for all autonomous systems. Use with caution.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="space-y-4">
            {systemHealth?.killSwitch?.globalKilled ? (
              <div className="p-4 bg-red-100 border border-red-300 rounded-lg">
                <div className="flex items-center gap-2 text-red-800 mb-2">
                  <PowerOff className="h-5 w-5" />
                  <span className="font-medium">All Systems Stopped</span>
                </div>
                <p className="text-sm text-red-700">
                  All autonomous operations are currently paused.
                </p>
              </div>
            ) : (
              <div className="p-4 bg-green-100 border border-green-300 rounded-lg">
                <div className="flex items-center gap-2 text-green-800 mb-2">
                  <CheckCircle className="h-5 w-5" />
                  <span className="font-medium">Systems Operational</span>
                </div>
                <p className="text-sm text-green-700">
                  All autonomous systems are running normally.
                </p>
              </div>
            )}
            <div className="flex gap-4">
              {systemHealth?.killSwitch?.globalKilled ? (
                <Button
                  className="flex-1"
                  onClick={() => {
                    setKillSwitchTarget("all");
                    setShowKillSwitchDialog(true);
                  }}
                >
                  <Power className="h-4 w-4 mr-2" />
                  Resume All Systems
                </Button>
              ) : (
                <Button
                  variant="destructive"
                  className="flex-1"
                  onClick={() => {
                    setKillSwitchTarget("all");
                    setShowKillSwitchDialog(true);
                  }}
                >
                  <PowerOff className="h-4 w-4 mr-2" />
                  Emergency Stop All
                </Button>
              )}
            </div>
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Individual System Controls</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {systemHealth?.killSwitch?.systemStates &&
              Object.entries(systemHealth.killSwitch.systemStates).map(
                ([system, isKilled]) => (
                  <div
                    key={system}
                    className={`p-4 border rounded-lg ${isKilled ? "border-red-300 bg-red-50" : "border-green-300 bg-green-50"}`}
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        {isKilled ? (
                          <XCircle className="h-5 w-5 text-red-600" />
                        ) : (
                          <CheckCircle className="h-5 w-5 text-green-600" />
                        )}
                        <span className="font-medium capitalize">
                          {system.replace("_", " ")}
                        </span>
                      </div>
                      <Badge variant={isKilled ? "destructive" : "default"}>
                        {isKilled ? "Stopped" : "Running"}
                      </Badge>
                    </div>
                  </div>
                ),
              )}
          </div>
        </CardContent>
      </Card>
    </div>
  );

  const renderPrivateAccess = () => (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold flex items-center gap-2">
          <UserCheck className="h-6 w-6" />
          Private Access
        </h2>
        <p className="text-gray-500">
          Let one person sign up and come in while the app is open to
          administrators only. Requires admin + 2FA.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Add a person</CardTitle>
          <CardDescription>
            One sign-up with this first name is accepted on this day. The
            first account made that way is let in; a second one with the same
            first name is not. They sign up at /register and must type this
            first name.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="guest-first-name">First name</Label>
              <Input
                id="guest-first-name"
                value={guestFirstName}
                onChange={(e) => setGuestFirstName(e.target.value)}
                maxLength={50}
                autoComplete="off"
                className="mt-1"
                data-testid="input-guest-first-name"
              />
            </div>
            <div>
              <Label htmlFor="guest-day">Day the account is made</Label>
              <Input
                id="guest-day"
                type="date"
                value={guestDay}
                onChange={(e) => setGuestDay(e.target.value)}
                className="mt-1"
                data-testid="input-guest-day"
              />
              <p className="text-xs text-gray-400 mt-1">Time zone: {guestTimeZone}</p>
            </div>
          </div>
          <Button
            className="w-full"
            disabled={addGuestMutation.isPending || !guestFirstName.trim() || !guestDay}
            onClick={() =>
              addGuestMutation.mutate({
                firstName: guestFirstName.trim(),
                madeOn: guestDay,
                timeZone: guestTimeZone,
              })
            }
            data-testid="button-add-guest"
          >
            {addGuestMutation.isPending ? (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
            ) : (
              <UserCheck className="h-4 w-4 mr-2" />
            )}
            Add to private access
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>People on the list</CardTitle>
          <CardDescription>
            Removing an entry locks its account out again.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {privateAccessLoading ? (
            <Skeleton className="h-16 w-full" />
          ) : privateAccess?.guests?.length ? (
            <ul className="space-y-2 text-sm">
              {privateAccess.guests.map((guest) => (
                <li
                  key={guest.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded border p-3"
                >
                  <div>
                    <p className="font-medium">
                      {guest.firstName} · {guest.madeOn}
                    </p>
                    <p className="text-gray-500">
                      {guest.account
                        ? `Account made: ${guest.account.username || guest.account.email || guest.account.id}`
                        : guest.signUpOpen
                          ? "Waiting for the sign-up (open today)"
                          : "No account was made on that day"}
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={removeGuestMutation.isPending}
                    onClick={() => removeGuestMutation.mutate(guest.id)}
                  >
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-gray-500">Nobody is on the list.</p>
          )}
        </CardContent>
      </Card>
    </div>
  );

  const renderPaymentBypass = () => (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-amber-600 flex items-center gap-2">
          <CreditCard className="h-6 w-6" />
          Payment Bypass
        </h2>
        <p className="text-gray-500">
          Temporarily waive payment requirements for all users. Requires admin +
          2FA.
        </p>
      </div>

      {bypassLoading ? (
        <Card>
          <CardContent className="pt-6">
            <Skeleton className="h-24 w-full" />
          </CardContent>
        </Card>
      ) : (
        <>
          <Card
            className={
              bypassStatus?.bypassed ? "border-amber-400 bg-amber-50" : ""
            }
          >
            <CardHeader>
              <CardTitle className="flex items-center justify-between">
                <span>Bypass Status</span>
                <Badge
                  variant={bypassStatus?.bypassed ? "default" : "secondary"}
                  className={
                    bypassStatus?.bypassed ? "bg-amber-500 text-white" : ""
                  }
                >
                  {bypassStatus?.bypassed ? "ACTIVE" : "INACTIVE"}
                </Badge>
              </CardTitle>
              <CardDescription>
                When active, nobody is asked for a subscription. Accounts
                created while it is active stay free after payment is required
                again.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {bypassStatus?.bypassed ? (
                <div className="p-4 bg-amber-100 border border-amber-300 rounded-lg space-y-2">
                  <div className="flex items-center gap-2 text-amber-800 font-medium">
                    <Unlock className="h-5 w-5" />
                    Payment requirements are currently bypassed
                  </div>
                  {bypassStatus.timeRemaining && (
                    <div className="flex items-center gap-2 text-sm text-amber-700">
                      <Clock className="h-4 w-4" />
                      Expires in:{" "}
                      <span className="font-mono font-semibold">
                        {bypassStatus.timeRemaining}
                      </span>
                    </div>
                  )}
                  {bypassStatus.config?.reason && (
                    <p className="text-sm text-amber-700">
                      Reason: {bypassStatus.config.reason}
                    </p>
                  )}
                  {bypassStatus.config?.activatedBy && (
                    <p className="text-xs text-amber-600">
                      Activated by: {bypassStatus.config.activatedBy}
                    </p>
                  )}
                  {bypassStatus.config?.activatedAt && (
                    <p className="text-xs text-amber-600">
                      Activated at:{" "}
                      {new Date(
                        bypassStatus.config.activatedAt,
                      ).toLocaleString()}
                    </p>
                  )}
                </div>
              ) : (
                <div className="p-4 bg-green-50 border border-green-200 rounded-lg">
                  <div className="flex items-center gap-2 text-green-800 font-medium">
                    <Lock className="h-5 w-5" />
                    Payment requirements are enforced
                  </div>
                  <p className="text-sm text-green-700 mt-1">
                    Users must have an active subscription, trial, or be within
                    the grace period to access premium features.
                  </p>
                </div>
              )}

              {bypassStatus?.bypassed ? (
                <Button
                  variant="destructive"
                  onClick={() => deactivateBypassMutation.mutate()}
                  disabled={deactivateBypassMutation.isPending}
                  className="w-full"
                >
                  {deactivateBypassMutation.isPending ? (
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  ) : (
                    <Lock className="h-4 w-4 mr-2" />
                  )}
                  Deactivate Bypass Now
                </Button>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Users className="h-5 w-5 text-amber-600" />
                Accounts kept free
              </CardTitle>
              <CardDescription>
                An account created during a pause keeps full access without
                paying, for good. This is read from when the account was created
                and the pauses listed here.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-sm">
                Accounts kept free so far:{" "}
                <span className="font-semibold" data-testid="accounts-kept-free">
                  {bypassStatus?.accountsKeptFree ?? "—"}
                </span>
              </p>
              {bypassStatus?.pauses?.length ? (
                <ul className="space-y-2 text-sm">
                  {bypassStatus.pauses.map((pause) => (
                    <li
                      key={pause.startedAt}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border p-2"
                    >
                      <span>
                        {new Date(pause.startedAt).toLocaleString()} –{" "}
                        {pause.running
                          ? "running"
                          : new Date(pause.endedAt ?? pause.endsAt).toLocaleString()}
                      </span>
                      <span className="text-gray-500">
                        {pause.accountsMade ?? "—"} account
                        {pause.accountsMade === 1 ? "" : "s"} created
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-gray-500">No pause has been run yet.</p>
              )}
            </CardContent>
          </Card>

          {!bypassStatus?.bypassed && (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Unlock className="h-5 w-5 text-amber-600" />
                  Activate Bypass
                </CardTitle>
                <CardDescription>
                  Set a duration and optional reason. Maximum 72 hours per
                  activation.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <Label htmlFor="bypass-duration">Duration (hours)</Label>
                    <Input
                      id="bypass-duration"
                      type="number"
                      min="1"
                      max="72"
                      value={bypassDuration}
                      onChange={(e) => setBypassDuration(e.target.value)}
                      className="mt-1"
                    />
                    <p className="text-xs text-gray-400 mt-1">Max 72 hours</p>
                  </div>
                  <div className="flex items-end">
                    <div className="text-sm text-gray-500">
                      Expires:{" "}
                      <span className="font-medium">
                        {(() => {
                          const h = parseFloat(bypassDuration) || 0;
                          if (h <= 0) return "—";
                          const d = new Date(Date.now() + h * 3600000);
                          return d.toLocaleString();
                        })()}
                      </span>
                    </div>
                  </div>
                </div>
                <div>
                  <Label htmlFor="bypass-reason">Reason (optional)</Label>
                  <Input
                    id="bypass-reason"
                    value={bypassReason}
                    onChange={(e) => setBypassReason(e.target.value)}
                    placeholder="e.g. Testing new onboarding flow"
                    className="mt-1"
                  />
                </div>
                <Button
                  className="w-full bg-amber-600 hover:bg-amber-700 text-white"
                  onClick={() => {
                    const hours = Math.min(
                      72,
                      Math.max(1, parseFloat(bypassDuration) || 2),
                    );
                    activateBypassMutation.mutate({
                      durationHours: hours,
                      reason: bypassReason,
                    });
                  }}
                  disabled={activateBypassMutation.isPending}
                >
                  {activateBypassMutation.isPending ? (
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  ) : (
                    <Unlock className="h-4 w-4 mr-2" />
                  )}
                  Activate Payment Bypass
                </Button>
              </CardContent>
            </Card>
          )}

          {bypassStatus?.bypassed && (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Clock className="h-5 w-5 text-amber-600" />
                  Extend Active Bypass
                </CardTitle>
                <CardDescription>
                  Add more time to the current bypass window. Maximum 24 hours
                  per extension.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="flex gap-4 items-end">
                  <div className="flex-1">
                    <Label htmlFor="extend-hours">Additional hours</Label>
                    <Input
                      id="extend-hours"
                      type="number"
                      min="1"
                      max="24"
                      value={bypassExtendHours}
                      onChange={(e) => setBypassExtendHours(e.target.value)}
                      className="mt-1"
                    />
                  </div>
                  <Button
                    variant="outline"
                    onClick={() =>
                      extendBypassMutation.mutate(
                        Math.min(
                          24,
                          Math.max(1, parseFloat(bypassExtendHours) || 1),
                        ),
                      )
                    }
                    disabled={extendBypassMutation.isPending}
                  >
                    {extendBypassMutation.isPending ? (
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    ) : (
                      <RefreshCw className="h-4 w-4 mr-2" />
                    )}
                    Extend
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}

          {bypassStatus?.auditTrail && (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <Clock className="h-4 w-4 text-blue-500" />
                  Payment Bypass Audit Trail
                </CardTitle>
                <CardDescription>
                  Latest administrative bypass changes retained in platform settings.
                </CardDescription>
              </CardHeader>
              <CardContent>
                {bypassStatus.auditTrail.length > 0 ? (
                  <div className="space-y-2">
                    {bypassStatus.auditTrail.slice(0, 10).map((event, index) => (
                      <div
                        key={`${event.occurredAt}-${index}`}
                        className="flex flex-col gap-1 border-b pb-2 last:border-0 text-sm"
                      >
                        <span className="font-medium capitalize">
                          {event.action} by {event.adminId}
                        </span>
                        <span className="text-muted-foreground">
                          {new Date(event.occurredAt).toLocaleString()}
                          {event.durationHours
                            ? ` · ${event.durationHours} hour(s)`
                            : ""}
                          {event.expiresAt
                            ? ` · expires ${new Date(event.expiresAt).toLocaleString()}`
                            : ""}
                        </span>
                        {event.reason && (
                          <span className="text-muted-foreground">
                            Reason: {event.reason}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    No payment bypass changes have been recorded.
                  </p>
                )}
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm">
                <AlertCircle className="h-4 w-4 text-blue-500" />
                What this affects
              </CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="text-sm text-gray-600 space-y-1 list-disc list-inside">
                <li>
                  All{" "}
                  <code className="text-xs bg-gray-100 px-1 rounded">
                    requirePremium
                  </code>{" "}
                  middleware gates are bypassed instantly
                </li>
                <li>
                  Users with free, expired, or no subscription gain full access
                </li>
                <li>
                  Every protected API response includes an{" "}
                  <code className="text-xs bg-gray-100 px-1 rounded">
                    X-Payment-Bypass: active
                  </code>{" "}
                  header
                </li>
                <li>
                  State is persisted to the database — survives server restarts
                </li>
                <li>
                  Auto-expires at the set time with no manual action needed
                </li>
                <li>
                  All activate/deactivate actions are logged with admin ID and
                  reason
                </li>
              </ul>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );

  const renderSettings = () => (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold">Platform Settings</h2>
        <p className="text-gray-500">Configure global platform settings</p>
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card>
          <CardHeader>
            <CardTitle>General Settings</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
              <div>
                <p className="font-medium">Maintenance Mode</p>
                <p className="text-sm text-gray-500">
                  Disable access for non-admin users
                </p>
              </div>
              <Badge
                variant={
                  platformSettings?.maintenanceMode
                    ? "destructive"
                    : "secondary"
                }
              >
                {platformSettings?.maintenanceMode ? "Enabled" : "Disabled"}
              </Badge>
              <Button
                size="sm"
                variant="outline"
                disabled={updatePlatformSettingsMutation.isPending}
                onClick={() =>
                  updatePlatformSettingsMutation.mutate({
                    maintenanceMode: !platformSettings?.maintenanceMode,
                  })
                }
              >
                {platformSettings?.maintenanceMode ? "Disable" : "Enable"}
              </Button>
            </div>
            <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
              <div>
                <p className="font-medium">User Registration</p>
                <p className="text-sm text-gray-500">
                  Stored signup setting. Private admin mode still blocks public
                  registration.
                </p>
              </div>
              <Badge
                variant={
                  platformSettings?.effectiveUserRegistrationEnabled
                    ? "default"
                    : "secondary"
                }
              >
                {platformSettings?.adminOnlyMode
                  ? "Closed — private admin mode"
                  : platformSettings?.effectiveUserRegistrationEnabled
                    ? "Enabled"
                    : "Disabled"}
              </Badge>
              <Button
                size="sm"
                variant="outline"
                disabled={updatePlatformSettingsMutation.isPending}
                onClick={() =>
                  updatePlatformSettingsMutation.mutate({
                    userRegistrationEnabled:
                      !platformSettings?.userRegistrationEnabled,
                  })
                }
              >
                {platformSettings?.adminOnlyMode
                  ? platformSettings?.userRegistrationEnabled
                    ? "Disable for public launch"
                    : "Enable for public launch"
                  : platformSettings?.userRegistrationEnabled
                    ? "Disable"
                    : "Enable"}
              </Button>
            </div>
            <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
              <div>
                <p className="font-medium">Notification Email Alerts</p>
                <p className="text-sm text-gray-500">
                  Controls notification-service email alerts. Account-security
                  and transactional emails are not affected.
                </p>
              </div>
              <Badge
                variant={
                  platformSettings?.emailNotifications ? "default" : "secondary"
                }
              >
                {platformSettings?.emailNotifications ? "Enabled" : "Disabled"}
              </Badge>
              <Button
                size="sm"
                variant="outline"
                disabled={updatePlatformSettingsMutation.isPending}
                onClick={() =>
                  updatePlatformSettingsMutation.mutate({
                    emailNotifications: !platformSettings?.emailNotifications,
                  })
                }
              >
                {platformSettings?.emailNotifications ? "Disable" : "Enable"}
              </Button>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Quick Actions</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <Button
              variant="outline"
              className="w-full justify-start"
              onClick={() => setLocation("/admin/dashboard")}
              data-testid="link-admin-dashboard"
            >
              <LayoutDashboard className="h-4 w-4 mr-2" />
              Admin Dashboard (Beat Money Loop)
            </Button>
            <Button
              variant="outline"
              className="w-full justify-start"
              onClick={() => setLocation("/admin/kyc")}
            >
              <Shield className="h-4 w-4 mr-2" />
              KYC Verification Review
            </Button>
            <Button
              variant="outline"
              className="w-full justify-start"
              onClick={() => setLocation("/admin/security")}
            >
              <Shield className="h-4 w-4 mr-2" />
              Security Dashboard
            </Button>
            <Button
              variant="outline"
              className="w-full justify-start"
              onClick={() => setLocation("/admin/support")}
            >
              <MessageSquare className="h-4 w-4 mr-2" />
              Support Dashboard
            </Button>
            <Button
              variant="outline"
              className="w-full justify-start"
              onClick={() => setLocation("/admin/training")}
            >
              <Cpu className="h-4 w-4 mr-2" />
              Model Training
            </Button>
            <Button
              variant="outline"
              className="w-full justify-start"
              onClick={() => setLocation("/admin/autonomy")}
            >
              <Zap className="h-4 w-4 mr-2" />
              Autonomy Controls
            </Button>
          </CardContent>
        </Card>
      </div>
    </div>
  );

  const FinancialConfigPanel = () => {
    const [editingRate, setEditingRate] = useState<{
      id: number;
      field: string;
      value: string;
    } | null>(null);
    const [editingSetting, setEditingSetting] = useState<{
      key: string;
      value: string;
    } | null>(null);
    const [editingTreaty, setEditingTreaty] = useState<{
      id: number;
      field: string;
      value: string;
    } | null>(null);

    const { data: ratesData, refetch: refetchRates, isLoading: ratesLoading, isError: ratesError, error: ratesQueryError } = useQuery<{
      rates: RoyaltyRateRow[];
    }>({
      queryKey: ["/api/admin/financial-config/royalty-rates"],
    });
    const { data: treatiesData, refetch: refetchTreaties, isLoading: treatiesLoading, isError: treatiesError, error: treatiesQueryError } = useQuery<{
      treaties: TaxTreatyRow[];
    }>({
      queryKey: ["/api/admin/financial-config/tax-treaties"],
    });
    const { data: settingsData, refetch: refetchSettings, isLoading: settingsLoading, isError: settingsError, error: settingsQueryError } = useQuery<{
      settings: LabelSettingRow[];
    }>({
      queryKey: ["/api/admin/financial-config/label-settings"],
    });

    const updateRateMutation = useMutation({
      mutationFn: async ({
        id,
        field,
        value,
      }: {
        id: number;
        field: string;
        value: string;
      }) => {
        const res = await apiRequest(
          "PATCH",
          `/api/admin/financial-config/royalty-rates/${id}`,
          { [field]: parseFloat(value) },
        );
        return res.json();
      },
      onSuccess: () => {
        refetchRates();
        setEditingRate(null);
        toast({ title: "Rate updated successfully" });
      },
      onError: () => toast({ title: "Update failed", variant: "destructive" }),
    });

    const updateTreatyMutation = useMutation({
      mutationFn: async ({
        id,
        field,
        value,
      }: {
        id: number;
        field: string;
        value: string;
      }) => {
        const res = await apiRequest(
          "PATCH",
          `/api/admin/financial-config/tax-treaties/${id}`,
          { [field]: parseFloat(value) },
        );
        return res.json();
      },
      onSuccess: () => {
        refetchTreaties();
        setEditingTreaty(null);
        toast({ title: "Treaty rate updated" });
      },
      onError: () => toast({ title: "Update failed", variant: "destructive" }),
    });

    const updateSettingMutation = useMutation({
      mutationFn: async ({ key, value }: { key: string; value: string }) => {
        const res = await apiRequest(
          "PATCH",
          `/api/admin/financial-config/label-settings/${key}`,
          { value },
        );
        return res.json();
      },
      onSuccess: () => {
        refetchSettings();
        setEditingSetting(null);
        toast({ title: "Setting updated" });
      },
      onError: () => toast({ title: "Update failed", variant: "destructive" }),
    });

    if (ratesLoading || treatiesLoading || settingsLoading) {
      return <Skeleton className="h-96" />;
    }

    if (ratesError || treatiesError || settingsError) {
      const error =
        ratesQueryError || treatiesQueryError || settingsQueryError;
      return (
        <Card>
          <CardHeader>
            <CardTitle>Financial configuration unavailable</CardTitle>
            <CardDescription>
              {error instanceof Error
                ? error.message
                : "The financial configuration could not be loaded."}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button
              variant="outline"
              onClick={() => {
                refetchRates();
                refetchTreaties();
                refetchSettings();
              }}
            >
              <RefreshCw className="mr-2 h-4 w-4" />
              Retry
            </Button>
          </CardContent>
        </Card>
      );
    }

    return (
      <div className="space-y-6">
        <div>
          <h2 className="text-2xl font-bold">Financial Configuration</h2>
          <p className="text-muted-foreground text-sm">
            Manage DSP royalty rates, tax treaty rates, and label settings.
            Changes take effect within 1 hour (cache TTL).
          </p>
        </div>

        {/* Royalty Rates */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <DollarSign className="w-5 h-5" /> DSP Royalty Rates
            </CardTitle>
            <CardDescription>
              Per-stream base rates in USD. Edit inline — changes update the
              active royalty calculation engine.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Platform</TableHead>
                  <TableHead>Base Rate / Stream</TableHead>
                  <TableHead>Premium Multiplier</TableHead>
                  <TableHead>Updated</TableHead>
                  <TableHead>Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {ratesData?.rates?.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="font-medium">
                      {r.displayName}
                    </TableCell>
                    <TableCell>
                      {editingRate?.id === r.id &&
                      editingRate.field === "baseRatePerStream" ? (
                        <div className="flex items-center gap-2">
                          <Input
                            className="w-28 h-7 text-xs"
                            type="number"
                            step="0.00001"
                            value={editingRate.value}
                            onChange={(e) =>
                              setEditingRate({
                                ...editingRate,
                                value: e.target.value,
                              })
                            }
                            autoFocus
                          />
                          <Button
                            size="sm"
                            className="h-7 px-2"
                            onClick={() =>
                              updateRateMutation.mutate({
                                id: r.id,
                                field: "baseRatePerStream",
                                value: editingRate.value,
                              })
                            }
                          >
                            <Save className="w-3 h-3" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 px-2"
                            onClick={() => setEditingRate(null)}
                          >
                            ✕
                          </Button>
                        </div>
                      ) : (
                        <span className="font-mono">
                          ${r.baseRatePerStream.toFixed(5)}
                        </span>
                      )}
                    </TableCell>
                    <TableCell>
                      {editingRate?.id === r.id &&
                      editingRate.field === "premiumMultiplier" ? (
                        <div className="flex items-center gap-2">
                          <Input
                            className="w-20 h-7 text-xs"
                            type="number"
                            step="0.01"
                            value={editingRate.value}
                            onChange={(e) =>
                              setEditingRate({
                                ...editingRate,
                                value: e.target.value,
                              })
                            }
                            autoFocus
                          />
                          <Button
                            size="sm"
                            className="h-7 px-2"
                            onClick={() =>
                              updateRateMutation.mutate({
                                id: r.id,
                                field: "premiumMultiplier",
                                value: editingRate.value,
                              })
                            }
                          >
                            <Save className="w-3 h-3" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 px-2"
                            onClick={() => setEditingRate(null)}
                          >
                            ✕
                          </Button>
                        </div>
                      ) : (
                        <span className="font-mono">
                          {r.premiumMultiplier.toFixed(2)}×
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {new Date(r.updatedAt).toLocaleDateString()}
                    </TableCell>
                    <TableCell>
                      <div className="flex gap-1">
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs"
                          onClick={() =>
                            setEditingRate({
                              id: r.id,
                              field: "baseRatePerStream",
                              value: r.baseRatePerStream.toString(),
                            })
                          }
                        >
                          Rate
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs"
                          onClick={() =>
                            setEditingRate({
                              id: r.id,
                              field: "premiumMultiplier",
                              value: r.premiumMultiplier.toString(),
                            })
                          }
                        >
                          Premium
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        {/* Label Settings */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Settings className="w-5 h-5" /> Label Settings
            </CardTitle>
            <CardDescription>
              ISRC registrant code, UPC company prefix, and other label-level
              configuration.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {settingsData?.settings?.map((s) => (
              <div
                key={s.key}
                className="flex items-start justify-between gap-4 py-2 border-b last:border-0"
              >
                <div className="flex-1">
                  <p className="text-sm font-medium font-mono">{s.key}</p>
                  <p className="text-xs text-muted-foreground">
                    {s.description}
                  </p>
                </div>
                {editingSetting?.key === s.key ? (
                  <div className="flex items-center gap-2">
                    <Input
                      className="w-40 h-7 text-xs font-mono"
                      value={editingSetting.value}
                      onChange={(e) =>
                        setEditingSetting({
                          ...editingSetting,
                          value: e.target.value,
                        })
                      }
                      autoFocus
                    />
                    <Button
                      size="sm"
                      className="h-7 px-2"
                      onClick={() =>
                        updateSettingMutation.mutate({
                          key: s.key,
                          value: editingSetting.value,
                        })
                      }
                    >
                      <Save className="w-3 h-3" />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2"
                      onClick={() => setEditingSetting(null)}
                    >
                      ✕
                    </Button>
                  </div>
                ) : (
                  <div className="flex items-center gap-2">
                    <Badge variant="outline" className="font-mono">
                      {s.value}
                    </Badge>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2"
                      onClick={() =>
                        setEditingSetting({ key: s.key, value: s.value })
                      }
                    >
                      <Edit className="w-3 h-3" />
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </CardContent>
        </Card>

        {/* Tax Treaty Rates */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Percent className="w-5 h-5" /> Tax Treaty Withholding Rates
            </CardTitle>
            <CardDescription>
              US tax treaty withholding rates by country. Standard rate is 30%
              for non-treaty countries. Treaty rate = 0 means full exemption.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Country</TableHead>
                  <TableHead>Code</TableHead>
                  <TableHead>Std Rate %</TableHead>
                  <TableHead>Treaty Rate %</TableHead>
                  <TableHead>Notes</TableHead>
                  <TableHead>Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {treatiesData?.treaties?.map((t) => (
                  <TableRow key={t.id}>
                    <TableCell className="font-medium">
                      {t.countryName}
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline">{t.countryCode}</Badge>
                    </TableCell>
                    <TableCell className="font-mono">
                      {t.withholdingRate}%
                    </TableCell>
                    <TableCell>
                      {editingTreaty?.id === t.id &&
                      editingTreaty.field === "treatyRate" ? (
                        <div className="flex items-center gap-2">
                          <Input
                            className="w-16 h-7 text-xs"
                            type="number"
                            step="1"
                            min="0"
                            max="30"
                            value={editingTreaty.value}
                            onChange={(e) =>
                              setEditingTreaty({
                                ...editingTreaty,
                                value: e.target.value,
                              })
                            }
                            autoFocus
                          />
                          <Button
                            size="sm"
                            className="h-7 px-2"
                            onClick={() =>
                              updateTreatyMutation.mutate({
                                id: t.id,
                                field: "treatyRate",
                                value: editingTreaty.value,
                              })
                            }
                          >
                            <Save className="w-3 h-3" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 px-2"
                            onClick={() => setEditingTreaty(null)}
                          >
                            ✕
                          </Button>
                        </div>
                      ) : (
                        <span
                          className={`font-mono font-semibold ${t.treatyRate === 0 ? "text-green-600" : "text-amber-600"}`}
                        >
                          {t.treatyRate}%
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground max-w-48 truncate">
                      {t.notes}
                    </TableCell>
                    <TableCell>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs"
                        onClick={() =>
                          setEditingTreaty({
                            id: t.id,
                            field: "treatyRate",
                            value: t.treatyRate.toString(),
                          })
                        }
                      >
                        Edit Rate
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    );
  };

  const renderContent = () => {
    switch (activeSection) {
      case "overview":
        return renderOverview();
      case "users":
        return renderUserManagement();
      case "moderation":
        return renderModeration();
      case "system":
        return renderSystemHealth();
      case "analytics":
        return renderAnalytics();
      case "financial":
        return <FinancialConfigPanel />;
      case "killswitch":
        return renderKillSwitch();
      case "payment-bypass":
        return renderPaymentBypass();
      case "private-access":
        return renderPrivateAccess();
      case "settings":
        return renderSettings();
      default:
        return renderOverview();
    }
  };

  return (
    <div className="flex min-h-screen">
      {renderSidebar()}
      <div className="flex-1 bg-gray-50 p-6 overflow-auto">
        {renderContent()}
      </div>

      <Dialog open={showEditUserDialog} onOpenChange={setShowEditUserDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit User</DialogTitle>
            <DialogDescription>
              Update settings for{" "}
              {selectedUser?.username || selectedUser?.email}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div>
              <Label>Role</Label>
              <Select value={editUserRole} onValueChange={setEditUserRole}>
                <SelectTrigger className="mt-2">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="user">User</SelectItem>
                  <SelectItem value="admin">Admin</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label>Subscription Plan</Label>
              <Select value={editUserPlan} onValueChange={setEditUserPlan}>
                <SelectTrigger className="mt-2">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="free">Free</SelectItem>
                  <SelectItem value="monthly">Monthly</SelectItem>
                  <SelectItem value="yearly">Yearly</SelectItem>
                  <SelectItem value="lifetime">Lifetime</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label>Status</Label>
              <Select value={editUserStatus} onValueChange={setEditUserStatus}>
                <SelectTrigger className="mt-2">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="active">Active</SelectItem>
                  <SelectItem value="inactive">Inactive</SelectItem>
                  <SelectItem value="suspended">Suspended</SelectItem>
                  <SelectItem value="banned">Banned</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setShowEditUserDialog(false)}
            >
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (selectedUser) {
                  updateUserMutation.mutate({
                    userId: selectedUser.id,
                    role: editUserRole,
                    subscriptionTier: editUserPlan,
                    subscriptionStatus: editUserStatus,
                  });
                }
              }}
              disabled={updateUserMutation.isPending}
            >
              {updateUserMutation.isPending ? "Saving..." : "Save Changes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={showDeleteUserDialog}
        onOpenChange={setShowDeleteUserDialog}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete User</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete "
              {selectedUser?.username || selectedUser?.email}"? This action
              cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                selectedUser && deleteUserMutation.mutate(selectedUser.id)
              }
              className="bg-red-600 hover:bg-red-700"
            >
              Delete User
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog
        open={showModerationDialog}
        onOpenChange={setShowModerationDialog}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Review Report</DialogTitle>
            <DialogDescription>
              Take action on this moderation report
            </DialogDescription>
          </DialogHeader>
          {selectedReport && (
            <div className="space-y-4 py-4">
              <div className="p-3 bg-gray-50 rounded-lg">
                <p className="font-medium">{selectedReport.contentTitle}</p>
                <p className="text-sm text-gray-600">
                  {selectedReport.description}
                </p>
                <div className="flex gap-2 mt-2">
                  <Badge variant="outline">
                    {selectedReport.reason.replace("_", " ")}
                  </Badge>
                  <Badge variant="secondary">
                    by {selectedReport.reportedByUsername}
                  </Badge>
                </div>
              </div>
              <div>
                <Label>Action</Label>
                <Select
                  value={moderationAction}
                  onValueChange={setModerationAction}
                >
                  <SelectTrigger className="mt-2">
                    <SelectValue placeholder="Select action" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="dismiss">Dismiss Report</SelectItem>
                    <SelectItem value="warn_user">Warn User</SelectItem>
                    <SelectItem value="remove_content">
                      Remove Content
                    </SelectItem>
                    <SelectItem value="ban_user">Ban User</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label>Notes</Label>
                <Textarea
                  value={moderationNotes}
                  onChange={(e) => setModerationNotes(e.target.value)}
                  placeholder="Add notes about this decision..."
                  className="mt-2"
                />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setShowModerationDialog(false)}
            >
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (selectedReport && moderationAction) {
                  reviewReportMutation.mutate({
                    reportId: selectedReport.id,
                    action: moderationAction,
                    notes: moderationNotes,
                  });
                }
              }}
              disabled={!moderationAction || reviewReportMutation.isPending}
            >
              {reviewReportMutation.isPending
                ? "Processing..."
                : "Submit Review"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={showKillSwitchDialog}
        onOpenChange={setShowKillSwitchDialog}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {systemHealth?.killSwitch?.globalKilled
                ? "Resume Systems"
                : "Emergency Stop"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {systemHealth?.killSwitch?.globalKilled
                ? "Provide a reason to resume all autonomous systems."
                : "This will immediately stop all autonomous systems. Provide a reason for the emergency stop."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="py-4">
            <Label>Reason (required)</Label>
            <Textarea
              value={killSwitchReason}
              onChange={(e) => setKillSwitchReason(e.target.value)}
              placeholder="Enter reason for this action..."
              className="mt-2"
            />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (killSwitchReason.length >= 5) {
                  if (systemHealth?.killSwitch?.globalKilled) {
                    resumeAllMutation.mutate(killSwitchReason);
                  } else {
                    killAllMutation.mutate(killSwitchReason);
                  }
                }
              }}
              disabled={killSwitchReason.length < 5}
              className={
                systemHealth?.killSwitch?.globalKilled
                  ? ""
                  : "bg-red-600 hover:bg-red-700"
              }
            >
              {systemHealth?.killSwitch?.globalKilled
                ? "Resume Systems"
                : "Activate Kill Switch"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
