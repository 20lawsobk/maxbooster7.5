// @ts-nocheck
import { useState, useEffect, useRef } from "react";
import { isDeliveredGenerationAsset } from "@/lib/generatedAssetDelivery";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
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
import { useRequireSubscription } from "@/hooks/useRequireAuth";
import { useOnboardingProgress } from "@/hooks/useOnboardingProgress";
import { useLocation } from "wouter";
import { Skeleton } from "@/components/ui/skeleton";

import { AppLayout } from "@/components/layout/AppLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { StatCard, StatCardRow } from "@/components/ui/stat-card";
import {
  ChartCard,
  SimpleAreaChart,
  PlatformBreakdown,
} from "@/components/ui/chart-card";
import { Button } from "@/components/ui/button";
import { VideoPlayer } from "@/components/ui/video-player";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useAnalyticsInvalidation } from "@/hooks/useAnalyticsInvalidation";
import { apiRequest, uploadWithProgress } from "@/lib/queryClient";
import { cn } from "@/lib/utils";
import { isOutputModality } from "@shared/types/multimodalGeneration.js";
import { Share2, Plus, Calendar, BarChart2, BarChart3, Users, Heart, MessageCircle, MessageSquare, Eye, RefreshCw, Upload, Image, Video, Link, Globe, CheckCircle, XCircle, Clock, TrendingUp, Zap, Brain, Sparkles, Wand2, Bot, Send, Edit, Trash2, Copy, Download, Star, Activity, ArrowRight, X, FileImage, Radio, Mail, Newspaper, CheckCircle2, AlertTriangle, Loader2 } from "lucide-react";
import { YouTubeIcon, TikTokIcon, LinkedInIcon, ThreadsIcon, GoogleIcon, MetaIcon, XIcon } from "@/components/ui/brand-icons";
import { ContentCalendarView } from "@/components/social/ContentCalendarView";
import {
  SchedulePostDialog,
  SchedulePostData,
} from "@/components/social/SchedulePostDialog";
import { PostTimelineView } from "@/components/social/PostTimelineView";
import {
  BatchEditPanel,
  type BatchUpdate,
} from "@/components/social/BatchEditPanel";
import { AutopilotDashboard } from "@/components/autopilot/autopilot-dashboard";
import { ContentAnalyzer } from "@/components/content/ContentAnalyzer";
import { UnifiedInbox } from "@/components/social/UnifiedInbox";
import { SocialListening } from "@/components/social/SocialListening";
import { CompetitorBenchmarking } from "@/components/social/CompetitorBenchmarking";
import { ServerVideoGenerator } from "@/components/content/ServerVideoGenerator";
import {
  AIImageGenerator,
  type ImagePlatform as AIImagePlatform,
  type ImageTone,
} from "@/components/content/AIImageGenerator";
import { SocialOutcomeHandler, useOutcomeHandler } from "@/components/social";
import {
  canonicalSocialPlatformId,
  formatSocialPlatformCallbackNames,
  normalizeSocialPlatformStatuses,
  socialPlatformConnectId,
  socialPlatformDisplayName,
} from "@/lib/socialPlatformStatus";

// Social Media Platform Interfaces
interface SocialPlatform {
  id: string;
  name: string;
  icon: React.ComponentType<React.SVGProps<SVGSVGElement>>;
  color: string;
  isConnected: boolean;
  followers: number;
  engagement: number;
  lastSync: string;
  status: "active" | "inactive" | "error" | "needs_reconnect";
  needsReconnect?: boolean;
  tokenRefreshFailedAt?: string | null;
}

interface SocialPost {
  id: string;
  content: string;
  platforms: string[];
  scheduledTime: string;
  scheduledAt?: string;
  status: "draft" | "scheduled" | "published" | "failed";
  media: {
    type: "image" | "video" | "audio";
    url: string;
    thumbnail?: string;
  }[];
  metrics: {
    likes: number;
    comments: number;
    shares: number;
    views: number;
    reach: number;
    engagement: number;
  };
  createdAt: string;
  publishedAt?: string;
}


interface GeneratedContent {
  id?: string;
  generationJobId?: string;
  generationItemId?: string;
  sourceUrl?: string;
  targetAudience?: string;
  platform: string;
  content: string;
  caption?: string;
  hashtags?: string[];
  mediaUrl?: string;
  posterUrl?: string;
  format?: string;
  hook?: string;
  body?: string;
  cta?: string;
  source?: string;
  optimalPostTime?: string;
  charCount?: number;
  charLimit?: number;
  wordCount?: number;
  emojiCount?: number;
  engagementScore?: number;
  sentimentLabel?: "positive" | "neutral" | "negative";
  suggestions?: string[];
  imagePrompt?: string;
  aspectRatio?: string;
  audioBpm?: number;
  audioKey?: string;
  audioDurationSec?: number;
  videoDurationSec?: number;
  videoResolution?: string;
  requiresHook?: boolean;
  extractedTitle?: string;
  artist_name?: string;
  video_hook?: string;
  video_body?: string;
  video_cta?: string;
  genre?: string;
  bg_color?: string;
  accent_color?: string;
}

interface ContentGenerationProgressState {
  format: string;
  steps: string[];
  currentStep: number;
  platforms: string[];
  status: "running" | "completed" | "error";
  platformProgress?: Array<{
    platform: string;
    status: "pending" | "complete" | "failed";
  }>;
  error?: string;
}

function ContentGenerationProgress({
  state,
  testId,
  showStepProgress = true,
}: {
  state: ContentGenerationProgressState | null;
  testId: string;
  showStepProgress?: boolean;
}) {
  if (!state) return null;

  const formatLabel =
    state.format === "text"
      ? "platform copy"
      : state.format === "audio"
        ? "audio"
        : state.format === "video"
          ? "video"
          : "image";
  const progress =
    (state.currentStep / (Math.max(state.steps.length, 1) || 1)) * 100;
  const isError = state.status === "error";
  const isComplete = state.status === "completed";

  return (
    <div
      className={`rounded-lg border p-3 space-y-3 ${
        isError
          ? "border-destructive/40 bg-destructive/5"
          : isComplete
            ? "border-primary/30 bg-primary/5"
          : "border-primary/20 bg-muted/30"
      }`}
      role={isError ? "alert" : "status"}
      aria-live={isError ? "assertive" : "polite"}
      data-testid={testId}
    >
      <div className="flex items-center gap-2">
        {isError ? (
          <AlertTriangle className="h-4 w-4 text-destructive shrink-0" aria-hidden="true" />
        ) : isComplete ? (
          <CheckCircle2 className="h-4 w-4 text-primary shrink-0" aria-hidden="true" />
        ) : (
          <Loader2 className="h-4 w-4 animate-spin text-primary shrink-0" aria-hidden="true" />
        )}
        <div className="min-w-0">
          <p className="text-sm font-medium">
            {isError
              ? `${formatLabel} generation needs attention`
              : isComplete
                ? `${formatLabel} render results`
                : `Creating ${formatLabel}`}
          </p>
          {state.platforms.length > 0 && !state.platformProgress?.length && (
            <p className="text-xs text-muted-foreground truncate">
              For {state.platforms.join(", ")}
            </p>
          )}
        </div>
      </div>
      {state.status === "running" && showStepProgress ? (
        <>
          <div
            role="progressbar"
            aria-valuenow={state.currentStep}
            aria-valuemin={0}
            aria-valuemax={state.steps.length}
            aria-valuetext={`${state.steps[state.currentStep]} (${state.currentStep + 1} of ${state.steps.length})`}
          >
            <Progress value={progress} className="h-1.5" />
          </div>
          <ol className="grid gap-1 sm:grid-cols-2">
            {state.steps.map((step, index) => (
              <li
                key={step}
                className={`flex items-center gap-2 text-xs ${
                  index === state.currentStep
                    ? "font-medium text-foreground"
                    : index < state.currentStep
                      ? "text-muted-foreground"
                      : "text-muted-foreground/70"
                }`}
                aria-current={index === state.currentStep ? "step" : undefined}
              >
                {index < state.currentStep ? (
                  <CheckCircle2 className="h-3.5 w-3.5 text-primary shrink-0" aria-hidden="true" />
                ) : (
                  <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full border text-[9px] shrink-0" aria-hidden="true">
                    {index + 1}
                  </span>
                )}
                <span>{step}</span>
              </li>
            ))}
          </ol>
        </>
      ) : isError ? (
        <div className="space-y-2">
          <p className="text-sm text-destructive">
            {state.error || "Generation failed. Check your request and try again."}
          </p>
          <p className="text-xs text-muted-foreground">
            Your composer is ready. Correct the request if needed, then retry generation.
          </p>
        </div>
      ) : null}
      {state.platformProgress && state.platformProgress.length > 0 && (
        <ul
          className="grid gap-2 sm:grid-cols-2"
          data-testid={`${testId}-platforms`}
          aria-label="Per-platform render status"
        >
          {state.platformProgress.map((item) => {
            const platformName = findSocialPlatform(item.platform)?.name || item.platform;
            const statusLabel =
              item.status === "complete"
                ? "Complete"
                : item.status === "failed"
                  ? "Failed"
                  : "Pending";
            return (
              <li
                key={item.platform}
                className="flex items-center justify-between gap-3 rounded-md border bg-background/70 px-3 py-2 text-xs"
                data-testid={`url-platform-status-${item.platform}`}
                data-status={item.status}
              >
                <span className="font-medium">{platformName}</span>
                <span className="flex items-center gap-1.5 text-muted-foreground">
                  {item.status === "complete" ? (
                    <CheckCircle2 className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                  ) : item.status === "failed" ? (
                    <XCircle className="h-3.5 w-3.5 text-destructive" aria-hidden="true" />
                  ) : (
                    <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {statusLabel}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

interface AssetMetadata {
  caption?: string;
  hook?: string;
  body?: string;
  cta?: string;
  hashtags?: string[];
  optimalPostTime?: string;
  charCount?: number;
  charLimit?: number;
  platformRules?: { maxCharCount?: number };
  wordCount?: number;
  emojiCount?: number;
  engagementScore?: number;
  sentimentLabel?: "positive" | "neutral" | "negative";
  suggestions?: string[];
  prompt?: string;
  imagePrompt?: string;
  aspectRatio?: string;
  bpm?: number;
  audioBpm?: number;
  key?: string;
  audioKey?: string;
  durationSec?: number;
  audioDurationSec?: number;
  maxDurationSec?: number;
  videoDurationSec?: number;
  resolution?: string;
  videoResolution?: string;
  requiresHook?: boolean;
  title?: string;
  extractedTitle?: string;
  thumbnail?: string;
  thumbnail_url?: string;
}

interface MultimodalAsset {
  modality?: string;
  metadata?: AssetMetadata;
  payload?: string;
  platform?: string;
}

interface PlatformPerformance {
  id?: string;
  name: string;
  growth: number;
  reach: string | number;
  engagement: number;
}

interface FollowersGrowth {
  thisWeek?: number;
  weeklyChange?: number;
  thisMonth?: number;
  monthlyChange?: number;
  rate?: number;
  projected?: number;
  percentChange?: number;
}

interface PlatformGrowthData {
  growth?: number;
  percentage?: number;
}

interface ContentPerformanceData {
  engagement?: number;
  reach?: string;
}

interface EngagementBreakdown {
  likes?: number;
  likesChange?: number;
  comments?: number;
  commentsChange?: number;
  shares?: number;
  sharesChange?: number;
  byPlatform?: { platform: string; rate: number }[];
}

interface TrendingTopic {
  tag: string;
  volume: number;
  relevance: number;
  platforms?: string[];
}

interface SocialMetrics {
  totalFollowers?: number;
  followerGrowth?: { percentChange?: number };
  totalEngagement?: number;
  engagementRate?: number;
  avgEngagementRate?: number;
  engagementGrowth?: { percentChange?: number };
  totalReach?: number;
  reachGrowth?: { percentChange?: number };
  platformPerformance?: PlatformPerformance[];
  followersGrowth?: FollowersGrowth;
  platformGrowth?: Record<string, PlatformGrowthData>;
  contentPerformance?: {
    images?: ContentPerformanceData;
    videos?: ContentPerformanceData;
    carousels?: ContentPerformanceData;
    text?: ContentPerformanceData;
  };
  aiRecommendation?: string;
  heatmapData?: Record<string, Record<string, number>>;
  engagementBreakdown?: EngagementBreakdown;
  trendingTopics?: TrendingTopic[];
}

interface AIInsight {
  id: string;
  title: string;
  description: string;
  impact: string;
  category: string;
  actionType?: string;
  timeframe?: string;
}

interface AIRecommendation {
  title: string;
  description: string;
  priority: "high" | "medium" | "low";
  category: string;
  action?: string;
  actionLabel?: string;
}

interface ContentIdea {
  idea: string;
  platform: string;
  score: number;
}

interface AIInsightsData {
  insights?: AIInsight[];
  recommendations?: AIRecommendation[];
  contentIdeas?: ContentIdea[];
  summary?: {
    totalInsights?: number;
    highImpact?: number;
    mediumImpact?: number;
    lowImpact?: number;
  };
}

interface ActivityItem {
  id: string;
  type: string;
  platform: string;
  user?: string;
  content: string;
  status?: string;
  createdAt?: string;
  time?: string;
  action?: string;
  engagement?: string;
}

interface WeeklyStats {
  totalReach?: number;
  engagementRate?: number;
  postsThisWeek?: number;
  dailyEngagement?: Array<{ date: string; engagement: number }>;
}

interface CalendarPost {
  id: string;
  title?: string;
  content?: string | { caption?: string; text?: string; hashtags?: string[] };
  scheduledFor?: string;
  scheduledAt?: string;
  platform?: string;
  platforms?: string[];
  postType?: string;
  contentType?: string;
  mediaUrls?: string[] | null;
  hashtags?: string[];
  tags?: string[];
  mentions?: string[];
  location?: string;
  status?: string;
  publishedAt?: string | null;
}

interface CalendarStats {
  upcomingThisWeek?: number;
  totalScheduled?: number;
  totalPublished?: number;
}

function getCalendarPostText(
  content: CalendarPost["content"],
): string {
  if (typeof content === "string") {
    try {
      const parsed: unknown = JSON.parse(content);
      if (parsed && typeof parsed === "object") {
        const record = parsed as { text?: unknown; caption?: unknown };
        if (typeof record.text === "string") return record.text;
        if (typeof record.caption === "string") return record.caption;
      }
    } catch {
      // Plain text is the normal representation; preserve it unchanged.
    }
    return content;
  }
  return content?.text ?? content?.caption ?? "";
}

function toDateTimeLocalInput(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// Social Media Platforms
const SOCIAL_PLATFORMS: SocialPlatform[] = [
  {
    id: "facebook",
    name: "Facebook",
    icon: MetaIcon,
    color: "#0081FB",
    isConnected: false,
    followers: 0,
    engagement: 0,
    lastSync: "",
    status: "inactive",
  },
  {
    id: "instagram",
    name: "Instagram",
    icon: MetaIcon,
    color: "#E1306C",
    isConnected: false,
    followers: 0,
    engagement: 0,
    lastSync: "",
    status: "inactive",
  },
  {
    id: "x",
    name: "X",
    icon: XIcon,
    color: "#000000",
    isConnected: false,
    followers: 0,
    engagement: 0,
    lastSync: "",
    status: "inactive",
  },
  {
    id: "youtube",
    name: "YouTube",
    icon: YouTubeIcon,
    color: "#FF0000",
    isConnected: false,
    followers: 0,
    engagement: 0,
    lastSync: "",
    status: "inactive",
  },
  {
    id: "tiktok",
    name: "TikTok",
    icon: TikTokIcon,
    color: "#000000",
    isConnected: false,
    followers: 0,
    engagement: 0,
    lastSync: "",
    status: "inactive",
  },
  {
    id: "linkedin",
    name: "LinkedIn",
    icon: LinkedInIcon,
    color: "#0077B5",
    isConnected: false,
    followers: 0,
    engagement: 0,
    lastSync: "",
    status: "inactive",
  },
  {
    id: "threads",
    name: "Threads",
    icon: ThreadsIcon,
    color: "#000000",
    isConnected: false,
    followers: 0,
    engagement: 0,
    lastSync: "",
    status: "inactive",
  },
  {
    id: "google_business",
    name: "Google Business",
    icon: GoogleIcon,
    color: "#4285F4",
    isConnected: false,
    followers: 0,
    engagement: 0,
    lastSync: "",
    status: "inactive",
  },
];

function findSocialPlatform(platformId: string | undefined | null): SocialPlatform | undefined {
  if (!platformId) return undefined;
  const normalized = platformId.trim().toLowerCase();
  const aliasMap: Record<string, string> = {
    googlebusiness: "google_business",
    google: "google_business",
    x: "twitter",
    meta: "facebook",
  };
  const targetId = aliasMap[normalized] ?? normalized;
  return SOCIAL_PLATFORMS.find((p) => p.id === targetId);
}

function normalizeUrlPlatformProgress(value: unknown) {
  if (!Array.isArray(value)) return [];
  const normalized = new Map<
    string,
    { platform: string; status: "pending" | "complete" | "failed" }
  >();
  for (const item of value) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.platform !== "string" ||
      !["pending", "complete", "failed"].includes(item.status)
    ) {
      continue;
    }
    const rawPlatform = item.platform.trim();
    if (!rawPlatform) continue;
    const platform = findSocialPlatform(rawPlatform)?.id ?? rawPlatform.toLowerCase();
    normalized.set(platform, { platform, status: item.status });
  }
  return [...normalized.values()];
}

function pendingUrlPlatformProgress(platforms: string[]) {
  return normalizeUrlPlatformProgress(
    platforms.map((platform) => ({ platform, status: "pending" })),
  );
}

export default function SocialMedia() {
  const { user, isLoading } = useRequireSubscription();
  const userDisplayName = (user as { displayName?: string } | null)
    ?.displayName;
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { invalidateOnSocialChange } = useAnalyticsInvalidation();
  const [location, navigate] = useLocation();
  const { trackSocialAccountConnected, trackFirstPostScheduled } =
    useOnboardingProgress();
  const {
    outcome,
    showOutcome,
    clearOutcome,
    handleOAuthSuccess,
    handleOAuthDenied,
    
    handlePlatformUnavailable,
    
    handleContentGenerated,
    handleContentGenerationFailed,
  } = useOutcomeHandler();
  const [activeTab, setActiveTab] = useState("overview");
  const [selectedPlatforms, setSelectedPlatforms] = useState<string[]>([]);
  const [postContent, setPostContent] = useState("");
  const [scheduledTime, setScheduledTime] = useState("");
  const [isGeneratingContent, setIsGeneratingContent] = useState(false);
  const [manualGenerationProgress, setManualGenerationProgress] =
    useState<ContentGenerationProgressState | null>(null);
  const [urlGenerationProgress, setUrlGenerationProgress] =
    useState<ContentGenerationProgressState | null>(null);
  const [pendingDeleteCalendarPostId, setPendingDeleteCalendarPostId] =
    useState<string | null>(null);
  const [pendingDeleteGeneratedItem, setPendingDeleteGeneratedItem] =
    useState<GeneratedContent | null>(null);
  const [regeneratingGeneratedItemId, setRegeneratingGeneratedItemId] =
    useState<string | null>(null);
  const [selectedTone, setSelectedTone] = useState("professional");
  const [contentUrl, setContentUrl] = useState("");
  const [targetAudience, setTargetAudience] = useState("");
  const [urlGeneratedContent, setUrlGeneratedContent] = useState<
    GeneratedContent[]
  >([]);
  const [isGeneratingFromUrl, setIsGeneratingFromUrl] = useState(false);
  const [activeUrlJobId, setActiveUrlJobId] = useState<string | null>(null);
  const [isRestoringUrlJob, setIsRestoringUrlJob] = useState(
    Boolean(user?.id),
  );
  const [urlGenerationError, setUrlGenerationError] = useState<string | null>(
    null,
  );
  const urlGenInFlightRef = useRef(false);
  const lastFailedUrlRequestRef = useRef<{
    url: string;
    platforms: string[];
    targetAudience: string;
    format: string;
    tone: string;
    requestId: string;
  } | null>(null);
  const [contentFormat, setContentFormat] = useState("text");

  const deleteGeneratedContentMutation = useMutation({
    mutationFn: async (item: GeneratedContent) => {
      if (!item.generationJobId || !item.generationItemId) {
        throw new Error("This generated result is not saved and cannot be deleted.");
      }
      await apiRequest(
        "DELETE",
        `/api/social/url-content-jobs/${encodeURIComponent(item.generationJobId)}/items/${encodeURIComponent(item.generationItemId)}`,
      );
      return item;
    },
    onSuccess: (item) => {
      setUrlGeneratedContent((previous) =>
        previous.filter(
          (candidate) =>
            candidate.generationJobId !== item.generationJobId ||
            candidate.generationItemId !== item.generationItemId,
        ),
      );
      setPendingDeleteGeneratedItem(null);
      toast({
        title: "Generated result deleted",
        description: "The saved result was removed.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Could not delete generated result",
        description: error.message || "Please try again. The result is still saved.",
        variant: "destructive",
      });
    },
  });

  const regenerateGeneratedContentMutation = useMutation({
    mutationFn: async (item: GeneratedContent) => {
      if (!item.generationJobId || !item.generationItemId) {
        throw new Error("This generated result is not saved and cannot be regenerated.");
      }
      const sourceUrl = item.sourceUrl || contentUrl;
      if (!sourceUrl) {
        throw new Error("The original source URL is unavailable for this result.");
      }
      setRegeneratingGeneratedItemId(item.generationItemId);
      try {
        const platforms = [...new Set([item.platform].flatMap(expandPlatform))]
          .map((platform) =>
            platform === "google_business" ? "googlebusiness" : platform,
          );
        const generationResponse = await apiRequest(
          "POST",
          "/api/social/generate-from-url",
          {
            url: sourceUrl,
            platforms,
            targetAudience: item.targetAudience || targetAudience || "",
            format: "text",
            tone: selectedTone,
            hashtagStrategy,
            captionLength,
            callToActionStrength: ctaStrength,
          },
        );
        const generation = await generationResponse.json();
        const generatedItem = Array.isArray(generation.generatedContent)
          ? generation.generatedContent.find(
              (candidate: GeneratedContent) =>
                candidate.platform === item.platform,
            ) || generation.generatedContent[0]
          : undefined;
        if (!generatedItem || typeof generatedItem.content !== "string" || !generatedItem.content.trim()) {
          throw new Error("MaxCore returned no regenerated content for this platform.");
        }
        const saveResponse = await apiRequest(
          "PATCH",
          `/api/social/url-content-jobs/${encodeURIComponent(item.generationJobId)}/items/${encodeURIComponent(item.generationItemId)}`,
          generatedItem,
        );
        const saved = await saveResponse.json();
        if (!saved?.generatedContent) {
          throw new Error("The regenerated content could not be saved.");
        }
        return { original: item, replacement: saved.generatedContent as GeneratedContent };
      } finally {
        setRegeneratingGeneratedItemId(null);
      }
    },
    onSuccess: ({ original, replacement }) => {
      setUrlGeneratedContent((previous) =>
        previous.map((candidate) =>
          candidate.generationJobId === original.generationJobId &&
          candidate.generationItemId === original.generationItemId
            ? replacement
            : candidate,
        ),
      );
      toast({
        title: "Content regenerated",
        description: `${findSocialPlatform(original.platform)?.name || original.platform} content was updated. Its existing media was kept.`,
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Could not regenerate content",
        description: `${error.message || "Please try again."} The original result is unchanged.`,
        variant: "destructive",
      });
    },
  });

  // Restore the latest saved output or reconnect to its active background render.
  useEffect(() => {
    if (!user?.id) {
      setIsRestoringUrlJob(false);
      return;
    }
    const controller = new AbortController();
    let active = true;
    const restoreTimeout = setTimeout(() => controller.abort(), 8000);
    setIsRestoringUrlJob(true);
    (async () => {
      try {
        const res = await fetch("/api/social/url-content-jobs/latest", {
          credentials: "include",
          signal: controller.signal,
        });
        if (!res.ok || !active) return;
        const payload = (await res.json()) as {
          job?: {
            id?: string;
            status?: string;
            url?: string;
            format?: string;
            generatedContent?: GeneratedContent[];
            platformProgress?: Array<{
              platform: string;
              status: "pending" | "complete" | "failed";
            }>;
            failedPlatforms?: string[];
            error?: string;
            recoveryState?: "safe-to-retry" | "outcome-unknown";
            retryRequest?: {
              url?: string;
              platforms?: string[];
              targetAudience?: string;
              format?: string;
              tone?: string;
            };
          } | null;
        };
        const job = payload?.job;
        if (!job || !active || urlGenInFlightRef.current) return;
        const retry = job.retryRequest;
        const retryPayload =
          retry &&
          typeof retry.url === "string" &&
          Array.isArray(retry.platforms) &&
          typeof retry.format === "string"
            ? {
                url: retry.url,
                platforms: retry.platforms,
                targetAudience: retry.targetAudience || "",
                format: retry.format,
                tone: retry.tone || "professional",
                requestId:
                  job.id?.startsWith("urlcontent_")
                    ? job.id.slice("urlcontent_".length)
                    : crypto.randomUUID(),
              }
            : null;
        if (job.status === "processing" && job.id) {
          urlGenInFlightRef.current = true;
          if (retryPayload) lastFailedUrlRequestRef.current = retryPayload;
          setContentUrl((prevUrl) => prevUrl || job.url || "");
          if (job.format) setContentFormat(job.format);
          setUrlGenerationError(null);
          setIsGeneratingFromUrl(true);
          setUrlGeneratedContent([]);
          setActiveUrlJobId(job.id);
          const format = job.format || "video";
          setUrlGenerationProgress({
            format,
            steps: [
              "Read URL and draft platform copy",
              `Render ${format}`,
              "Save generated assets",
            ],
            currentStep: 1,
            platforms:
              retryPayload?.platforms.map(
                (id) => findSocialPlatform(id)?.name || id,
              ) || [],
            status: "running",
            platformProgress: normalizeUrlPlatformProgress(job.platformProgress).length
              ? normalizeUrlPlatformProgress(job.platformProgress)
              : pendingUrlPlatformProgress(retryPayload?.platforms || []),
          });
          return;
        }
        if (job.status === "error") {
          const message = job.error || "URL media generation failed.";
          setUrlGenerationError(message);
          const platformProgress = normalizeUrlPlatformProgress(job.platformProgress);
          setUrlGenerationProgress((progress) =>
            progress
              ? { ...progress, status: "error", error: message, platformProgress }
              : retryPayload
                ? {
                    format: retryPayload.format,
                    steps: [],
                    currentStep: 0,
                    platforms: retryPayload.platforms.map(
                      (id) => findSocialPlatform(id)?.name || id,
                    ),
                    status: "error",
                    error: message,
                    platformProgress:
                      platformProgress.length > 0
                        ? platformProgress
                        : retryPayload.platforms.map((platform) => ({
                            platform,
                            status: "failed" as const,
                          })),
                  }
                : null,
          );
          if (retryPayload && job.recoveryState === "safe-to-retry") {
            lastFailedUrlRequestRef.current = {
              ...retryPayload,
              requestId: crypto.randomUUID(),
            };
          } else {
            lastFailedUrlRequestRef.current = null;
          }
          setIsGeneratingFromUrl(false);
          return;
        }
        if (
          job.status !== "completed" ||
          !Array.isArray(job.generatedContent) ||
          job.generatedContent.length === 0
        ) {
          return;
        }
        setUrlGeneratedContent((prev) => {
          if (prev.length > 0) return prev;
          if (typeof job.url === "string" && job.url) {
            setContentUrl((prevUrl) => prevUrl || job.url!);
          }
          if (isOutputModality(job.format)) {
            setContentFormat(job.format);
          }
          if (job.format && job.format !== "text") {
            const platformProgress = normalizeUrlPlatformProgress(job.platformProgress);
            setUrlGenerationProgress({
              format: job.format,
              steps: [],
              currentStep: 0,
              platforms:
                retryPayload?.platforms.map(
                  (id) => findSocialPlatform(id)?.name || id,
                ) || platformProgress.map((item) => findSocialPlatform(item.platform)?.name || item.platform),
              status: "completed",
              platformProgress,
            });
          }
          return job.generatedContent!;
        });
      } catch {
        /* ignore reload probe errors — user can still generate normally */
      } finally {
        clearTimeout(restoreTimeout);
        if (active) setIsRestoringUrlJob(false);
      }
    })();
    return () => {
      active = false;
      clearTimeout(restoreTimeout);
      controller.abort();
    };
  }, [user?.id]);

  useEffect(() => {
    if (!activeUrlJobId || !user?.id) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const response = await fetch(
          `/api/social/url-content-jobs/${encodeURIComponent(activeUrlJobId)}/status`,
          { credentials: "include" },
        );
        if (response.status === 503) {
          if (active) timer = setTimeout(poll, 3000);
          return;
        }
        const payload = await response.json();
        if (!active) return;
        if (!response.ok || !payload?.job) {
          const message =
            payload?.message || "The saved URL media job could not be found.";
          setUrlGenerationError(message);
          setUrlGenerationProgress((progress) =>
            progress ? { ...progress, status: "error", error: message } : progress,
          );
          setActiveUrlJobId(null);
          setIsGeneratingFromUrl(false);
          urlGenInFlightRef.current = false;
          return;
        }
        const job = payload.job as {
          status?: string;
          url?: string;
          format?: string;
          generatedContent?: GeneratedContent[];
          metadata?: Record<string, unknown>;
          failedPlatforms?: string[];
          platformProgress?: Array<{
            platform: string;
            status: "pending" | "complete" | "failed";
          }>;
          error?: string;
          recoveryState?: "safe-to-retry" | "outcome-unknown";
          retryRequest?: {
            url?: string;
            platforms?: string[];
            targetAudience?: string;
            format?: string;
            tone?: string;
          };
        };
        if (job.status === "processing") {
          const platformProgress = normalizeUrlPlatformProgress(job.platformProgress);
          if (platformProgress.length > 0) {
            setUrlGenerationProgress((progress) =>
              progress ? { ...progress, platformProgress } : progress,
            );
          }
          timer = setTimeout(poll, 1500);
          return;
        }
        setActiveUrlJobId(null);
        setIsGeneratingFromUrl(false);
        urlGenInFlightRef.current = false;
        if (
          job.status === "completed" &&
          Array.isArray(job.generatedContent) &&
          job.generatedContent.length > 0
        ) {
          const format = job.format || "video";
          setContentUrl((previous) => previous || job.url || "");
          setContentFormat(format);
          setUrlGenerationError(null);
          const platformProgress = normalizeUrlPlatformProgress(job.platformProgress);
          if (format !== "text" && platformProgress.length > 0) {
            setUrlGenerationProgress((progress) =>
              progress
                ? { ...progress, status: "completed", platformProgress, error: undefined }
                : {
                    format,
                    steps: [],
                    currentStep: 0,
                    platforms: platformProgress.map(
                      (item) => findSocialPlatform(item.platform)?.name || item.platform,
                    ),
                    status: "completed",
                    platformProgress,
                  },
            );
          } else {
            setUrlGenerationProgress(null);
          }
          lastFailedUrlRequestRef.current = null;
          setUrlGeneratedContent(
            job.generatedContent.map((item) => ({
              ...item,
              generationJobId: item.generationJobId || activeUrlJobId,
              generationItemId: item.generationItemId || item.id,
            })),
          );
          const failedPlatforms = Array.isArray(job.failedPlatforms)
            ? job.failedPlatforms
            : [];
          toast({
            title:
              failedPlatforms.length > 0
                ? "Some platform content was unavailable"
                : "Content Generated from URL!",
            description:
              failedPlatforms.length > 0
                ? `MaxCore created ${format} content for ${job.generatedContent.length} platform(s), but not: ${failedPlatforms.join(", ")}.`
                : `MaxCore created ${format} content for your selected platforms.`,
            variant: failedPlatforms.length > 0 ? "destructive" : "default",
          });
          return;
        }
        const message = job.error || "URL media generation failed.";
        setUrlGenerationError(message);
        const platformProgress = normalizeUrlPlatformProgress(job.platformProgress);
        setUrlGenerationProgress((progress) =>
          progress
            ? { ...progress, status: "error", error: message, platformProgress }
            : progress,
        );
        const retry = job.retryRequest;
        if (
          job.recoveryState === "safe-to-retry" &&
          retry &&
          typeof retry.url === "string" &&
          Array.isArray(retry.platforms) &&
          typeof retry.format === "string"
        ) {
          lastFailedUrlRequestRef.current = {
            url: retry.url,
            platforms: retry.platforms,
            targetAudience: retry.targetAudience || "",
            format: retry.format,
            tone: retry.tone || "professional",
            requestId: crypto.randomUUID(),
          };
        } else {
          lastFailedUrlRequestRef.current = null;
        }
      } catch {
        if (active) timer = setTimeout(poll, 3000);
      }
    };
    void poll();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [activeUrlJobId, user?.id, toast]);
  const [regularContentFormat, setRegularContentFormat] = useState("text");
  // Self-Evolution content-shaping knobs, now user-controllable instead of
  // only ever being set internally by the autopilot/self-evolution engines.
  const [hashtagStrategy, setHashtagStrategy] = useState("balanced");
  const [captionLength, setCaptionLength] = useState("optimal");
  const [ctaStrength, setCtaStrength] = useState("medium");
  const [uploadedMedia, setUploadedMedia] = useState<File | null>(null);
  const [mediaPreviewUrl, setMediaPreviewUrl] = useState<string | null>(null);
  const [uploadedMediaUrl, setUploadedMediaUrl] = useState<string | null>(null);
  const [generatedVideoUrl, setGeneratedVideoUrl] = useState<string | null>(
    null,
  );
  const [generatedVideoPosterUrl, setGeneratedVideoPosterUrl] = useState<
    string | undefined
  >(undefined);
  const [generatedImageUrl, setGeneratedImageUrl] = useState<string | null>(
    null,
  );
  const [restoredGeneratedImage, setRestoredGeneratedImage] = useState<{
    url: string;
    width?: number;
    height?: number;
    format?: string;
  } | null>(null);
  const [generatedAudioUrl, setGeneratedAudioUrl] = useState<string | null>(
    null,
  );
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Recover only an authenticated, owner-scoped image receipt. The server
  // excludes soft-deleted files and verifies the stored object still exists.
  useEffect(() => {
    if (!user?.id) return;
    const controller = new AbortController();
    let active = true;
    void (async () => {
      try {
        const response = await fetch("/api/social/generate-image/latest", {
          credentials: "include",
          signal: controller.signal,
        });
        if (!response.ok || !active) return;
        const payload = await response.json();
        const image = payload?.image;
        if (
          !payload?.success ||
          !image ||
          typeof image.url !== "string" ||
          !/^\/api\/storage\/file\/[^?#]+$/.test(image.url) ||
          !active ||
          generatedImageUrl ||
          uploadedMedia ||
          uploadedMediaUrl
        ) {
          return;
        }
        const restored = {
          url: image.url,
          width:
            typeof image.width === "number" && image.width > 0
              ? image.width
              : undefined,
          height:
            typeof image.height === "number" && image.height > 0
              ? image.height
              : undefined,
          format: typeof image.format === "string" ? image.format : undefined,
        };
        setRestoredGeneratedImage(restored);
        setGeneratedImageUrl(restored.url);
        setMediaPreviewUrl(restored.url);
        setRegularContentFormat("image");
      } catch {
        /* Recovery is best-effort; the user can still generate an image. */
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [user?.id, generatedImageUrl, uploadedMedia, uploadedMediaUrl]);

  // Calendar state
  const [scheduleDialogOpen, setScheduleDialogOpen] = useState(false);
  const [, setSelectedDate] = useState<Date | null>(null);
  const [editingCalendarPost, setEditingCalendarPost] =
    useState<CalendarPost | null>(null);
  const [selectedCalendarPostIds, setSelectedCalendarPostIds] = useState<
    Set<string>
  >(new Set());

  // Helper function to format numbers with K/M suffix
  const formatNumber = (num: number): string => {
    if (!num || num === 0) return "0";
    if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`;
    if (num >= 1000) return `${(num / 1000).toFixed(1)}K`;
    return num.toString();
  };

  // Handle OAuth callback URL parameters
  useEffect(() => {
    const searchParams = new URLSearchParams(window.location.search);
    const success = searchParams.get("success");
    const error = searchParams.get("error");
    const platform = searchParams.get("platform");
    const username = searchParams.get("username");
    const errorMessage =
      searchParams.get("message") || searchParams.get("detail");

    if (success === "connected" && platform) {
      const platformNames = formatSocialPlatformCallbackNames(platform);
      handleOAuthSuccess(platformNames, username || undefined);
      trackSocialAccountConnected();
      queryClient.invalidateQueries({
        queryKey: ["/api/social/platform-status"],
      });
      queryClient.invalidateQueries({ queryKey: ["/api/social/connections"] });
      window.history.replaceState({}, "", "/social-media");
    }

    if (error) {
      const platformName = socialPlatformDisplayName(platform);
      const callbackPlatformId = platform
        ? canonicalSocialPlatformId(platform) || platform
        : undefined;

      switch (error) {
        case "oauth_denied":
          handleOAuthDenied(platformName);
          break;
        case "token_exchange_failed":
          showOutcome({
            status: "error",
            category: "oauth",
            title: "Connection Failed",
            message: errorMessage
              ? `${platformName} connection failed: ${errorMessage}`
              : `Failed to connect to ${platformName}. Please try again.`,
            platformId: callbackPlatformId,
            retryable: true,
            actionLabel: "Try Again",
          });
          break;
        case "callback_failed":
          showOutcome({
            status: "error",
            category: "oauth",
            title: "Connection Failed",
            message:
              errorMessage ||
              `Failed to connect to ${platformName}. Please try again.`,
            platformId: callbackPlatformId,
            retryable: true,
            actionLabel: "Try Again",
          });
          break;
        case "invalid_state":
        case "platform_mismatch":
          showOutcome({
            status: "error",
            category: "oauth",
            title: "Connection Error",
            message:
              "The connection session expired. Please try connecting again.",
            retryable: true,
            actionLabel: "Try Again",
          });
          break;
        default:
          showOutcome({
            status: "error",
            category: "oauth",
            title: "Connection Error",
            message: `An error occurred: ${error}. Please try again.`,
            retryable: true,
          });
      }
      window.history.replaceState({}, "", "/social-media");
    }
  }, [
    location,
    handleOAuthSuccess,
    handleOAuthDenied,
    handlePlatformUnavailable,
    showOutcome,
    trackSocialAccountConnected,
    queryClient,
  ]);

  // Data Queries
  const { data: platformsFromApi = [], isLoading: platformsLoading } = useQuery<
    SocialPlatform[]
  >({
    queryKey: ["/api/social/platform-status"],
    enabled: !!user,
  });

  // Merge API data with defaults to ensure icons and colors are present
  // Ensure platformsFromApi is always an array
  const platformsApiArray = Array.isArray(platformsFromApi)
    ? platformsFromApi
    : [];
  // The API reports OAuth providers (meta/twitter/googlebusiness), while
  // these cards use account-facing ids (facebook/instagram/x/google_business).
  // Expand Meta only when its response contains evidence for that account.
  const normalizedPlatformStatuses =
    normalizeSocialPlatformStatuses(platformsApiArray);
  const platforms = SOCIAL_PLATFORMS.map((defaultPlatform) => {
    const apiPlatform = normalizedPlatformStatuses.find(
      (p) => p.id === defaultPlatform.id,
    );
    return apiPlatform
      ? {
          ...defaultPlatform,
          ...apiPlatform,
          icon: defaultPlatform.icon, // Always use default icon
          color: defaultPlatform.color, // Always use default color
        }
      : defaultPlatform;
  });

  const { data: posts = [] } = useQuery<SocialPost[]>({
    queryKey: ["/api/social/posts"],
    enabled: !!user,
  });

  const { data: metrics } = useQuery<SocialMetrics>({
    queryKey: ["/api/social/metrics"],
    enabled: !!user,
  });

  const { data: aiInsights } =
    useQuery<AIInsightsData>({
      queryKey: ["/api/social/ai-insights"],
      enabled: !!user,
      meta: { silentError: true },
    });

  const { data: activity = [] } = useQuery<
    ActivityItem[]
  >({
    queryKey: ["/api/social/activity"],
    enabled: !!user,
  });

  const { data: weeklyStats, isLoading: weeklyStatsLoading } =
    useQuery<WeeklyStats>({
      queryKey: ["/api/social/weekly-stats"],
      enabled: !!user,
    });

  // Calendar queries
  const {
    data: calendarPosts = [],
    isError: calendarPostsError,
  } = useQuery<
    CalendarPost[] | { posts: CalendarPost[] }
  >({
    queryKey: ["/api/social/calendar"],
    enabled: !!user,
  });

  const {
    data: calendarStats,
    isError: calendarStatsError,
  } =
    useQuery<CalendarStats>({
      queryKey: ["/api/social/calendar/stats"],
      enabled: !!user,
    });

  const MULTIMODAL_PLATFORMS = new Set([
    "facebook",
    "instagram",
    "threads",
    "tiktok",
    "youtube",
    "google_business",
    "linkedin",
    "twitter",
  ]);
  // Expand UI platform IDs to server-accepted platform IDs (meta → facebook + instagram)
  const expandPlatform = (id: string): string[] => {
    if (id === "meta") return ["facebook", "instagram"];
    if (id === "googlebusiness") return ["google_business"];
    if (id === "x") return ["twitter"];
    return [id];
  };
  const fromMultimodalPlatform = (id: string): string => {
    if (id === "google_business") return "google_business";
    return id;
  };
  // AIImageGenerator only supports a fixed platform set — map anything else
  // (meta, google_business, etc.) to the closest supported platform instead of
  // passing through an unsupported id via a blind cast.
  const toImageGeneratorPlatform = (id: string): AIImagePlatform => {
    const supported: AIImagePlatform[] = [
      "instagram",
      "instagram_reels",
      "tiktok",
      "youtube",
      "facebook",
      "twitter",
      "linkedin",
      "threads",
      "google_business",
    ];
    if (id === "meta") return "instagram";
    if (id === "googlebusiness" || id === "google_business") return "google_business";
    if (id === "x") return "twitter";
    return (supported as string[]).includes(id)
      ? (id as AIImagePlatform)
      : "instagram";
  };
  // AIImageGenerator's tone set is narrower than the post-tone selector's
  // (professional/casual/funny/inspirational/promotional); map to the closest
  // supported tone instead of casting unsupported values through.
  const toImageGeneratorTone = (tone: string): ImageTone => {
    switch (tone) {
      case "professional":
        return "professional";
      case "casual":
        return "playful";
      case "funny":
        return "playful";
      case "inspirational":
        return "dramatic";
      case "promotional":
        return "energetic";
      default:
        return "energetic";
    }
  };
  const mapAssetsToGeneratedContent = (
    assets: MultimodalAsset[],
    filterModality?: string,
  ): GeneratedContent[] => {
    const hashtagRe = /#[\w\u0080-\uFFFF]+/g;
    const emojiRe = /\p{Emoji_Presentation}|\p{Emoji}\uFE0F/gu;

    const autoParseStructure = (
      text: string,
    ): { hook?: string; body?: string; cta?: string } => {
      const clean = text.replace(hashtagRe, "").trim();
      const paragraphs = clean
        .split(/\n{2,}/)
        .map((p) => p.trim())
        .filter(Boolean);
      let hook: string | undefined,
        body: string | undefined,
        cta: string | undefined;

      if (paragraphs.length >= 3) {
        hook = paragraphs[0];
        cta = paragraphs[paragraphs.length - 1];
        body = paragraphs.slice(1, -1).join("\n\n");
      } else if (paragraphs.length === 2) {
        hook = paragraphs[0];
        body = paragraphs[1];
      } else {
        const sentences = clean.split(/(?<=[.!?])\s+/);
        if (sentences.length >= 2) {
          hook = sentences[0];
          body = sentences.slice(1).join(" ");
        }
      }
      if (body) {
        const ctaKw =
          /\b(subscribe|follow|check out|stream now|listen now|tap|click|link in bio|watch|download|buy|shop|join|sign up|get it|available now|out now)\b/i;
        const lines = body.split("\n");
        const ctaIdx =
          lines
            .map((l, i) => ({ l, i }))
            .filter(({ l }) => ctaKw.test(l))
            .pop()?.i ?? -1;
        if (ctaIdx > 0) {
          cta = lines.slice(ctaIdx).join("\n").trim();
          body = lines.slice(0, ctaIdx).join("\n").trim();
        }
      }
      return { hook, body, cta };
    };

    return (assets || [])
      .filter(
        (a) => (!filterModality || a.modality === filterModality) && isDeliveredGenerationAsset(a),
      )
      .map((a) => {
        const m: AssetMetadata = a.metadata ?? {};
        const isMedia =
          a.modality === "image" ||
          a.modality === "audio" ||
          a.modality === "video";
        const rawText = isMedia ? m.caption || "" : a.payload || "";

        const extractedTags: string[] = rawText.match(hashtagRe) ?? [];
        const emojiCount = (rawText.match(emojiRe) ?? []).length;
        const wordCount = rawText
          .replace(hashtagRe, "")
          .split(/\s+/)
          .filter(Boolean).length;

        let hook = m.hook;
        let body = m.body;
        let cta = m.cta;
        if (!isMedia && !hook && !body && !cta && rawText) {
          ({ hook, body, cta } = autoParseStructure(rawText));
        }

        return {
          platform: fromMultimodalPlatform(a.platform || "instagram"),
          content: rawText,
          format: a.modality || "text",
          mediaUrl: isMedia ? a.payload || "" : undefined,
          posterUrl: m.thumbnail || m.thumbnail_url || undefined,
          hook,
          body,
          cta,
          hashtags:
            m.hashtags ??
            (extractedTags.length > 0 ? extractedTags : undefined),
          source: "MaxCoreAI",
          optimalPostTime: m.optimalPostTime,
          charCount: m.charCount ?? rawText.length,
          charLimit: m.charLimit ?? m.platformRules?.maxCharCount,
          wordCount: m.wordCount ?? wordCount,
          emojiCount: m.emojiCount ?? emojiCount,
          engagementScore: m.engagementScore,
          sentimentLabel: m.sentimentLabel,
          suggestions: m.suggestions,
          imagePrompt: m.prompt ?? m.imagePrompt,
          aspectRatio: m.aspectRatio,
          audioBpm: m.bpm ?? m.audioBpm,
          audioKey: m.key ?? m.audioKey,
          audioDurationSec:
            m.durationSec ?? m.audioDurationSec ?? m.maxDurationSec,
          videoDurationSec:
            m.durationSec ?? m.videoDurationSec ?? m.maxDurationSec,
          videoResolution: m.resolution ?? m.videoResolution,
          requiresHook: m.requiresHook,
          extractedTitle: m.title ?? m.extractedTitle,
        } as GeneratedContent;
      });
  };

  // Mutations
  const generateContentMutation = useMutation({
    mutationFn: async (data: {
      platforms: string[];
      tone: string;
      topic?: string;
      format?: string;
      [key: string]: unknown;
    }) => {
      const mappedPlatforms = [
        ...new Set(data.platforms.flatMap(expandPlatform)),
      ].filter((p) => MULTIMODAL_PLATFORMS.has(p));
      const outputModality = data.format === undefined ? "text" : data.format;
      if (mappedPlatforms.length === 0) {
        throw new Error("Select at least one supported platform.");
      }
      if (!isOutputModality(outputModality)) {
        throw new Error("Select a supported output format.");
      }
      const topic =
        data.topic?.trim() || `Generate ${data.tone} social media content`;
      if (outputModality === "text") {
        setManualGenerationProgress((progress) =>
          progress ? { ...progress, currentStep: 1 } : progress,
        );
        const socialPlatforms = mappedPlatforms.map((platform) =>
          platform === "google_business" ? "googlebusiness" : platform,
        );
        const response = await apiRequest(
          "POST",
          "/api/social/generate-content",
          {
            platforms: socialPlatforms,
            topic,
            tone: data.tone,
            targetAudience: targetAudience.trim() || undefined,
            hashtagStrategy,
            captionLength,
            callToActionStrength: ctaStrength,
            intent: data.intent,
            direction: data.direction,
            context: data.context,
            awareness: data.awareness,
          },
        );
        setManualGenerationProgress((progress) =>
          progress ? { ...progress, currentStep: 2 } : progress,
        );
        return response.json();
      }
      setManualGenerationProgress((progress) =>
        progress ? { ...progress, currentStep: 1 } : progress,
      );
      const response = await apiRequest("POST", "/api/multimodal/generate", {
        input: {
          modality: "text",
          payload: topic,
        },
        platforms: mappedPlatforms,
        intent: data.intent,
        targetAudience: targetAudience.trim() || undefined,
        direction: data.direction,
        context: data.context,
        awareness: data.awareness,
        constraints: {
          outputModality,
          styleTags: [outputModality],
          tone: data.tone,
          hashtagStrategy: hashtagStrategy || undefined,
          captionLength: captionLength || undefined,
          callToActionStrength: ctaStrength || undefined,
        },
      });
      setManualGenerationProgress((progress) =>
        progress ? { ...progress, currentStep: 2 } : progress,
      );
      return response.json();
    },
    onSuccess: (data) => {
      const outputModality = regularContentFormat || "text";
      const generatedContent = mapAssetsToGeneratedContent(
        data.assets,
        outputModality,
      );
      if (generatedContent.length === 0) {
        setUrlGeneratedContent([]);
        handleContentGenerationFailed(
          "The AI service returned no usable content. Please try again.",
        );
        setManualGenerationProgress({
          format: outputModality,
          steps: [
            "Preparing request",
            outputModality === "text"
              ? "Writing platform copy"
              : `Rendering ${outputModality}`,
            "Finalizing assets",
          ],
          currentStep: 2,
          platforms: selectedPlatforms.map(
            (id) => findSocialPlatform(id)?.name || id,
          ),
          status: "error",
          error: "The AI service returned no usable content. Please try again.",
        });
        setIsGeneratingContent(false);
        return;
      }
      setUrlGeneratedContent(generatedContent);
      const first = generatedContent[0];
      if (first.mediaUrl) {
        if (outputModality === "audio") {
          setGeneratedAudioUrl(first.mediaUrl);
          setMediaPreviewUrl(first.mediaUrl);
        } else if (outputModality === "image") {
          setGeneratedImageUrl(first.mediaUrl);
          setMediaPreviewUrl(first.mediaUrl);
        } else if (outputModality === "video") {
          setGeneratedVideoUrl(first.mediaUrl);
          setGeneratedVideoPosterUrl(first.posterUrl);
          setMediaPreviewUrl(first.mediaUrl);
        }
      }
      const fullContent = [first.hook, first.body, first.cta]
        .filter(Boolean)
        .join("\n\n");
      if (fullContent || first.content) {
        setPostContent(fullContent || first.content || "");
      }
      const hasHashtags = generatedContent.some(
        (c) => c.hashtags && c.hashtags.length > 0,
      );
      const failedPlatforms = Array.isArray(data.failedPlatforms)
        ? data.failedPlatforms.filter(
            (platform: unknown): platform is string =>
              typeof platform === "string",
          )
        : [];
      if (failedPlatforms.length > 0) {
        toast({
          title: "Some platform content was unavailable",
          description: `MaxCore created content for ${generatedContent.length} platform(s), but not: ${failedPlatforms.join(", ")}.`,
          variant: "destructive",
        });
      } else {
        handleContentGenerated(
          generatedContent.length,
          hasHashtags,
          undefined,
        );
      }
      setIsGeneratingContent(false);
      setManualGenerationProgress(null);
    },
    onError: (error: Error) => {
      const format = regularContentFormat || "text";
      handleContentGenerationFailed(
        error.message ||
          "Failed to generate content. The AI service may be temporarily unavailable.",
      );
      setManualGenerationProgress({
        format,
        steps: [
          "Preparing request",
          format === "text" ? "Writing platform copy" : `Rendering ${format}`,
          "Finalizing assets",
        ],
        currentStep: 1,
        platforms: selectedPlatforms.map(
          (id) => findSocialPlatform(id)?.name || id,
        ),
        status: "error",
        error:
          error.message ||
          "Generation failed. The AI service may be temporarily unavailable.",
      });
      setIsGeneratingContent(false);
    },
  });

  const generateEnhancedDraftMutation = useMutation({
    mutationFn: async () => {
      const platforms = [
        ...new Set(
          selectedPlatforms.flatMap(expandPlatform).filter((platform) =>
            MULTIMODAL_PLATFORMS.has(platform),
          ),
        ),
      ];
      if (platforms.length === 0) {
        throw new Error("Select at least one supported platform.");
      }
      const tone = selectedTone === "funny"
        ? "humorous"
        : selectedTone === "energetic" || selectedTone === "promotional"
          ? "inspirational"
          : selectedTone;
      const response = await apiRequest(
        "POST",
        "/api/social/generate-enhanced-content",
        {
          platforms,
          topic: postContent.trim() || "Create a social post for my next release",
          objective: "engagement",
          tone,
          targetAudience: targetAudience.trim() || undefined,
          includeHashtags: true,
        },
      );
      return response.json();
    },
    onSuccess: (data) => {
      if (!data?.success || typeof data.body !== "string" || !data.body.trim()) {
        toast({
          title: "Enhanced generation failed",
          description: data?.error || "MaxCore returned no usable draft.",
          variant: "destructive",
        });
        return;
      }
      const hashtags = Array.isArray(data.hashtags)
        ? data.hashtags.filter((tag: unknown): tag is string => typeof tag === "string")
        : [];
      setPostContent([data.headline, data.body, hashtags.join(" ")].filter(Boolean).join("\n\n"));
      if (Array.isArray(data.platforms)) setSelectedPlatforms(data.platforms);
      const suggested = new Date(data.optimalPostingTime);
      if (Number.isFinite(suggested.getTime()) && suggested.getTime() > Date.now()) {
        suggested.setMinutes(suggested.getMinutes() - suggested.getTimezoneOffset());
        setScheduledTime(suggested.toISOString().slice(0, 16));
      }
      toast({
        title: "Enhanced draft ready",
        description: "Review the copy and suggested time, then choose Schedule to queue it.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Enhanced generation unavailable",
        description: error.message || "MaxCore could not create the optimized draft.",
        variant: "destructive",
      });
    },
  });

  const schedulePostMutation = useMutation({
    mutationFn: async (postData: Partial<SocialPost>) => {
      const response = await apiRequest(
        "POST",
        "/api/social/schedule-post",
        { ...postData, idempotencyKey: crypto.randomUUID() },
      );
      return response.json();
    },
    onSuccess: () => {
      toast({
        title: "Post Queued",
        description:
          "Your post is queued for the selected platforms. Delivery status will update after the provider responds.",
      });
      setPostContent("");
      setScheduledTime("");
      setSelectedPlatforms([]);
      setUploadedMedia(null);
      setUploadedMediaUrl(null);
      setMediaPreviewUrl((previous) => {
        if (previous?.startsWith("blob:")) URL.revokeObjectURL(previous);
        return null;
      });
      setGeneratedVideoUrl(null);
      setGeneratedVideoPosterUrl(undefined);
      setGeneratedImageUrl(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      queryClient.invalidateQueries({ queryKey: ["/api/social/posts"] });
      invalidateOnSocialChange();
      trackFirstPostScheduled();
    },
    onError: (error: Error) => {
      toast({
        title: "Scheduling Failed",
        description: error.message || "Failed to schedule post. Please try again.",
        variant: "destructive",
      });
    },
  });

  const generateFromUrlMutation = useMutation({
    mutationFn: async (data: {
      url: string;
      platforms: string[];
      targetAudience: string;
      format: string;
      tone: string;
      requestId: string;
      intent?: unknown;
      direction?: unknown;
      context?: unknown;
      awareness?: unknown;
    }) => {
      const outputModality = data.format;
      if (!isOutputModality(outputModality)) {
        throw new Error("Select a supported output format.");
      }
      const socialPlatforms = [
        ...new Set(data.platforms.flatMap(expandPlatform)),
      ].map((platform) =>
        platform === "google_business" ? "googlebusiness" : platform,
      );
      const response = await apiRequest("POST", "/api/social/generate-from-url", {
        url: data.url,
        platforms: socialPlatforms,
        targetAudience: data.targetAudience || undefined,
        format: outputModality,
        tone: data.tone,
        hashtagStrategy,
        captionLength,
        callToActionStrength: ctaStrength,
        intent: data.intent,
        direction: data.direction,
        context: data.context,
        awareness: data.awareness,
      });
      const socialResult = await response.json();
      if (!response.ok) {
        throw new Error(
          socialResult?.error ||
            socialResult?.message ||
            "The source URL could not be analyzed.",
        );
      }
      if (outputModality === "text") {
        if (
          Array.isArray(socialResult.generatedContent) &&
          socialResult.generatedContent.length > 0
        ) {
          setUrlGenerationProgress((progress) =>
            progress ? { ...progress, currentStep: 1 } : progress,
          );
          const saveResponse = await apiRequest("POST", "/api/social/url-content-jobs", {
            url: socialResult.url || data.url,
            format: "text",
            generatedContent: socialResult.generatedContent,
            metadata: socialResult.metadata ?? {},
          });
          const saved = await saveResponse.json();
          return {
            ...socialResult,
            id: saved.id,
            generatedContent: saved.generatedContent ?? socialResult.generatedContent,
          };
        }
        return socialResult;
      }

      setUrlGenerationProgress((progress) =>
        progress ? { ...progress, currentStep: 1 } : progress,
      );
      // The social endpoint generates source-grounded platform copy. Rendered
      // image/audio/video assets come from the existing MaxCore multimodal
      // workers; never label a caption as media unless a real asset URL exists.
      const multimodalPlatforms = socialPlatforms.map((platform) =>
        platform === "googlebusiness" ? "google_business" : platform,
      );
      const mediaResponse = await apiRequest("POST", "/api/multimodal/generate", {
        id: data.requestId,
        input: {
          modality: "text",
          payload: (() => {
            const sourceMetadata =
              socialResult.metadata &&
              typeof socialResult.metadata === "object"
                ? socialResult.metadata
                : {};
            const copy = (Array.isArray(socialResult.generatedContent)
              ? socialResult.generatedContent
              : []
            )
              .map((item: any) =>
                [
                  `Platform: ${item.platform || "social"}`,
                  item.extractedTitle
                    ? `Source title: ${item.extractedTitle}`
                    : "",
                  item.hook ? `Hook: ${item.hook}` : "",
                  item.body ? `Copy: ${item.body}` : "",
                  item.cta ? `Call to action: ${item.cta}` : "",
                  item.caption ? `Caption: ${item.caption}` : "",
                  Array.isArray(item.hashtags) && item.hashtags.length
                    ? `Hashtags: ${item.hashtags.join(" ")}`
                    : "",
                ]
                  .filter(Boolean)
                  .join("\n"),
              )
              .join("\n\n");
            const prompt = [
              `Create a ${outputModality} social media asset from this verified page summary and MaxCore-generated copy. Keep factual details consistent; do not add claims that are not present.`,
              `Source URL: ${data.url}`,
              typeof sourceMetadata.title === "string"
                ? `Source title: ${sourceMetadata.title}`
                : "",
              typeof sourceMetadata.description === "string"
                ? `Source description: ${sourceMetadata.description}`
                : "",
              data.targetAudience
                ? `Target audience: ${data.targetAudience}`
                : "",
              copy,
            ]
              .filter(Boolean)
              .join("\n\n");
            if (prompt.length > 12000) {
              throw new Error(
                "The generated source context is too large for one media request. Generate for fewer platforms or use text format.",
              );
            }
            return prompt;
          })(),
        },
        platforms: multimodalPlatforms,
        intent: data.intent,
        direction: data.direction,
        context: data.context,
        awareness: data.awareness,
        constraints: {
          outputModality,
          styleTags: [outputModality],
          tone: data.tone || undefined,
          hashtagStrategy: hashtagStrategy || undefined,
          captionLength: captionLength || undefined,
          callToActionStrength: ctaStrength || undefined,
        },
        urlContentJob: {
          url: socialResult.url || data.url,
          format: outputModality,
          generatedContent: socialResult.generatedContent,
          metadata: socialResult.metadata ?? {},
          failedPlatforms: socialResult.failedPlatforms ?? [],
        },
      });
      const mediaResult = await mediaResponse.json();
      if (!mediaResponse.ok || typeof mediaResult?.job_id !== "string") {
        throw new Error(
          mediaResult?.error ||
            `MaxCore could not start ${outputModality} rendering.`,
        );
      }
      return {
        ...socialResult,
        urlJobId: mediaResult.job_id,
        urlJobStatus: mediaResult.status,
      };
    },
    onSuccess: (data) => {
      if (typeof data.urlJobId === "string") {
        setActiveUrlJobId(data.urlJobId);
        setUrlGenerationError(null);
        setIsGeneratingFromUrl(true);
        return;
      }
      const outputModality = contentFormat || "text";
      const generatedContent: GeneratedContent[] = Array.isArray(
        data.generatedContent,
      )
        ? data.generatedContent
        : [];

      if (generatedContent.length === 0) {
        setUrlGeneratedContent([]);
        const message = "The AI service returned no usable content. Please try again.";
        setUrlGenerationError(message);
        setUrlGenerationProgress((progress) =>
          progress
            ? { ...progress, status: "error", error: message }
            : progress,
        );
        toast({
          title: "Generation Failed",
          description: message,
          variant: "destructive",
        });
        return;
      }

      setUrlGenerationError(null);
      lastFailedUrlRequestRef.current = null;
      setUrlGeneratedContent(
        generatedContent.map((item) => ({
          ...item,
          generationJobId: item.generationJobId || data.id,
          generationItemId: item.generationItemId || item.id,
        })),
      );
      setUrlGenerationProgress(null);
      const failedPlatforms = Array.isArray(data.failedPlatforms)
        ? data.failedPlatforms
        : [];
      toast({
        title:
          failedPlatforms.length > 0
            ? "Some platform content was unavailable"
            : "Content Generated from URL!",
        description:
          failedPlatforms.length > 0
            ? `MaxCore created ${outputModality} content for ${generatedContent.length} platform(s), but not: ${failedPlatforms.join(", ")}.`
            : `MaxCore created ${outputModality} content for your selected platforms.`,
        variant: failedPlatforms.length > 0 ? "destructive" : "default",
      });
    },
    onError: (error: Error) => {
      const message =
        error.message ||
        "Failed to generate content from URL. Please check the URL and try again.";
      setUrlGeneratedContent([]);
      setUrlGenerationError(message);
      setUrlGenerationProgress((progress) =>
        progress
          ? {
              ...progress,
              status: "error",
              error: message,
              platformProgress: progress.platformProgress?.map((item) => ({
                ...item,
                status: item.status === "complete" ? "complete" : "failed",
              })),
            }
          : progress,
      );
      toast({
        title: "Generation Failed",
        description:
          error.message ||
          "Failed to generate content from URL. Please check the URL and try again.",
        variant: "destructive",
      });
    },
    onSettled: (data) => {
      if (typeof data?.urlJobId === "string") return;
      urlGenInFlightRef.current = false;
      setIsGeneratingFromUrl(false);
    },
  });

  const deletePostMutation = useMutation({
    mutationFn: async (postId: string) => {
      const response = await apiRequest(
        "DELETE",
        `/api/social/posts/${postId}`,
      );
      return response.json();
    },
    onSuccess: () => {
      toast({
        title: "Post Deleted",
        description: "Scheduled post removed successfully.",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/social/posts"] });
      invalidateOnSocialChange();
    },
    onError: () => {
      toast({
        title: "Delete Failed",
        description: "Failed to delete post. Please try again.",
        variant: "destructive",
      });
    },
  });

  const uploadMediaMutation = useMutation({
    mutationFn: async (file: File) => {
      const formData = new FormData();
      formData.append("file", file);
      const result = await uploadWithProgress("/api/storage/upload", formData, {
        timeout: 300000, // 5 minutes
      }) as { success?: boolean; file?: { url?: string } };
      if (result.success === false || !result.file?.url) {
        throw new Error("The upload did not return a saved media URL. Please try again.");
      }
      return result.file.url;
    },
    onSuccess: (url: string) => {
      setUploadedMediaUrl(url);
      toast({
        title: "Media Uploaded!",
        description: "Your media has been uploaded successfully.",
      });
    },
    onError: (error: Error) => {
      setUploadedMediaUrl(null);
      toast({
        title: "Upload Failed",
        description:
          error.message || "Failed to upload media. Please try again.",
        variant: "destructive",
      });
    },
  });

  // Calendar mutations
  const createCalendarPostMutation = useMutation({
    mutationFn: async (data: SchedulePostData) => {
      const scheduledAt =
        data.status === "scheduled" && data.scheduledFor
          ? new Date(data.scheduledFor).toISOString()
          : null;
      const response = await apiRequest("POST", "/api/social/calendar", {
        platforms: data.platforms,
        content: data.content,
        mediaUrls: data.mediaUrls,
        mediaType:
          data.mediaUrls.length > 0
            ? data.postType === "video" || data.postType === "reel"
              ? "video"
              : "image"
            : undefined,
        title: data.title,
        hashtags: data.hashtags,
        mentions: data.mentions,
        scheduledAt,
        status: data.status,
        idempotencyKey: crypto.randomUUID(),
      });
      return response.json();
    },
    onSuccess: (result) => {
      toast({
        title: result?.queued ? "Post Queued" : "Draft Saved",
        description: result?.queued
          ? "Your post is queued for delivery at the selected time. It will show as published only after platform confirmation."
          : "Your post was saved as a draft and will not be sent until you schedule it.",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/social/calendar"] });
      queryClient.invalidateQueries({
        queryKey: ["/api/social/calendar/stats"],
      });
      queryClient.invalidateQueries({ queryKey: ["/api/social/posts"] });
      invalidateOnSocialChange();
    },
    onError: (error: Error) => {
      toast({
        title: "Scheduling Failed",
        description:
          error.message || "Failed to schedule post to calendar. Please try again.",
        variant: "destructive",
      });
    },
  });

  const updateCalendarPostMutation = useMutation({
    mutationFn: async ({
      postId,
      data,
    }: {
      postId: string;
      data: Partial<SchedulePostData>;
    }) => {
      const { scheduledFor, ...postData } = data;
      const scheduledAt =
        data.status === "scheduled" && scheduledFor
          ? new Date(scheduledFor).toISOString()
          : null;
      const response = await apiRequest(
        "PUT",
        `/api/social/calendar/${postId}`,
        {
          ...postData,
          platforms: data.platforms,
          scheduledAt,
          mediaType:
            data.mediaUrls && data.mediaUrls.length > 0
              ? data.postType === "video" || data.postType === "reel"
                ? "video"
                : "image"
              : undefined,
        },
      );
      return response.json();
    },
    onSuccess: (result) => {
      toast({
        title: result?.queued ? "Post Queued" : "Draft Updated",
        description: result?.queued
          ? "Your post is queued. Delivery is not confirmed until the platform responds."
          : "Your draft was updated. Nothing has been published.",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/social/calendar"] });
      queryClient.invalidateQueries({ queryKey: ["/api/social/posts"] });
      queryClient.invalidateQueries({
        queryKey: ["/api/social/calendar/stats"],
      });
      invalidateOnSocialChange();
    },
    onError: (error: Error) => {
      toast({
        title: "Update Failed",
        description:
          error.message || "Failed to update scheduled post. Please try again.",
        variant: "destructive",
      });
    },
  });

  const deleteCalendarPostMutation = useMutation({
    mutationFn: async (postId: string) => {
      const response = await apiRequest(
        "DELETE",
        `/api/social/calendar/${postId}`,
      );
      return response.json();
    },
    onSuccess: () => {
      toast({
        title: "Post Deleted",
        description: "Scheduled post removed from calendar.",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/social/calendar"] });
      queryClient.invalidateQueries({
        queryKey: ["/api/social/calendar/stats"],
      });
      invalidateOnSocialChange();
    },
    onError: () => {
      toast({
        title: "Delete Failed",
        description: "Failed to delete scheduled post. Please try again.",
        variant: "destructive",
      });
    },
  });

  const publishCalendarPostMutation = useMutation({
    mutationFn: async (postId: string) => {
      const response = await apiRequest(
        "POST",
        `/api/social/calendar/${postId}/publish`,
        {},
      );
      return response.json();
    },
    onSuccess: () => {
      toast({
        title: "Post Queued",
        description: "Your post is queued for delivery. The calendar will show the confirmed outcome.",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/social/calendar"] });
      queryClient.invalidateQueries({
        queryKey: ["/api/social/calendar/stats"],
      });
      invalidateOnSocialChange();
    },
    onError: (error: Error) => {
      toast({
        title: "Publish Failed",
        description: error.message || "Failed to publish post. Please try again.",
        variant: "destructive",
      });
    },
  });

  // ── Batch calendar mutations ──────────────────────────────────────────────
  const batchUpdateCalendarMutation = useMutation({
    mutationFn: async ({
      postIds,
      updates,
    }: {
      postIds: string[];
      updates: BatchUpdate;
    }) => {
      const response = await apiRequest("PATCH", "/api/social/calendar/batch", {
        postIds,
        updates,
      });
      return response.json();
    },
    onSuccess: (data) => {
      toast({
        title: "Posts Updated",
        description: `${data.updated ?? 0} post${data.updated !== 1 ? "s" : ""} updated successfully.`,
      });
      queryClient.invalidateQueries({ queryKey: ["/api/social/calendar"] });
      queryClient.invalidateQueries({
        queryKey: ["/api/social/calendar/stats"],
      });
      invalidateOnSocialChange();
      setSelectedCalendarPostIds(new Set());
    },
    onError: () => {
      toast({
        title: "Batch Update Failed",
        description: "Could not update the selected posts.",
        variant: "destructive",
      });
    },
  });

  const batchDeleteCalendarMutation = useMutation({
    mutationFn: async (postIds: string[]) => {
      const response = await apiRequest(
        "DELETE",
        "/api/social/calendar/batch",
        { postIds },
      );
      return response.json();
    },
    onSuccess: (data) => {
      toast({
        title: "Posts Deleted",
        description: `${data.deleted ?? 0} post${data.deleted !== 1 ? "s" : ""} removed from calendar.`,
      });
      queryClient.invalidateQueries({ queryKey: ["/api/social/calendar"] });
      queryClient.invalidateQueries({
        queryKey: ["/api/social/calendar/stats"],
      });
      invalidateOnSocialChange();
      setSelectedCalendarPostIds(new Set());
    },
    onError: () => {
      toast({
        title: "Batch Delete Failed",
        description: "Could not delete the selected posts.",
        variant: "destructive",
      });
    },
  });

  const batchPublishCalendarMutation = useMutation({
    mutationFn: async (postIds: string[]) => {
      const response = await apiRequest(
        "POST",
        "/api/social/calendar/batch/publish",
        { postIds },
      );
      return response.json();
    },
    onSuccess: (data) => {
      toast({
        title: "Publishing Queue Updated",
        description: `${data.queuedCount ?? 0} post${data.queuedCount !== 1 ? "s" : ""} queued for delivery.${data.outcomes?.some((outcome: { queued: boolean }) => !outcome.queued) ? " Some posts could not be queued; review their connection or delivery state." : ""}`,
      });
      queryClient.invalidateQueries({ queryKey: ["/api/social/calendar"] });
      queryClient.invalidateQueries({
        queryKey: ["/api/social/calendar/stats"],
      });
      invalidateOnSocialChange();
      setSelectedCalendarPostIds(new Set());
    },
    onError: (error: Error) => {
      toast({
        title: "Batch Publish Failed",
        description: error.message || "Could not publish the selected posts.",
        variant: "destructive",
      });
    },
  });

  // Note: Autopilot is managed entirely by AutopilotDashboard (rendered in the
  // "Autopilot" tab below), which has its own status query and
  // configure/start/stop mutations against the same /api/autopilot/* routes.

  const [connectingPlatform, setConnectingPlatform] = useState<string | null>(
    null,
  );
  const [disconnectingPlatform, setDisconnectingPlatform] = useState<
    string | null
  >(null);

  const extractApiErrorMessage = (error: unknown, fallback: string): string => {
    if (!(error instanceof Error) || !error.message) return fallback;
    const raw = error.message.replace(/^\d{3}:\s*/, "").trim();
    try {
      const parsed = JSON.parse(raw) as { message?: string; error?: string };
      if (parsed?.message) return parsed.message;
      if (parsed?.error) return parsed.error;
    } catch {
      /* not JSON */
    }
    return raw || fallback;
  };

  // Handler Functions
  const handleConnectPlatform = async (platformId: string) => {
    if (connectingPlatform) return;
    setConnectingPlatform(platformId);
    try {
      // Cards use display ids; OAuth routes use provider ids.
      const providerId = socialPlatformConnectId(platformId);
      const response = await apiRequest(
        "POST",
        `/api/social/connect/${providerId}`,
      );
      const data = await response.json();
      if (data.authUrl) {
        const isInIframe = window !== window.top;
        if (isInIframe) {
          try {
            window.top!.location.href = data.authUrl;
          } catch {
            window.location.href = data.authUrl;
          }
        } else {
          window.location.href = data.authUrl;
        }
        return;
      }
      toast({
        title: "Connection Issue",
        description:
          data.message ||
          data.error ||
          "Could not start platform authorization.",
        variant: "destructive",
      });
      setConnectingPlatform(null);
    } catch (error) {
      toast({
        title: "Connection Failed",
        description: extractApiErrorMessage(
          error,
          "Failed to connect to platform. Please try again.",
        ),
        variant: "destructive",
      });
      setConnectingPlatform(null);
    }
  };

  const handleDisconnectPlatform = async (platformId: string) => {
    if (disconnectingPlatform) return;
    setDisconnectingPlatform(platformId);
    try {
      const disconnectId =
        platformId === "x"
          ? "twitter"
          : platformId === "google_business"
            ? "googlebusiness"
            : platformId;
      const response = await apiRequest(
        "POST",
        `/api/social/disconnect/${disconnectId}`,
      );
      const data = await response.json();
      if (data.success) {
        toast({
          title: "Platform Disconnected",
          description: `Successfully disconnected from ${socialPlatformDisplayName(platformId)}`,
        });
        queryClient.invalidateQueries({
          queryKey: ["/api/social/platform-status"],
        });
        queryClient.invalidateQueries({
          queryKey: ["/api/social/connections"],
        });
        queryClient.invalidateQueries({
          queryKey: ["/api/auth/connected-accounts"],
        });
      } else {
        toast({
          title: "Disconnection Failed",
          description: data.message || "Failed to disconnect platform",
          variant: "destructive",
        });
      }
    } catch (error) {
      toast({
        title: "Disconnection Failed",
        description: extractApiErrorMessage(
          error,
          "Failed to disconnect platform. Please try again.",
        ),
        variant: "destructive",
      });
    } finally {
      setDisconnectingPlatform(null);
    }
  };

  const handleGenerateContent = () => {
    if (selectedPlatforms.length === 0) {
      toast({
        title: "Select Platforms",
        description:
          "Please select at least one platform to generate content for.",
        variant: "destructive",
      });
      return;
    }
    setIsGeneratingContent(true);
    const format = regularContentFormat || "text";
    setManualGenerationProgress({
      format,
      steps: [
        "Preparing request",
        format === "text" ? "Writing platform copy" : `Rendering ${format}`,
        "Finalizing assets",
      ],
      currentStep: 0,
      platforms: selectedPlatforms.map(
        (id) => findSocialPlatform(id)?.name || id,
      ),
      status: "running",
    });
    generateContentMutation.mutate({
      platforms: selectedPlatforms,
      tone: selectedTone,
      format: regularContentFormat,
      topic: postContent.trim() || undefined,
    });
  };

  const handleSchedulePostFromTab = () => {
    if (schedulePostMutation.isPending) return;
    if (uploadMediaMutation.isPending || (uploadedMedia && !uploadedMediaUrl)) {
      toast({
        title: "Media Not Ready",
        description: "Wait for the upload to finish, retry it, or remove the media before scheduling.",
        variant: "destructive",
      });
      return;
    }
    if (!postContent.trim()) {
      toast({
        title: "Content Required",
        description: "Please add content to your post.",
        variant: "destructive",
      });
      return;
    }
    if (selectedPlatforms.length === 0) {
      toast({
        title: "Select Platforms",
        description: "Please select at least one platform.",
        variant: "destructive",
      });
      return;
    }
    const mediaUrl =
      regularContentFormat === "video" ? generatedVideoUrl
        : regularContentFormat === "image" ? generatedImageUrl
          : regularContentFormat === "audio" ? generatedAudioUrl
            : uploadedMediaUrl;
    let deliveryMediaUrl: string | undefined;
    if (mediaUrl) {
      try {
        const parsedMediaUrl = new URL(mediaUrl, window.location.origin);
        if (!["http:", "https:"].includes(parsedMediaUrl.protocol)) {
          throw new Error("Media must be saved before scheduling.");
        }
        deliveryMediaUrl = parsedMediaUrl.href;
      } catch {
        toast({
          title: "Media Not Ready",
          description: "The media URL is invalid or is only a local preview. Save or regenerate the media before scheduling.",
          variant: "destructive",
        });
        return;
      }
    }
    if (!scheduledTime) {
      toast({
        title: "Schedule Time Required",
        description: "Choose a future date and time. Use Publish Now for an immediate post.",
        variant: "destructive",
      });
      return;
    }
    const scheduledDate = new Date(scheduledTime);
    if (Number.isNaN(scheduledDate.getTime())) {
      toast({
        title: "Invalid Schedule",
        description: "Choose a valid date and time.",
        variant: "destructive",
      });
      return;
    }
    if (scheduledDate.getTime() < Date.now() + 60_000) {
      toast({
        title: "Schedule Time Is Too Soon",
        description: "Choose a time at least one minute in the future.",
        variant: "destructive",
      });
      return;
    }
    schedulePostMutation.mutate({
      content: postContent,
      platforms: selectedPlatforms,
      scheduledAt: scheduledDate.toISOString(),
      mediaUrls: deliveryMediaUrl ? [deliveryMediaUrl] : [],
      mediaType: deliveryMediaUrl
        ? regularContentFormat === "video" ? "video"
          : regularContentFormat === "image" ? "image"
            : regularContentFormat === "audio" ? "audio"
              : uploadedMedia?.type.startsWith("video/") ? "video"
                : uploadedMedia?.type.startsWith("audio/") ? "audio" : "image"
        : undefined,
    });
  };

  const submitUrlGeneration = (payload: {
    url: string;
    platforms: string[];
    targetAudience: string;
    format: string;
    tone: string;
    requestId: string;
  }) => {
    if (urlGenInFlightRef.current || isRestoringUrlJob) return;
    urlGenInFlightRef.current = true;
    lastFailedUrlRequestRef.current = payload;
    setIsGeneratingFromUrl(true);
    setUrlGenerationError(null);
    const format = payload.format || "text";
    const steps =
      format === "text"
        ? ["Read URL and draft platform copy", "Save generated content"]
        : [
            "Read URL and draft platform copy",
            `Render ${format}`,
            "Save generated assets",
          ];
    setUrlGenerationProgress({
      format,
      steps,
      currentStep: 0,
      platforms: payload.platforms.map(
        (id) => findSocialPlatform(id)?.name || id,
      ),
      status: "running",
      platformProgress:
        format === "text"
          ? undefined
          : pendingUrlPlatformProgress(payload.platforms),
    });
    setUrlGeneratedContent([]);
    generateFromUrlMutation.mutate(payload);
  };

  const handleGenerateFromUrl = () => {
    if (urlGenInFlightRef.current || isRestoringUrlJob) return;
    if (!contentUrl.trim()) {
      toast({
        title: "URL Required",
        description: "Please enter a URL to generate content from.",
        variant: "destructive",
      });
      return;
    }
    if (selectedPlatforms.length === 0) {
      toast({
        title: "Select Platforms",
        description: "Please select at least one platform.",
        variant: "destructive",
      });
      return;
    }
    submitUrlGeneration({
      url: contentUrl,
      platforms: selectedPlatforms,
      targetAudience: targetAudience,
      format: contentFormat,
      tone: selectedTone,
      requestId: crypto.randomUUID(),
    });
  };

  const handleDownloadContent = (
    platform: string,
    content: string,
    hashtags?: string[],
    mediaUrl?: string,
    format?: string,
  ) => {
    const platformName =
      findSocialPlatform(platform)?.name || platform;
    const currentFormat = format || contentFormat;

    if (currentFormat === "text") {
      let textContent = `Platform: ${platformName}\n\n${content}`;

      if (hashtags && hashtags.length > 0) {
        textContent += `\n\nHashtags:\n${hashtags.join(" ")}`;
      }

      const blob = new Blob([textContent], { type: "text/plain" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${platform}-content.txt`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } else if (mediaUrl) {
      const a = document.createElement("a");
      a.href = mediaUrl;
      const extension =
        currentFormat === "image"
          ? "png"
          : currentFormat === "audio"
            ? "mp3"
            : "mp4";
      a.download = `${platform}-${currentFormat}.${extension}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } else {
      toast({
        title: "Download Failed",
        description: "Media URL not available",
        variant: "destructive",
      });
      return;
    }

    toast({
      title: "Downloaded!",
      description: `${platformName} ${currentFormat} content saved to file`,
    });
  };

  const handleDownloadAllContent = () => {
    if (urlGeneratedContent.length === 0) return;

    let allContent = `Social Media Content Generated from: ${contentUrl}\n`;
    if (targetAudience) {
      allContent += `Target Audience: ${targetAudience}\n`;
    }
    allContent += `\n${"=".repeat(60)}\n\n`;

    urlGeneratedContent.forEach((item, index) => {
      const platformName =
        findSocialPlatform(item.platform)?.name ||
        item.platform;
      allContent += `Platform ${index + 1}: ${platformName}\n`;
      allContent += `${"-".repeat(60)}\n`;
      allContent += `${item.content}\n`;

      if (item.hashtags && item.hashtags.length > 0) {
        allContent += `\nHashtags: ${item.hashtags.join(" ")}\n`;
      }

      allContent += `\n${"=".repeat(60)}\n\n`;
    });

    const blob = new Blob([allContent], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "social-media-content-all.txt";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    toast({
      title: "Downloaded!",
      description: `All content saved to file`,
    });
  };

  const handleEditPost = (postId: string) => {
    const post = posts.find((p: SocialPost) => p.id === postId);
    if (post) {
      if (post.status !== "draft") {
        toast({
          title: "Queued Posts Cannot Be Edited",
          description: "Delete the queued post before creating a replacement. Opening it in the composer would create a duplicate.",
          variant: "destructive",
        });
        return;
      }
      setEditingCalendarPost(post);
      setScheduleDialogOpen(true);
      setActiveTab("calendar");
    }
  };

  const handleAddTrend = (tag: string) => {
    setPostContent((prev) => prev + ` #${tag}`);
    setActiveTab("create");
    toast({
      title: "Hashtag Added",
      description: `#${tag} added to your post`,
    });
  };

  const handleAIAction = (action: string) => {
    toast({
      title: "Manual Review Required",
      description: `Recommendation: ${action}. No automated action has been performed.`,
    });
  };

  // ── Calendar batch-selection helpers ─────────────────────────────────────
  const calendarPostList: CalendarPost[] = Array.isArray(calendarPosts)
    ? calendarPosts
    : (calendarPosts as { posts: CalendarPost[] })?.posts || [];

  const toggleCalendarPostSelect = (id: string) => {
    setSelectedCalendarPostIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllCalendarPosts = () => {
    if (selectedCalendarPostIds.size === calendarPostList.length) {
      setSelectedCalendarPostIds(new Set());
    } else {
      setSelectedCalendarPostIds(new Set(calendarPostList.map((p) => p.id)));
    }
  };

  const handleBatchUpdate = (updates: BatchUpdate) => {
    const postIds = Array.from(selectedCalendarPostIds);
    if (postIds.length === 0) return;
    batchUpdateCalendarMutation.mutate({ postIds, updates });
  };

  const handleBatchDelete = () => {
    const postIds = Array.from(selectedCalendarPostIds);
    if (postIds.length === 0) return;
    batchDeleteCalendarMutation.mutate(postIds);
  };

  const handleBatchPublish = () => {
    const postIds = Array.from(selectedCalendarPostIds);
    if (postIds.length === 0) return;
    batchPublishCalendarMutation.mutate(postIds);
  };

  // Calendar handlers
  const handleSchedulePost = async (data: SchedulePostData) => {
    if (editingCalendarPost) {
      await updateCalendarPostMutation.mutateAsync({
        postId: editingCalendarPost.id,
        data,
      });
    } else {
      await createCalendarPostMutation.mutateAsync(data);
    }
  };

  const handleScheduleDialogOpenChange = (open: boolean) => {
    setScheduleDialogOpen(open);
    if (!open) setEditingCalendarPost(null);
  };

  const handleDateClick = (date: Date, datePosts: CalendarPost[]) => {
    setSelectedDate(date);
    toast({
      title: "Posts on this date",
      description: `${datePosts.length} post(s) scheduled for ${date.toLocaleDateString()}`,
    });
  };

  const handleEditCalendarPost = (post: CalendarPost) => {
    setEditingCalendarPost(post);
    setScheduleDialogOpen(true);
  };

  const handleDeleteCalendarPost = (postId: string) => {
    setPendingDeleteCalendarPostId(postId);
  };

  const handlePublishCalendarPost = (postId: string) => {
    publishCalendarPostMutation.mutate(postId);
  };

  if (!user) return null;

  return (
    <AppLayout>
      {isLoading ? (
        <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-gray-900">
          <div className="flex flex-col items-center gap-4">
            <Loader2 className="w-8 h-8 animate-spin text-primary" />
            <p className="text-muted-foreground">Setting up your social hub…</p>
          </div>
        </div>
      ) : (
        <div className="max-w-7xl mx-auto space-y-8">
          {/* Header Section */}
          <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-xl p-8 border border-gray-200/60 dark:border-gray-700">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h1 className="text-4xl font-bold bg-gradient-to-r from-blue-600 to-purple-600 bg-clip-text text-transparent">
                  Social Media Management
                </h1>
                <p className="text-gray-600 dark:text-gray-300 mt-2 text-lg">
                  AI-Powered Content Creation &amp; Multi-Platform Publishing
                </p>
                <div className="flex flex-wrap items-center gap-2 mt-4">
                  <Badge
                    variant="outline"
                    className="border-blue-200 text-blue-700 bg-blue-50"
                  >
                    <Brain className="w-3 h-3 mr-1" />
                    AI Content Generation
                  </Badge>
                  <Badge
                    variant="outline"
                    className="border-purple-200 text-purple-700 bg-purple-50"
                  >
                    <Zap className="w-3 h-3 mr-1" />
                    Multi-Platform Publishing
                  </Badge>
                  <Badge
                    variant="outline"
                    className="border-green-200 text-green-700 bg-green-50"
                  >
                    <BarChart3 className="w-3 h-3 mr-1" />
                    Advanced Analytics
                  </Badge>
                </div>
              </div>
              <Button
                onClick={() => setActiveTab("create")}
                className="w-full shrink-0 bg-gradient-to-r from-blue-600 to-purple-600 hover:from-blue-700 hover:to-purple-700 sm:w-auto"
              >
                <Wand2 className="w-4 h-4 mr-2" />
                Create Content
              </Button>
            </div>
          </div>

          {/* OAuth/Action Outcome Display */}
          {outcome && (
            <SocialOutcomeHandler
              outcome={outcome}
              onDismiss={clearOutcome}
              showInline={false}
              autoHide={outcome.status === "success"}
              autoHideDelay={6000}
            />
          )}

          {/* Platform Connection Status */}
          <Card className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 shadow-lg">
            <CardHeader>
              <CardTitle className="flex items-center">
                <Globe className="w-5 h-5 mr-2" />
                Platform Connections
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-8 gap-4">
                {platforms.map((platform) => {
                  const IconComponent = platform.icon;
                  return (
                    <div
                      key={platform.id}
                      className={`p-4 rounded-lg border-2 transition-all duration-200 ${
                        platform.isConnected
                          ? "border-green-200 bg-green-50 dark:border-green-800 dark:bg-green-900/20"
                          : "border-gray-200 bg-gray-50 dark:border-gray-700 dark:bg-gray-800 hover:border-blue-200 hover:bg-blue-50 cursor-pointer"
                      }`}
                      onClick={() =>
                        !platform.isConnected &&
                        handleConnectPlatform(platform.id)
                      }
                      data-testid={
                        platform.isConnected
                          ? `button-disconnect-${platform.id}`
                          : `button-connect-${platform.id}`
                      }
                    >
                      <div className="text-center">
                        <div
                          className="w-12 h-12 mx-auto mb-2 rounded-full flex items-center justify-center"
                          style={{ backgroundColor: platform.color + "20" }}
                        >
                          <IconComponent
                            className="w-6 h-6"
                            style={{ color: platform.color }}
                          />
                        </div>
                        <p className="text-sm font-medium text-gray-900 dark:text-white">
                          {platform.name}
                        </p>
                        <div className="mt-2">
                          {platform.isConnected ? (
                            <div className="flex flex-col items-center gap-1.5">
                              <Badge
                                variant="default"
                                className="bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200"
                                data-testid={`badge-status-${platform.id}`}
                              >
                                <CheckCircle className="w-3 h-3 mr-1" />
                                Connected
                              </Badge>
                              {platform.needsReconnect && (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  disabled={connectingPlatform === platform.id}
                                  className="h-6 px-2 text-xs text-amber-600 border-amber-300 hover:bg-amber-50"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleConnectPlatform(platform.id);
                                  }}
                                >
                                  {connectingPlatform === platform.id
                                    ? "Reconnecting..."
                                    : "Reconnect"}
                                </Button>
                              )}
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={disconnectingPlatform === platform.id}
                                className="h-6 px-2 text-xs text-red-500 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-900/20"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleDisconnectPlatform(platform.id);
                                }}
                              >
                                <XCircle className="w-3 h-3 mr-1" />
                                {disconnectingPlatform === platform.id
                                  ? "Disconnecting..."
                                  : "Disconnect"}
                              </Button>
                            </div>
                          ) : (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={connectingPlatform === platform.id}
                              className="h-7 px-3 text-xs rounded-full"
                              data-testid={`badge-status-${platform.id}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleConnectPlatform(platform.id);
                              }}
                            >
                              {connectingPlatform === platform.id
                                ? "Connecting..."
                                : "Connect"}
                            </Button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </CardContent>
          </Card>

          {/* Main Interface */}
          <Tabs
            value={activeTab}
            onValueChange={setActiveTab}
            className="space-y-6"
          >
            <TabsList className="flex flex-wrap gap-1 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 p-1 h-auto">
              <TabsTrigger
                value="overview"
                className="data-[state=active]:bg-blue-600 data-[state=active]:text-white text-xs px-2 py-1.5"
              >
                Overview
              </TabsTrigger>
              <TabsTrigger
                value="inbox"
                className="data-[state=active]:bg-blue-600 data-[state=active]:text-white text-xs px-2 py-1.5"
              >
                <MessageSquare className="w-3 h-3 mr-1 inline" />
                Inbox
              </TabsTrigger>
              <TabsTrigger
                value="create"
                className="data-[state=active]:bg-blue-600 data-[state=active]:text-white text-xs px-2 py-1.5"
              >
                Create
              </TabsTrigger>
              <TabsTrigger
                value="calendar"
                className="data-[state=active]:bg-blue-600 data-[state=active]:text-white text-xs px-2 py-1.5"
              >
                <Calendar className="w-3 h-3 mr-1 inline" />
                Calendar
              </TabsTrigger>
              <TabsTrigger
                value="schedule"
                className="data-[state=active]:bg-blue-600 data-[state=active]:text-white text-xs px-2 py-1.5"
              >
                Schedule
              </TabsTrigger>
              <TabsTrigger
                value="listening"
                className="data-[state=active]:bg-blue-600 data-[state=active]:text-white text-xs px-2 py-1.5"
              >
                <Eye className="w-3 h-3 mr-1 inline" />
                Listening
              </TabsTrigger>
              <TabsTrigger
                value="competitors"
                className="data-[state=active]:bg-blue-600 data-[state=active]:text-white text-xs px-2 py-1.5"
              >
                <Users className="w-3 h-3 mr-1 inline" />
                Competitors
              </TabsTrigger>
              <TabsTrigger
                value="analytics"
                className="data-[state=active]:bg-blue-600 data-[state=active]:text-white text-xs px-2 py-1.5"
              >
                Analytics
              </TabsTrigger>
              <TabsTrigger
                value="ai-insights"
                className="data-[state=active]:bg-blue-600 data-[state=active]:text-white text-xs px-2 py-1.5"
              >
                AI Insights
              </TabsTrigger>
              <TabsTrigger
                value="autopilot"
                className="data-[state=active]:bg-blue-600 data-[state=active]:text-white text-xs px-2 py-1.5"
              >
                <Bot className="w-3 h-3 mr-1 inline" />
                Autopilot
              </TabsTrigger>
              <TabsTrigger
                value="press-kit"
                className="data-[state=active]:bg-blue-600 data-[state=active]:text-white text-xs px-2 py-1.5"
              >
                <FileImage className="w-3 h-3 mr-1 inline" />
                Press Kit
              </TabsTrigger>
              <TabsTrigger
                value="radio-pitching"
                className="data-[state=active]:bg-blue-600 data-[state=active]:text-white text-xs px-2 py-1.5"
              >
                <Radio className="w-3 h-3 mr-1 inline" />
                Radio &amp; Press
              </TabsTrigger>
              <TabsTrigger
                value="fan-campaigns"
                className="data-[state=active]:bg-blue-600 data-[state=active]:text-white text-xs px-2 py-1.5"
              >
                <Mail className="w-3 h-3 mr-1 inline" />
                Fan Campaigns
              </TabsTrigger>
            </TabsList>

            {/* Unified Inbox Tab */}
            <TabsContent value="inbox" className="space-y-6">
              <UnifiedInbox />
            </TabsContent>

            {/* Social Listening Tab */}
            <TabsContent value="listening" className="space-y-6">
              <SocialListening />
            </TabsContent>

            {/* Competitor Benchmarking Tab */}
            <TabsContent value="competitors" className="space-y-6">
              <CompetitorBenchmarking />
            </TabsContent>

            {/* Create Tab */}
            <TabsContent value="create" className="space-y-6">
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                {/* Content Creation */}
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center">
                      <Edit className="w-5 h-5 mr-2" />
                      Create Post
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <div>
                      <Label>Select Platforms</Label>
                      {platformsLoading ? (
                        <div className="flex items-center justify-center py-4 mt-2">
                          <RefreshCw className="w-4 h-4 animate-spin" />
                          <span className="ml-2 text-sm text-muted-foreground">
                            Loading platforms...
                          </span>
                        </div>
                      ) : platforms.filter((p) => p.isConnected).length > 0 ? (
                        <div className="grid grid-cols-2 gap-2 mt-2">
                          {platforms
                            .filter((p) => p.isConnected)
                            .map((platform) => {
                              const IconComponent = platform.icon;
                              return (
                                <div
                                  key={platform.id}
                                  className={`p-3 rounded-lg border cursor-pointer transition-all ${
                                    selectedPlatforms.includes(platform.id)
                                      ? "border-blue-500 bg-blue-50 dark:bg-blue-900/20"
                                      : "border-gray-200 hover:border-gray-300"
                                  }`}
                                  onClick={() => {
                                    if (
                                      selectedPlatforms.includes(platform.id)
                                    ) {
                                      setSelectedPlatforms(
                                        selectedPlatforms.filter(
                                          (id) => id !== platform.id,
                                        ),
                                      );
                                    } else {
                                      setSelectedPlatforms([
                                        ...selectedPlatforms,
                                        platform.id,
                                      ]);
                                    }
                                  }}
                                  data-testid={`create-platform-select-${platform.id}`}
                                >
                                  <div className="flex items-center space-x-2">
                                    <IconComponent
                                      className="w-4 h-4"
                                      style={{ color: platform.color }}
                                    />
                                    <span className="text-sm font-medium">
                                      {platform.name}
                                    </span>
                                  </div>
                                </div>
                              );
                            })}
                        </div>
                      ) : (
                        <div className="text-center py-6 mt-2 border rounded-lg">
                          <Globe className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
                          <p className="text-muted-foreground mb-4">
                            No platforms connected
                          </p>
                          <Button
                            onClick={() => setActiveTab("overview")}
                            data-testid="button-connect-platforms"
                          >
                            <Plus className="w-4 h-4 mr-2" />
                            Connect Platforms
                          </Button>
                        </div>
                      )}
                    </div>

                    <div>
                      <Label>Content Tone</Label>
                      <Select
                        value={selectedTone}
                        onValueChange={setSelectedTone}
                      >
                        <SelectTrigger data-testid="select-post-tone">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="professional">
                            Professional
                          </SelectItem>
                          <SelectItem value="casual">Casual</SelectItem>
                          <SelectItem value="funny">Funny</SelectItem>
                          <SelectItem value="inspirational">
                            Inspirational
                          </SelectItem>
                          <SelectItem value="promotional">
                            Promotional
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    <div>
                      <Label>Content Format</Label>
                      <Select
                        value={regularContentFormat}
                        disabled={isGeneratingContent}
                        onValueChange={(value) => {
                          setManualGenerationProgress(null);
                          setRegularContentFormat(value);
                          if (value !== "video") {
                            setGeneratedVideoUrl(null);
                            setGeneratedVideoPosterUrl(undefined);
                          }
                          if (value !== "image") setGeneratedImageUrl(null);
                        }}
                      >
                        <SelectTrigger data-testid="select-regular-content-format">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="text">Text Content</SelectItem>
                          <SelectItem value="image">Image</SelectItem>
                          <SelectItem value="audio">Audio</SelectItem>
                          <SelectItem value="video">Video</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="grid grid-cols-3 gap-2">
                      <div>
                        <Label className="text-xs">Hashtag Strategy</Label>
                        <Select
                          value={hashtagStrategy}
                          onValueChange={setHashtagStrategy}
                        >
                          <SelectTrigger data-testid="select-hashtag-strategy">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="balanced">Balanced</SelectItem>
                            <SelectItem value="niche">Niche</SelectItem>
                            <SelectItem value="trending">Trending</SelectItem>
                            <SelectItem value="branded">Branded</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div>
                        <Label className="text-xs">Caption Length</Label>
                        <Select
                          value={captionLength}
                          onValueChange={setCaptionLength}
                        >
                          <SelectTrigger data-testid="select-caption-length">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="short">Short</SelectItem>
                            <SelectItem value="optimal">Optimal</SelectItem>
                            <SelectItem value="long">Long</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div>
                        <Label className="text-xs">CTA Strength</Label>
                        <Select value={ctaStrength} onValueChange={setCtaStrength}>
                          <SelectTrigger data-testid="select-cta-strength">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="low">Low</SelectItem>
                            <SelectItem value="medium">Medium</SelectItem>
                            <SelectItem value="high">High</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>

                    {regularContentFormat === "video" ? (
                      <>
                        <ServerVideoGenerator
                          platform={selectedPlatforms[0] || "tiktok"}
                          topic={postContent || ""}
                          tone={selectedTone}
                          goal="growth"
                          artistName={userDisplayName || user?.username || ""}
                          onVideoGenerated={(
                            url: string,
                            posterUrl?: string,
                          ) => {
                            setGeneratedVideoUrl(url);
                            setGeneratedVideoPosterUrl(posterUrl);
                            setMediaPreviewUrl(url);
                          }}
                          onImportToStudio={(url: string) => {
                            sessionStorage.setItem(
                              "mb-pending-import-video",
                              url,
                            );
                            navigate("/studio");
                          }}
                        />

                        {generatedVideoUrl && (
                          <Button
                            onClick={handleSchedulePostFromTab}
                            disabled={selectedPlatforms.length === 0 || schedulePostMutation.isPending}
                            className="w-full"
                            data-testid="button-schedule-video-post"
                          >
                            <Calendar className="w-4 h-4 mr-2" />
                            Schedule Video Post
                          </Button>
                        )}
                      </>
                    ) : regularContentFormat === "image" ? (
                      <>
                        <div>
                          <Label>Topic / Image Description</Label>
                          <Textarea
                            value={postContent}
                            onChange={(e) => setPostContent(e.target.value)}
                            placeholder="Describe the image you want to generate (e.g., 'New single release promo', 'Behind the scenes studio shot')"
                            rows={3}
                            data-testid="textarea-image-topic"
                          />
                        </div>

                        <AIImageGenerator
                          platform={toImageGeneratorPlatform(
                            selectedPlatforms[0] || "instagram",
                          )}
                          topic={postContent || ""}
                          tone={toImageGeneratorTone(selectedTone)}
                          goal="growth"
                          artistName={userDisplayName || user?.username || ""}
                          endpoint="/api/social/generate-image"
                          restoredImage={restoredGeneratedImage}
                          onRestoredImageUnavailable={() => {
                            setRestoredGeneratedImage(null);
                            setGeneratedImageUrl((current) =>
                              current === restoredGeneratedImage?.url
                                ? null
                                : current,
                            );
                            setMediaPreviewUrl((current) =>
                              current === restoredGeneratedImage?.url
                                ? null
                                : current,
                            );
                            setRegularContentFormat((current) =>
                              current === "image" ? "text" : current,
                            );
                          }}
                          onImageGenerated={(url) => {
                            setRestoredGeneratedImage(null);
                            setGeneratedImageUrl(url);
                            setMediaPreviewUrl(url);
                          }}
                        />

                        {generatedImageUrl && (
                          <Button
                            onClick={handleSchedulePostFromTab}
                            disabled={selectedPlatforms.length === 0 || schedulePostMutation.isPending}
                            className="w-full"
                            data-testid="button-schedule-image-post"
                          >
                            <Calendar className="w-4 h-4 mr-2" />
                            Schedule Image Post
                          </Button>
                        )}
                      </>
                    ) : (
                      <>
                        <div>
                          <Label>Post Content</Label>
                          <Textarea
                            value={postContent}
                            onChange={(e) => setPostContent(e.target.value)}
                            placeholder="Write your post content here... AI will optimize it for each platform."
                            rows={6}
                            data-testid="textarea-post-content"
                          />
                        </div>

                        <div>
                          <Label>Upload Media (Optional)</Label>
                          <input
                            ref={fileInputRef}
                            type="file"
                            accept="image/*,video/*,audio/*"
                            className="hidden"
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              if (file) {
                                setUploadedMedia(file);
                                setUploadedMediaUrl(null);
                                if (mediaPreviewUrl?.startsWith("blob:")) URL.revokeObjectURL(mediaPreviewUrl);
                                const previewUrl = URL.createObjectURL(file);
                                setMediaPreviewUrl(previewUrl);
                                uploadMediaMutation.mutate(file);
                              }
                            }}
                            data-testid="input-upload-media"
                          />
                          <div className="flex items-center space-x-2">
                            <Button
                              type="button"
                              variant="outline"
                              onClick={() => fileInputRef.current?.click()}
                              disabled={uploadMediaMutation.isPending}
                              data-testid="button-upload-media"
                            >
                              <Upload className="w-4 h-4 mr-2" />
                              {uploadMediaMutation.isPending
                                ? "Uploading..."
                                : "Upload Image/Video"}
                            </Button>
                            {uploadedMedia && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={uploadMediaMutation.isPending}
                                onClick={() => {
                                  setUploadedMedia(null);
                                  setUploadedMediaUrl(null);
                                  if (mediaPreviewUrl?.startsWith("blob:")) URL.revokeObjectURL(mediaPreviewUrl);
                                  setMediaPreviewUrl(null);
                                  if (fileInputRef.current) {
                                    fileInputRef.current.value = "";
                                  }
                                }}
                                data-testid="button-remove-media"
                              >
                                <X className="w-4 h-4 mr-1" />
                                Remove
                              </Button>
                            )}
                          </div>
                          {mediaPreviewUrl && (
                            <div className="mt-2 relative">
                              {uploadedMedia?.type.startsWith("image/") ||
                              mediaPreviewUrl === generatedImageUrl ? (
                                <img
                                  src={mediaPreviewUrl}
                                  alt="Preview"
                                  className="max-h-40 rounded-lg"
                                />
                              ) : uploadedMedia?.type.startsWith("audio/") ||
                                mediaPreviewUrl === generatedAudioUrl ||
                                regularContentFormat === "audio" ? (
                                <audio
                                  controls
                                  src={mediaPreviewUrl}
                                  className="w-full"
                                />
                              ) : (
                                <VideoPlayer
                                  src={mediaPreviewUrl}
                                  poster={
                                    mediaPreviewUrl === generatedVideoUrl
                                      ? generatedVideoPosterUrl
                                      : undefined
                                  }
                                  className="max-h-40 rounded-lg"
                                />
                              )}
                            </div>
                          )}
                        </div>

                        <div className="flex space-x-2">
                          <Button
                            onClick={handleGenerateContent}
                            disabled={isGeneratingContent}
                            className="flex-1"
                            data-testid="button-generate-content"
                          >
                            {isGeneratingContent ? (
                              <>
                                <RefreshCw className="w-4 h-4 mr-2 animate-spin" />
                                {regularContentFormat === "audio"
                                  ? "Creating audio clip..."
                                  : regularContentFormat === "video"
                                    ? "Building video..."
                                    : regularContentFormat === "image"
                                      ? "Generating image..."
                                      : "Generating..."}
                              </>
                            ) : (
                              <>
                                <Wand2 className="w-4 h-4 mr-2" />
                                Generate with AI
                              </>
                            )}
                          </Button>
                          <Button
                            onClick={handleSchedulePostFromTab}
                            disabled={
                              schedulePostMutation.isPending ||
                              uploadMediaMutation.isPending ||
                              !postContent.trim() ||
                              selectedPlatforms.length === 0
                            }
                            variant="outline"
                            data-testid="button-schedule-post"
                          >
                            <Calendar className="w-4 h-4 mr-2" />
                            Schedule
                          </Button>
                        </div>
                        <ContentGenerationProgress
                          state={manualGenerationProgress}
                          testId="manual-generation-progress"
                        />
                        {regularContentFormat === "text" && (
                          <Button
                            variant="secondary"
                            className="w-full"
                            onClick={() => generateEnhancedDraftMutation.mutate()}
                            disabled={
                              selectedPlatforms.length === 0 ||
                              generateEnhancedDraftMutation.isPending
                            }
                            data-testid="button-generate-optimized-draft"
                          >
                            {generateEnhancedDraftMutation.isPending ? (
                              <>
                                <RefreshCw className="w-4 h-4 mr-2 animate-spin" />
                                Optimizing draft...
                              </>
                            ) : (
                              <>
                                <Sparkles className="w-4 h-4 mr-2" />
                                Generate optimized draft
                              </>
                            )}
                          </Button>
                        )}
                      </>
                    )}
                  </CardContent>
                </Card>

                {/* AI Generated Results */}
                {urlGeneratedContent.length > 0 ? (
                  <Card>
                    <CardHeader>
                      <CardTitle className="flex items-center justify-between">
                        <div className="flex items-center">
                          <Sparkles className="w-5 h-5 mr-2 text-purple-500" />
                          AI Generated Content
                        </div>
                        <div className="flex items-center gap-2">
                          {urlGeneratedContent[0]?.source && (
                            <Badge
                              variant={
                                urlGeneratedContent[0].source ===
                                "python_ai_model"
                                  ? "default"
                                  : "secondary"
                              }
                              className="text-xs"
                            >
                              {urlGeneratedContent[0].source ===
                              "python_ai_model"
                                ? "AI Model"
                                : "Smart Template"}
                            </Badge>
                          )}
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={handleDownloadAllContent}
                          >
                            <Download className="w-4 h-4 mr-1" />
                            Download All
                          </Button>
                        </div>
                      </CardTitle>
                    </CardHeader>
                    <CardContent>
                      <div className="space-y-4 max-h-[500px] overflow-y-auto">
                        {urlGeneratedContent.map((item, index) => {
                          const platform = findSocialPlatform(item.platform);
                          const IconComponent = platform?.icon;
                          const hasStructured =
                            item.hook || item.body || item.cta;
                          const itemKey = `${item.platform}-${(item.extractedTitle || item.content || "").slice(0, 20)}-${index}`;
                          return (
                            <div
                              key={itemKey}
                              className="p-4 border rounded-lg bg-gray-50 dark:bg-gray-800 space-y-3"
                            >
                              <div className="flex items-center justify-between">
                                <div className="flex items-center space-x-2">
                                  {IconComponent && (
                                    <IconComponent
                                      className="w-4 h-4"
                                      style={{ color: platform?.color }}
                                    />
                                  )}
                                  <span className="font-medium">
                                    {platform?.name || item.platform}
                                  </span>
                                  {item.optimalPostTime && (
                                    <span className="text-xs text-muted-foreground">
                                      Best time: {item.optimalPostTime}
                                    </span>
                                  )}
                                </div>
                                <div className="flex space-x-1">
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => {
                                      const text = hasStructured
                                        ? [item.hook, item.body, item.cta]
                                            .filter(Boolean)
                                            .join("\n\n")
                                        : item.content;
                                      navigator.clipboard.writeText(text);
                                      toast({
                                        title: "Copied!",
                                        description:
                                          "Content copied to clipboard",
                                      });
                                    }}
                                  >
                                    <Copy className="w-4 h-4" />
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => {
                                      setPostContent(
                                        hasStructured
                                          ? [item.hook, item.body, item.cta]
                                              .filter(Boolean)
                                              .join("\n\n")
                                          : item.content,
                                      );
                                      toast({
                                        title: "Applied!",
                                        description:
                                          "Content added to post editor",
                                      });
                                    }}
                                  >
                                    <ArrowRight className="w-4 h-4" />
                                  </Button>
                                  {item.generationJobId && item.generationItemId && (
                                    <>
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        aria-label={`Regenerate ${platform?.name || item.platform} content`}
                                        data-testid={`button-regenerate-generated-${item.generationItemId}`}
                                        disabled={regenerateGeneratedContentMutation.isPending}
                                        onClick={() => regenerateGeneratedContentMutation.mutate(item)}
                                      >
                                        <RefreshCw className={`w-4 h-4 ${regeneratingGeneratedItemId === item.generationItemId ? "animate-spin" : ""}`} />
                                      </Button>
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        aria-label={`Delete generated ${platform?.name || item.platform} result`}
                                        data-testid={`button-delete-generated-${item.generationItemId}`}
                                        disabled={deleteGeneratedContentMutation.isPending}
                                        onClick={() => setPendingDeleteGeneratedItem(item)}
                                      >
                                        <Trash2 className="w-4 h-4 text-destructive" />
                                      </Button>
                                    </>
                                  )}
                                </div>
                              </div>

                              {item.format === "image" && item.mediaUrl && (
                                <div className="mb-2">
                                  <img
                                    src={item.mediaUrl}
                                    alt="Generated image"
                                    className="max-w-full h-auto rounded-lg border"
                                  />
                                </div>
                              )}
                              {item.format === "audio" && item.mediaUrl && (
                                <div className="mb-2">
                                  <audio controls className="w-full">
                                    <source
                                      src={item.mediaUrl}
                                      type="audio/mpeg"
                                    />
                                    Your browser does not support the audio
                                    element.
                                  </audio>
                                  <div className="flex justify-between items-center mt-1">
                                    <span className="text-xs text-muted-foreground">
                                      AI-generated audio clip
                                    </span>
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      className="h-7 px-2 text-xs"
                                      asChild
                                    >
                                      <a href={item.mediaUrl} download>
                                        <Download className="h-3 w-3 mr-1" />
                                        Download
                                      </a>
                                    </Button>
                                  </div>
                                </div>
                              )}
                              {item.format === "audio" && !item.mediaUrl && (
                                <div className="mb-2 rounded-lg border border-amber-200 bg-amber-50 dark:bg-amber-900/20 dark:border-amber-800 p-3">
                                  <div className="flex items-center gap-2 mb-1">
                                    <AlertTriangle className="h-4 w-4 text-amber-500" />
                                    <span className="text-sm font-medium text-amber-700 dark:text-amber-400">
                                      Audio clip not ready
                                    </span>
                                  </div>
                                  <p className="text-xs text-muted-foreground mb-2">
                                    The audio file didn't finish generating.
                                    Switch to "Audio" format and regenerate to
                                    get your clip.
                                  </p>
                                </div>
                              )}
                              {item.format === "video" && item.mediaUrl && (
                                <div className="mb-2">
                                  <VideoPlayer
                                    src={item.mediaUrl}
                                    poster={item.posterUrl}
                                    className="max-w-full h-auto rounded-lg border"
                                  />
                                  <div className="flex justify-between items-center mt-1">
                                    <span className="text-xs text-muted-foreground">
                                      AI-generated video clip
                                    </span>
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      className="h-7 px-2 text-xs"
                                      asChild
                                    >
                                      <a
                                        href={item.mediaUrl}
                                        download={`maxbooster-video-${item.platform || "clip"}.mp4`}
                                      >
                                        <Download className="h-3 w-3 mr-1" />
                                        Download
                                      </a>
                                    </Button>
                                  </div>
                                </div>
                              )}

                              {hasStructured ? (
                                <div className="space-y-2">
                                  {item.hook && (
                                    <div className="p-3 rounded-md bg-purple-50 dark:bg-purple-900/20 border border-purple-200 dark:border-purple-800">
                                      <p className="text-xs font-semibold text-purple-600 dark:text-purple-400 mb-1">
                                        HOOK
                                      </p>
                                      <p className="text-sm">{item.hook}</p>
                                    </div>
                                  )}
                                  {item.body && (
                                    <div className="p-3 rounded-md bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800">
                                      <p className="text-xs font-semibold text-blue-600 dark:text-blue-400 mb-1">
                                        BODY
                                      </p>
                                      <p className="text-sm">{item.body}</p>
                                    </div>
                                  )}
                                  {item.cta && (
                                    <div className="p-3 rounded-md bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800">
                                      <p className="text-xs font-semibold text-green-600 dark:text-green-400 mb-1">
                                        CALL TO ACTION
                                      </p>
                                      <p className="text-sm">{item.cta}</p>
                                    </div>
                                  )}
                                </div>
                              ) : item.content ? (
                                <p className="text-sm text-gray-600 dark:text-gray-300 whitespace-pre-wrap">
                                  {item.content}
                                </p>
                              ) : null}

                              {item.hashtags && item.hashtags.length > 0 && (
                                <div className="flex flex-wrap gap-1">
                                  {item.hashtags.map(
                                    (tag: string, i: number) => (
                                      <Badge
                                        key={i}
                                        variant="outline"
                                        className="text-xs cursor-pointer hover:bg-blue-100"
                                        onClick={() => {
                                          navigator.clipboard.writeText(tag);
                                          toast({
                                            title: "Copied!",
                                            description: `${tag} copied`,
                                          });
                                        }}
                                      >
                                        {tag}
                                      </Badge>
                                    ),
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </CardContent>
                  </Card>
                ) : (
                  <Card>
                    <CardHeader>
                      <CardTitle className="flex items-center">
                        <Brain className="w-5 h-5 mr-2" />
                        AI Content Suggestions
                      </CardTitle>
                    </CardHeader>
                    <CardContent>
                      <div className="space-y-4">
                        <div className="p-4 bg-blue-50 dark:bg-blue-900/20 rounded-lg">
                          <h4 className="font-medium text-blue-900 dark:text-blue-100 mb-2">
                            Trending Topics
                          </h4>
                          <div className="flex flex-wrap gap-2">
                            {[
                              "#NewMusic",
                              "#MusicProduction",
                              "#ArtistLife",
                              "#StudioSession",
                              "#BehindTheScenes",
                            ].map((tag) => (
                              <Badge
                                key={tag}
                                variant="outline"
                                className="cursor-pointer hover:bg-blue-100"
                              >
                                {tag}
                              </Badge>
                            ))}
                          </div>
                        </div>

                        <div className="p-4 bg-green-50 dark:bg-green-900/20 rounded-lg">
                          <h4 className="font-medium text-green-900 dark:text-green-100 mb-2">
                            Optimal Posting Times
                          </h4>
                          <div className="space-y-2 text-sm">
                            <div className="flex justify-between">
                              <span>Instagram:</span>
                              <span className="font-medium">6-9 PM</span>
                            </div>
                            <div className="flex justify-between">
                              <span>Twitter:</span>
                              <span className="font-medium">12-3 PM</span>
                            </div>
                            <div className="flex justify-between">
                              <span>Facebook:</span>
                              <span className="font-medium">1-3 PM</span>
                            </div>
                            <div className="flex justify-between">
                              <span>TikTok:</span>
                              <span className="font-medium">6-10 PM</span>
                            </div>
                          </div>
                        </div>

                        <div className="p-4 bg-purple-50 dark:bg-purple-900/20 rounded-lg">
                          <h4 className="font-medium text-purple-900 dark:text-purple-100 mb-2">
                            Engagement Tips
                          </h4>
                          <ul className="text-sm space-y-1">
                            <li>• Use 1-2 hashtags for maximum reach</li>
                            <li>• Post videos for 3x more engagement</li>
                            <li>• Ask questions to boost comments</li>
                            <li>• Share behind-the-scenes content</li>
                          </ul>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                )}
              </div>

              {/* URL-Based Content Generation */}
              <Card className="mt-6">
                <CardHeader>
                  <CardTitle className="flex items-center">
                    <Link className="w-5 h-5 mr-2" />
                    Generate Content from URL
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    <div className="space-y-4">
                      <div>
                        <Label>Content URL</Label>
                        <Input
                          value={contentUrl}
                          onChange={(e) => setContentUrl(e.target.value)}
                          placeholder="https://example.com/your-content"
                          data-testid="input-content-url"
                        />
                      </div>

                      <div>
                        <Label>Target Audience (Optional)</Label>
                        <Input
                          value={targetAudience}
                          onChange={(e) => setTargetAudience(e.target.value)}
                          placeholder="e.g., Music lovers, Gen Z, Hip-hop fans"
                          data-testid="input-target-audience"
                        />
                      </div>

                      <div>
                        <Label>Content Tone</Label>
                        <Select
                          value={selectedTone}
                          onValueChange={setSelectedTone}
                        >
                          <SelectTrigger data-testid="select-url-tone">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="professional">
                              Professional
                            </SelectItem>
                            <SelectItem value="casual">Casual</SelectItem>
                            <SelectItem value="funny">Funny</SelectItem>
                            <SelectItem value="inspirational">
                              Inspirational
                            </SelectItem>
                            <SelectItem value="promotional">
                              Promotional
                            </SelectItem>
                          </SelectContent>
                        </Select>
                      </div>

                      <div>
                        <Label>Content Format</Label>
                        <Select
                          value={contentFormat}
                          disabled={isGeneratingFromUrl}
                          onValueChange={(value) => {
                            setUrlGenerationProgress(null);
                            setContentFormat(value);
                          }}
                        >
                          <SelectTrigger data-testid="select-content-format">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="text">Text Content</SelectItem>
                            <SelectItem value="image">
                              Image / Graphics
                            </SelectItem>
                            <SelectItem value="audio">Audio / Voice</SelectItem>
                            <SelectItem value="video">Video / MP4</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="grid grid-cols-3 gap-2">
                        <div>
                          <Label className="text-xs">Hashtag Strategy</Label>
                          <Select
                            value={hashtagStrategy}
                            onValueChange={setHashtagStrategy}
                          >
                            <SelectTrigger data-testid="select-url-hashtag-strategy">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="balanced">Balanced</SelectItem>
                              <SelectItem value="niche">Niche</SelectItem>
                              <SelectItem value="trending">Trending</SelectItem>
                              <SelectItem value="branded">Branded</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div>
                          <Label className="text-xs">Caption Length</Label>
                          <Select
                            value={captionLength}
                            onValueChange={setCaptionLength}
                          >
                            <SelectTrigger data-testid="select-url-caption-length">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="short">Short</SelectItem>
                              <SelectItem value="optimal">Optimal</SelectItem>
                              <SelectItem value="long">Long</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div>
                          <Label className="text-xs">CTA Strength</Label>
                          <Select
                            value={ctaStrength}
                            onValueChange={setCtaStrength}
                          >
                            <SelectTrigger data-testid="select-url-cta-strength">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="low">Low</SelectItem>
                              <SelectItem value="medium">Medium</SelectItem>
                              <SelectItem value="high">High</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      </div>

                      <div>
                        <Label>Select Platforms</Label>
                        {platformsLoading ? (
                          <div className="flex items-center justify-center py-4 mt-2">
                            <RefreshCw className="w-4 h-4 animate-spin" />
                            <span className="ml-2 text-sm text-muted-foreground">
                              Loading platforms...
                            </span>
                          </div>
                        ) : platforms.filter((p) => p.isConnected).length >
                          0 ? (
                          <div className="grid grid-cols-2 gap-2 mt-2">
                            {platforms
                              .filter((p) => p.isConnected)
                              .map((platform) => {
                                const IconComponent = platform.icon;
                                return (
                                  <div
                                    key={platform.id}
                                    className={`p-3 rounded-lg border cursor-pointer transition-all ${
                                      selectedPlatforms.includes(platform.id)
                                        ? "border-blue-500 bg-blue-50 dark:bg-blue-900/20"
                                        : "border-gray-200 hover:border-gray-300"
                                    }`}
                                    onClick={() => {
                                      if (
                                        selectedPlatforms.includes(platform.id)
                                      ) {
                                        setSelectedPlatforms(
                                          selectedPlatforms.filter(
                                            (id) => id !== platform.id,
                                          ),
                                        );
                                      } else {
                                        setSelectedPlatforms([
                                          ...selectedPlatforms,
                                          platform.id,
                                        ]);
                                      }
                                    }}
                                    data-testid={`url-platform-select-${platform.id}`}
                                  >
                                    <div className="flex items-center space-x-2">
                                      <IconComponent
                                        className="w-4 h-4"
                                        style={{ color: platform.color }}
                                      />
                                      <span className="text-sm font-medium">
                                        {platform.name}
                                      </span>
                                    </div>
                                  </div>
                                );
                              })}
                          </div>
                        ) : (
                          <div className="text-center py-6 mt-2 border rounded-lg">
                            <Globe className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
                            <p className="text-muted-foreground mb-4">
                              No platforms connected
                            </p>
                            <Button
                              onClick={() => setActiveTab("overview")}
                              data-testid="button-connect-platforms-url"
                            >
                              <Plus className="w-4 h-4 mr-2" />
                              Connect Platforms
                            </Button>
                          </div>
                        )}
                      </div>

                      <Button
                        onClick={handleGenerateFromUrl}
                        disabled={
                          isGeneratingFromUrl ||
                          isRestoringUrlJob ||
                          !contentUrl.trim() ||
                          selectedPlatforms.length === 0
                        }
                        className="w-full bg-gradient-to-r from-purple-600 to-blue-600 hover:from-purple-700 hover:to-blue-700"
                        data-testid="button-generate-from-url"
                      >
                        {isRestoringUrlJob ? (
                          <>
                            <RefreshCw className="w-4 h-4 mr-2 animate-spin" />
                            Checking saved renders...
                          </>
                        ) : isGeneratingFromUrl ? (
                          <>
                            <RefreshCw className="w-4 h-4 mr-2 animate-spin" />
                            {contentFormat === "audio"
                              ? "Creating audio clip..."
                              : contentFormat === "video"
                                ? "Building video..."
                                : contentFormat === "image"
                                  ? "Generating image..."
                                  : "Analyzing URL..."}
                          </>
                        ) : (
                          <>
                            <Sparkles className="w-4 h-4 mr-2" />
                            Generate from URL
                          </>
                        )}
                      </Button>

                      <ContentGenerationProgress
                        state={urlGenerationProgress}
                        testId="url-generation-progress"
                        showStepProgress={urlGenerationProgress?.format === "text"}
                      />

                      {urlGenerationError && !isGeneratingFromUrl && (
                        <div
                          role="alert"
                          data-testid="url-generation-error"
                          className="rounded-lg border border-destructive/50 bg-destructive/10 p-3 flex items-center justify-between gap-3 text-sm text-destructive"
                        >
                          {!urlGenerationProgress && (
                            <span>{urlGenerationError}</span>
                          )}
                          {lastFailedUrlRequestRef.current && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              data-testid="button-retry-url-generation"
                              onClick={() => {
                                const retryReq =
                                  lastFailedUrlRequestRef.current;
                                if (retryReq) submitUrlGeneration(retryReq);
                              }}
                            >
                              Retry
                            </Button>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="space-y-4">
                      <div className="flex items-center justify-between">
                        <Label>Generated Content</Label>
                        {urlGeneratedContent.length > 0 && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={handleDownloadAllContent}
                            data-testid="button-download-all"
                          >
                            <Download className="w-4 h-4 mr-2" />
                            Download All
                          </Button>
                        )}
                      </div>
                      {urlGeneratedContent.length > 0 ? (
                        <div
                          className="space-y-3 max-h-96 overflow-y-auto"
                          data-testid="generated-content-display"
                        >
                          {urlGeneratedContent.map((item, index) => {
                            const platform = findSocialPlatform(item.platform);
                            const IconComponent = platform?.icon;
                            const itemKey = `${item.platform}-${(item.extractedTitle || item.content || "").slice(0, 20)}-${index}`;
                            return (
                              <div
                                key={itemKey}
                                className="p-4 border rounded-lg bg-gray-50 dark:bg-gray-800"
                              >
                                <div className="flex items-center justify-between mb-2">
                                  <div className="flex items-center space-x-2">
                                    {IconComponent && (
                                      <IconComponent
                                        className="w-4 h-4"
                                        style={{ color: platform?.color }}
                                      />
                                    )}
                                    <span className="font-medium">
                                      {platform?.name || item.platform}
                                    </span>
                                  </div>
                                  <div className="flex space-x-1">
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      onClick={() => {
                                        navigator.clipboard.writeText(
                                          item.content,
                                        );
                                        toast({
                                          title: "Copied!",
                                          description:
                                            "Content copied to clipboard",
                                        });
                                      }}
                                      data-testid={`button-copy-${item.platform}`}
                                    >
                                      <Copy className="w-4 h-4" />
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      onClick={() =>
                                        handleDownloadContent(
                                          item.platform,
                                          item.content,
                                          item.hashtags,
                                          item.mediaUrl,
                                          item.format,
                                        )
                                      }
                                      data-testid={`button-download-${item.platform}`}
                                    >
                                      <Download className="w-4 h-4" />
                                    </Button>
                                    {item.generationJobId && item.generationItemId && (
                                      <>
                                        <Button
                                          size="sm"
                                          variant="ghost"
                                          aria-label={`Regenerate ${platform?.name || item.platform} content`}
                                          data-testid={`button-regenerate-generated-${item.generationItemId}`}
                                          disabled={regenerateGeneratedContentMutation.isPending}
                                          onClick={() => regenerateGeneratedContentMutation.mutate(item)}
                                        >
                                          <RefreshCw className={`w-4 h-4 ${regeneratingGeneratedItemId === item.generationItemId ? "animate-spin" : ""}`} />
                                        </Button>
                                        <Button
                                          size="sm"
                                          variant="ghost"
                                          aria-label={`Delete generated ${platform?.name || item.platform} result`}
                                          data-testid={`button-delete-generated-${item.generationItemId}`}
                                          disabled={deleteGeneratedContentMutation.isPending}
                                          onClick={() => setPendingDeleteGeneratedItem(item)}
                                        >
                                          <Trash2 className="w-4 h-4 text-destructive" />
                                        </Button>
                                      </>
                                    )}
                                  </div>
                                </div>

                                {item.format === "image" && item.mediaUrl ? (
                                  <div className="mb-2">
                                    <img
                                      src={item.mediaUrl}
                                      alt="Generated content"
                                      className="max-w-full h-auto rounded-lg border"
                                    />
                                  </div>
                                ) : item.format === "image" &&
                                  !item.mediaUrl ? (
                                  <div className="mb-2">
                                    <AIImageGenerator
                                      platform={toImageGeneratorPlatform(
                                        item.platform || "instagram",
                                      )}
                                      topic={
                                        item.extractedTitle ||
                                        item.content ||
                                        "New music"
                                      }
                                      tone={toImageGeneratorTone(selectedTone)}
                                      goal="growth"
                                      artistName={
                                        item.artist_name ||
                                        userDisplayName ||
                                        user?.username ||
                                        ""
                                      }
                                      endpoint="/api/social/generate-image"
                                      onImageGenerated={(url) => {
                                        setUrlGeneratedContent((prev) => {
                                          const updated = [...prev];
                                          updated[index] = {
                                            ...updated[index],
                                            mediaUrl: url,
                                          };
                                          return updated;
                                        });
                                        toast({
                                          title: "Image Ready!",
                                          description: `Image generated for ${platform?.name || item.platform}.`,
                                        });
                                      }}
                                    />
                                  </div>
                                ) : item.format === "audio" && item.mediaUrl ? (
                                  <div className="mb-2">
                                    <audio controls className="w-full">
                                      <source
                                        src={item.mediaUrl}
                                        type="audio/mpeg"
                                      />
                                      Your browser does not support the audio
                                      element.
                                    </audio>
                                    <div className="flex justify-between items-center mt-1">
                                      <span className="text-xs text-muted-foreground">
                                        AI-generated audio clip
                                      </span>
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        className="h-7 px-2 text-xs"
                                        asChild
                                      >
                                        <a href={item.mediaUrl} download>
                                          <Download className="h-3 w-3 mr-1" />
                                          Download
                                        </a>
                                      </Button>
                                    </div>
                                  </div>
                                ) : item.format === "audio" &&
                                  !item.mediaUrl ? (
                                  <div className="mb-2 rounded-lg border border-amber-200 bg-amber-50 dark:bg-amber-900/20 dark:border-amber-800 p-3">
                                    <div className="flex items-center gap-2 mb-1">
                                      <AlertTriangle className="h-4 w-4 text-amber-500" />
                                      <span className="text-sm font-medium text-amber-700 dark:text-amber-400">
                                        Audio clip not ready
                                      </span>
                                    </div>
                                    <p className="text-xs text-muted-foreground mb-2">
                                      The audio clip did not finish rendering. Retry below to generate it with MaxCore.
                                    </p>
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      disabled={isGeneratingContent}
                                      onClick={() => {
                                        setIsGeneratingContent(true);
                                        generateContentMutation.mutate({
                                          platforms: [item.platform || "instagram"],
                                          tone: selectedTone,
                                          format: "audio",
                                          topic:
                                            item.extractedTitle ||
                                            item.content ||
                                            postContent.trim() ||
                                            "New music release promo",
                                        });
                                      }}
                                    >
                                      <RefreshCw className={cn("h-3 w-3 mr-1", isGeneratingContent && "animate-spin")} />
                                      Retry Audio Generation
                                    </Button>
                                  </div>
                                ) : item.format === "video" && item.mediaUrl ? (
                                  <div className="mb-2">
                                    <VideoPlayer
                                      src={item.mediaUrl}
                                      poster={item.posterUrl}
                                      className="max-w-full h-auto rounded-lg border"
                                    />
                                    <div className="flex justify-between items-center mt-1">
                                      <span className="text-xs text-muted-foreground">
                                        AI-generated video clip
                                      </span>
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        className="h-7 px-2 text-xs"
                                        asChild
                                      >
                                        <a
                                          href={item.mediaUrl}
                                          download={`maxbooster-video-${item.platform || "clip"}.mp4`}
                                        >
                                          <Download className="h-3 w-3 mr-1" />
                                          Download
                                        </a>
                                      </Button>
                                    </div>
                                  </div>
                                ) : item.format === "video" &&
                                  !item.mediaUrl ? (
                                  <div className="mb-2">
                                    <ServerVideoGenerator
                                      platform={
                                        item.platform === "meta"
                                          ? "instagram"
                                          : item.platform || "tiktok"
                                      }
                                      topic={
                                        item.extractedTitle ||
                                        item.content ||
                                        "New music"
                                      }
                                      tone={selectedTone}
                                      goal="growth"
                                      artistName={
                                        item.artist_name ||
                                        userDisplayName ||
                                        user?.username ||
                                        ""
                                      }
                                      initialHook={
                                        item.video_hook || item.hook || ""
                                      }
                                      initialBody={
                                        item.video_body || item.body || ""
                                      }
                                      initialCta={
                                        item.video_cta || item.cta || ""
                                      }
                                      initialTemplate={
                                        item.genre === "trap"
                                          ? "fire_ember"
                                          : item.genre === "r&b"
                                            ? "aurora"
                                            : item.genre === "pop"
                                              ? "music_video"
                                              : item.genre === "edm"
                                                ? "neon_pulse"
                                                // No recognized genre signal — leave
                                                // unset so the generator defaults to
                                                // a photorealistic visual instead of
                                                // silently forcing a generic template.
                                                : undefined
                                      }
                                      initialBgColor={item.bg_color || ""}
                                      initialAccentColor={
                                        item.accent_color || ""
                                      }
                                      autoStart={true}
                                      onVideoGenerated={(
                                        videoUrl: string,
                                        poster?: string,
                                      ) => {
                                        setUrlGeneratedContent((prev) => {
                                          const updated = [...prev];
                                          updated[index] = {
                                            ...updated[index],
                                            mediaUrl: videoUrl,
                                            posterUrl:
                                              poster ??
                                              updated[index].posterUrl,
                                          };
                                          return updated;
                                        });
                                        toast({
                                          title: "Video Ready!",
                                          description: `Video generated for ${platform?.name || item.platform}.`,
                                        });
                                      }}
                                      onImportToStudio={(videoUrl: string) => {
                                        sessionStorage.setItem(
                                          "mb-pending-import-video",
                                          videoUrl,
                                        );
                                        navigate("/studio");
                                      }}
                                    />
                                  </div>
                                ) : null}

                                <p className="text-sm text-gray-600 dark:text-gray-300 whitespace-pre-wrap">
                                  {item.content}
                                </p>
                                {item.hashtags && item.hashtags.length > 0 && (
                                  <div className="mt-2 flex flex-wrap gap-1">
                                    {item.hashtags.map(
                                      (tag: string, i: number) => (
                                        <Badge
                                          key={i}
                                          variant="outline"
                                          className="text-xs"
                                        >
                                          {tag}
                                        </Badge>
                                      ),
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="h-64 flex items-center justify-center border rounded-lg bg-gray-50 dark:bg-gray-800">
                          <div className="text-center text-gray-400">
                            <Globe className="w-12 h-12 mx-auto mb-2" />
                            <p className="text-sm">
                              Enter a URL and generate AI content
                            </p>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>
            </TabsContent>

            {/* Calendar Tab */}
            <TabsContent value="calendar" className="space-y-6">
              {calendarPostsError && (
                <div
                  role="alert"
                  className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/30 dark:text-red-200"
                >
                  Calendar posts could not be loaded. Your calendar data has not
                  been replaced with an empty result; refresh to retry.
                </div>
              )}
              {calendarStatsError && (
                <div
                  role="alert"
                  className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200"
                >
                  Calendar statistics are temporarily unavailable.
                </div>
              )}
              {/* Batch Edit Panel — visible when posts are selected */}
              <BatchEditPanel
                selectedCount={selectedCalendarPostIds.size}
                totalCount={calendarPostList.length}
                onClearSelection={() => setSelectedCalendarPostIds(new Set())}
                onSelectAll={selectAllCalendarPosts}
                onBatchUpdate={handleBatchUpdate}
                onBatchDelete={handleBatchDelete}
                onBatchPublish={handleBatchPublish}
                isLoading={
                  batchUpdateCalendarMutation.isPending ||
                  batchDeleteCalendarMutation.isPending ||
                  batchPublishCalendarMutation.isPending
                }
              />

              {/* Stats Cards */}
              <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                <Card className="bg-gradient-to-br from-blue-50 to-cyan-100 dark:from-blue-900/20 dark:to-cyan-900/20">
                  <CardContent className="p-4">
                    <div className="flex items-center justify-between">
                      <div>
                        <p className="text-sm text-gray-600 dark:text-gray-400">
                          This Week
                        </p>
                        <p className="text-2xl font-bold text-blue-900 dark:text-blue-100">
                          {calendarStatsError
                            ? "—"
                            : (calendarStats?.upcomingThisWeek ?? 0)}
                        </p>
                      </div>
                      <Calendar className="w-8 h-8 text-blue-600" />
                    </div>
                  </CardContent>
                </Card>
                <Card className="bg-gradient-to-br from-green-50 to-emerald-100 dark:from-green-900/20 dark:to-emerald-900/20">
                  <CardContent className="p-4">
                    <div className="flex items-center justify-between">
                      <div>
                        <p className="text-sm text-gray-600 dark:text-gray-400">
                          Scheduled
                        </p>
                        <p className="text-2xl font-bold text-green-900 dark:text-green-100">
                          {calendarStatsError
                            ? "—"
                            : (calendarStats?.totalScheduled ?? 0)}
                        </p>
                      </div>
                      <Clock className="w-8 h-8 text-green-600" />
                    </div>
                  </CardContent>
                </Card>
                <Card className="bg-gradient-to-br from-purple-50 to-pink-100 dark:from-purple-900/20 dark:to-pink-900/20">
                  <CardContent className="p-4">
                    <div className="flex items-center justify-between">
                      <div>
                        <p className="text-sm text-gray-600 dark:text-gray-400">
                          Published
                        </p>
                        <p className="text-2xl font-bold text-purple-900 dark:text-purple-100">
                          {calendarStatsError
                            ? "—"
                            : (calendarStats?.totalPublished ?? 0)}
                        </p>
                      </div>
                      <CheckCircle className="w-8 h-8 text-purple-600" />
                    </div>
                  </CardContent>
                </Card>
                <Card>
                  <CardContent className="p-4 flex items-center justify-center">
                    <Button
                      onClick={() => {
                        setEditingCalendarPost(null);
                        setScheduleDialogOpen(true);
                      }}
                      className="w-full bg-gradient-to-r from-blue-600 to-purple-600 hover:from-blue-700 hover:to-purple-700"
                    >
                      <Plus className="w-4 h-4 mr-2" />
                      Schedule Post
                    </Button>
                  </CardContent>
                </Card>
              </div>

              {/* Calendar View */}
              <ContentCalendarView
                posts={calendarPostList}
                onDateClick={handleDateClick}
                selectedIds={selectedCalendarPostIds}
                onToggleSelect={toggleCalendarPostSelect}
              />

              {/* Timeline View */}
              <PostTimelineView
                posts={calendarPostList}
                onEdit={handleEditCalendarPost}
                onDelete={handleDeleteCalendarPost}
                onPublish={handlePublishCalendarPost}
                selectedIds={selectedCalendarPostIds}
                onToggleSelect={toggleCalendarPostSelect}
                onSelectAll={selectAllCalendarPosts}
              />

              {/* Schedule Post Dialog */}
              <SchedulePostDialog
                open={scheduleDialogOpen}
                onOpenChange={handleScheduleDialogOpenChange}
                onSchedule={handleSchedulePost}
                initialData={
                  editingCalendarPost
                    ? {
                        title: editingCalendarPost.title,
                        scheduledFor: toDateTimeLocalInput(
                          editingCalendarPost.scheduledFor ||
                            editingCalendarPost.scheduledAt ||
                            new Date(),
                        ),
                        platforms: (editingCalendarPost.platforms?.length
                          ? editingCalendarPost.platforms
                          : editingCalendarPost.platform ? [editingCalendarPost.platform] : [])
                            .map((platform) => platform === "x" ? "twitter" : platform === "google_business" ? "googlebusiness" : platform),
                        postType: editingCalendarPost.postType ||
                          (editingCalendarPost.contentType === "video" ? "video" : "post"),
                        content: getCalendarPostText(editingCalendarPost.content),
                        mediaUrls: editingCalendarPost.mediaUrls || [],
                        hashtags: editingCalendarPost.hashtags || [],
                        mentions: editingCalendarPost.mentions || [],
                        location: editingCalendarPost.location || "",
                        status: editingCalendarPost.status || "draft",
                      }
                    : undefined
                }
              />
            </TabsContent>

            {/* Overview Tab */}
            <TabsContent value="overview" className="space-y-6">
              {/* Platform Connections */}
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                {platforms.map((platform) => {
                  const IconComponent = platform.icon;
                  return (
                    <Card
                      key={platform.id}
                      className={`${platform.needsReconnect ? "border-orange-300 dark:border-orange-700" : platform.isConnected ? "border-green-200 dark:border-green-800" : "border-gray-200"}`}
                    >
                      <CardContent className="p-4">
                        <div className="flex items-center justify-between mb-2">
                          <IconComponent
                            className="w-6 h-6"
                            style={{ color: platform.color }}
                          />
                          <div
                            className={`w-2 h-2 rounded-full ${platform.needsReconnect ? "bg-orange-400" : platform.isConnected ? "bg-green-500" : "bg-gray-300"}`}
                          />
                        </div>
                        <h3 className="font-semibold text-sm mb-1">
                          {platform.name}
                        </h3>
                        <p className="text-xs text-gray-500">
                          {platform.needsReconnect ? (
                            <span className="text-orange-500 font-medium">
                              ⚠ Reconnect needed
                            </span>
                          ) : platform.isConnected ? (
                            "Connected"
                          ) : (
                            "Not Connected"
                          )}
                        </p>
                        {platform.isConnected && (
                          <div className="mt-3 space-y-1">
                            <div className="flex justify-between text-xs">
                              <span className="text-gray-600">Followers:</span>
                              <span className="font-semibold">
                                {platform.followers?.toLocaleString() || 0}
                              </span>
                            </div>
                            <div className="flex justify-between text-xs">
                              <span className="text-gray-600">Engagement:</span>
                              <span className="font-semibold text-green-600">
                                {platform.engagement || 0}%
                              </span>
                            </div>
                          </div>
                        )}
                      </CardContent>
                    </Card>
                  );
                })}
              </div>

              {/* Performance Overview */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                <Card className="bg-gradient-to-br from-blue-50 to-cyan-100 dark:from-blue-900/20 dark:to-cyan-900/20">
                  <CardContent className="p-6">
                    <div className="flex items-center justify-between">
                      <div>
                        <p className="text-sm text-gray-600 dark:text-gray-400">
                          Total Reach
                        </p>
                        <p
                          className="text-3xl font-bold text-blue-900 dark:text-blue-100"
                          data-testid="text-total-reach"
                        >
                          {weeklyStatsLoading
                            ? "..."
                            : (weeklyStats?.totalReach || 0).toLocaleString()}
                        </p>
                        <p className="text-xs text-gray-500 mt-1">
                          Impressions this week
                        </p>
                      </div>
                      <TrendingUp className="w-10 h-10 text-blue-600" />
                    </div>
                  </CardContent>
                </Card>
                <Card className="bg-gradient-to-br from-purple-50 to-pink-100 dark:from-purple-900/20 dark:to-pink-900/20">
                  <CardContent className="p-6">
                    <div className="flex items-center justify-between">
                      <div>
                        <p className="text-sm text-gray-600 dark:text-gray-400">
                          Engagement Rate
                        </p>
                        <p
                          className="text-3xl font-bold text-purple-900 dark:text-purple-100"
                          data-testid="text-engagement-rate"
                        >
                          {weeklyStatsLoading
                            ? "..."
                            : `${weeklyStats?.engagementRate || 0}%`}
                        </p>
                        <p className="text-xs text-gray-500 mt-1">
                          Average engagement
                        </p>
                      </div>
                      <Heart className="w-10 h-10 text-purple-600" />
                    </div>
                  </CardContent>
                </Card>
                <Card className="bg-gradient-to-br from-orange-50 to-red-100 dark:from-orange-900/20 dark:to-red-900/20">
                  <CardContent className="p-6">
                    <div className="flex items-center justify-between">
                      <div>
                        <p className="text-sm text-gray-600 dark:text-gray-400">
                          Posts This Week
                        </p>
                        <p
                          className="text-3xl font-bold text-orange-900 dark:text-orange-100"
                          data-testid="text-posts-this-week"
                        >
                          {weeklyStatsLoading
                            ? "..."
                            : weeklyStats?.postsThisWeek || 0}
                        </p>
                        <p className="text-xs text-gray-500 mt-1">
                          Published posts
                        </p>
                      </div>
                      <MessageSquare className="w-10 h-10 text-orange-600" />
                    </div>
                  </CardContent>
                </Card>
              </div>

              {/* Recent Activity */}
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center">
                    <Activity className="w-5 h-5 mr-2" />
                    Recent Activity
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="space-y-4">
                    {activity && activity.length > 0 ? (
                      activity
                        .slice(0, 4)
                        .map((act: ActivityItem, idx: number) => {
                          let snippet = act.action || "";
                          if (!snippet && act.content) {
                            try {
                              const parsed = JSON.parse(act.content);
                              snippet =
                                parsed.text || parsed.caption || act.content;
                            } catch {
                              snippet = act.content;
                            }
                          }
                          snippet =
                            snippet.length > 60
                              ? snippet.slice(0, 57) + "…"
                              : snippet;

                          const relTime = (() => {
                            const ts = act.createdAt || act.time;
                            if (!ts) return "";
                            const diff = Date.now() - new Date(ts).getTime();
                            const mins = Math.floor(diff / 60000);
                            if (mins < 60) return `${mins}m ago`;
                            const hrs = Math.floor(mins / 60);
                            if (hrs < 24) return `${hrs}h ago`;
                            return `${Math.floor(hrs / 24)}d ago`;
                          })();

                          const statusColor =
                            act.status === "published"
                              ? "text-green-600"
                              : act.status === "failed"
                                ? "text-red-500"
                                : act.engagement
                                  ? "text-green-600"
                                  : "text-yellow-500";
                          const statusLabel =
                            act.status === "published"
                              ? "Published"
                              : act.status === "failed"
                                ? "Failed"
                                : act.engagement ||
                                  (act.status === "pending"
                                    ? "Pending"
                                    : "Queued");

                          return (
                            <div
                              key={act.id || idx}
                              className="flex items-center justify-between p-3 bg-gray-50 dark:bg-gray-800 rounded-lg"
                            >
                              <div className="flex items-center space-x-3 min-w-0">
                                <Share2 className="w-4 h-4 text-blue-600 shrink-0" />
                                <div className="min-w-0">
                                  <p className="font-semibold text-sm capitalize">
                                    {act.platform}
                                  </p>
                                  <p className="text-xs text-gray-600 dark:text-gray-400 truncate max-w-[180px]">
                                    {snippet}
                                  </p>
                                </div>
                              </div>
                              <div className="text-right shrink-0 ml-2">
                                <p className="text-xs text-gray-500">
                                  {relTime}
                                </p>
                                <p
                                  className={`text-xs font-semibold ${statusColor}`}
                                >
                                  {statusLabel}
                                </p>
                              </div>
                            </div>
                          );
                        })
                    ) : (
                      <div className="text-center py-8">
                        <Activity className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
                        <p className="text-muted-foreground">
                          No recent activity
                        </p>
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>
            </TabsContent>

            {/* Schedule Tab */}
            <TabsContent value="schedule" className="space-y-6">
              <Card>
                <CardHeader>
                  <div className="flex items-center justify-between">
                    <CardTitle className="flex items-center">
                      <Calendar className="w-5 h-5 mr-2" />
                      Scheduled Posts
                    </CardTitle>
                    <Button
                      className="bg-gradient-to-r from-blue-600 to-purple-600"
                      onClick={() => setActiveTab("create")}
                      data-testid="button-schedule-new-post"
                    >
                      <Plus className="w-4 h-4 mr-2" />
                      Schedule New Post
                    </Button>
                  </div>
                </CardHeader>
                <CardContent>
                  <div className="space-y-4">
                    {posts.filter(
                      (post: SocialPost) => post.status === "scheduled",
                    ).length > 0 ? (
                      posts
                        .filter(
                          (post: SocialPost) => post.status === "scheduled",
                        )
                        .map((post: SocialPost) => (
                          <Card
                            key={post.id}
                            data-testid={`card-scheduled-post-${post.id}`}
                          >
                            <CardContent className="p-4">
                              <div className="flex items-start justify-between">
                                <div className="flex-1">
                                  <p className="font-medium mb-2">
                                    {post.content}
                                  </p>
                                  <div className="flex flex-wrap gap-2 mb-2">
                                    {post.platforms?.map((platform: string) => (
                                      <Badge
                                        key={platform}
                                        variant="outline"
                                        className="text-xs"
                                      >
                                        {platform}
                                      </Badge>
                                    ))}
                                  </div>
                                  <div className="flex items-center text-sm text-gray-600">
                                    <Clock className="w-4 h-4 mr-1" />
                                    {post.scheduledAt || post.scheduledTime
                                      ? new Date(
                                          post.scheduledAt || post.scheduledTime,
                                        ).toLocaleString()
                                      : "Time not set"}
                                    <Badge className="ml-3 bg-blue-100 text-blue-800">
                                      Scheduled
                                    </Badge>
                                  </div>
                                </div>
                                <div className="flex space-x-2">
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => handleEditPost(post.id)}
                                    data-testid={`button-edit-post-${post.id}`}
                                  >
                                    <Edit className="w-4 h-4" />
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() =>
                                      deletePostMutation.mutate(post.id)
                                    }
                                    data-testid={`button-delete-post-${post.id}`}
                                  >
                                    <Trash2 className="w-4 h-4" />
                                  </Button>
                                </div>
                              </div>
                            </CardContent>
                          </Card>
                        ))
                    ) : (
                      <div className="text-center py-12">
                        <Calendar className="w-16 h-16 mx-auto text-muted-foreground mb-4" />
                        <p className="text-muted-foreground">
                          No scheduled posts
                        </p>
                        <Button
                          className="mt-4"
                          onClick={() => setActiveTab("create")}
                          data-testid="button-create-first-post"
                        >
                          <Plus className="w-4 h-4 mr-2" />
                          Create First Post
                        </Button>
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>
            </TabsContent>

            {/* Analytics Tab */}
            <TabsContent value="analytics" className="space-y-6">
              {/* Modern Stat Cards with Sparklines */}
              <StatCardRow data-testid="analytics-stat-row">
                <StatCard
                  title="Total Followers"
                  value={metrics?.totalFollowers || 0}
                  change={metrics?.followersGrowth?.percentChange || 0}
                  trend={
                    metrics?.followersGrowth?.percentChange &&
                    metrics.followersGrowth.percentChange > 0
                      ? "up"
                      : "neutral"
                  }
                  sparklineData={[]}
                  icon={<Users className="h-5 w-5" />}
                />
                <StatCard
                  title="Total Engagement"
                  value={metrics?.totalEngagement || 0}
                  change={metrics?.engagementGrowth?.percentChange || 0}
                  trend={
                    metrics?.engagementGrowth?.percentChange &&
                    metrics.engagementGrowth.percentChange > 0
                      ? "up"
                      : "neutral"
                  }
                  sparklineData={[]}
                  icon={<Heart className="h-5 w-5" />}
                />
                <StatCard
                  title="Avg Engagement"
                  value={metrics?.avgEngagementRate || 0}
                  change={0}
                  trend="neutral"
                  suffix="%"
                  sparklineData={[]}
                  icon={<TrendingUp className="h-5 w-5" />}
                />
                <StatCard
                  title="Total Reach"
                  value={metrics?.totalReach || 0}
                  change={metrics?.reachGrowth?.percentChange || 0}
                  trend={
                    metrics?.reachGrowth?.percentChange &&
                    metrics.reachGrowth.percentChange > 0
                      ? "up"
                      : "neutral"
                  }
                  sparklineData={[]}
                  icon={<Eye className="h-5 w-5" />}
                />
              </StatCardRow>

              {/* Engagement & Platform Charts */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <ChartCard
                  title="Engagement Trends"
                  subtitle="Last 14 days activity"
                >
                  {weeklyStats?.dailyEngagement &&
                  weeklyStats.dailyEngagement.length > 0 ? (
                    <SimpleAreaChart
                      data={
                        weeklyStats.dailyEngagement?.map(
                          (d: { date: string; engagement: number }) => ({
                            label: new Date(d.date).toLocaleDateString(
                              "en-US",
                              { month: "short", day: "numeric" },
                            ),
                            value: d.engagement,
                          }),
                        ) ?? []
                      }
                      height={180}
                    />
                  ) : (
                    <div className="h-48 flex items-center justify-center text-slate-500">
                      <div className="text-center">
                        <Activity className="w-12 h-12 mx-auto mb-3 text-slate-600" />
                        <p className="text-sm">No engagement data yet</p>
                        <p className="text-xs text-slate-600">
                          Connect platforms to track engagement
                        </p>
                      </div>
                    </div>
                  )}
                </ChartCard>

                <ChartCard
                  title="Platform Breakdown"
                  subtitle="Followers by platform"
                >
                  {platforms.filter((p) => p.isConnected && p.followers > 0)
                    .length > 0 ? (
                    <PlatformBreakdown
                      platforms={platforms
                        .filter((p) => p.isConnected && p.followers > 0)
                        .map((p) => ({
                          name: p.name,
                          value: p.followers,
                          color: p.color,
                        }))}
                    />
                  ) : (
                    <div className="h-48 flex items-center justify-center text-slate-500">
                      <div className="text-center">
                        <Globe className="w-12 h-12 mx-auto mb-3 text-slate-600" />
                        <p className="text-sm">No platform data yet</p>
                        <p className="text-xs text-slate-600">
                          Connect social accounts to see breakdown
                        </p>
                      </div>
                    </div>
                  )}
                </ChartCard>
              </div>

              {/* Platform Performance */}
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center">
                    <BarChart3 className="w-5 h-5 mr-2" />
                    Platform Performance
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="space-y-4">
                    {metrics?.platformPerformance &&
                    metrics.platformPerformance.length > 0 ? (
                      metrics.platformPerformance.map(
                        (platform: PlatformPerformance) => (
                          <div
                            key={platform.name}
                            className="p-4 bg-gray-50 dark:bg-gray-800 rounded-lg"
                            data-testid={`card-platform-${platform.id || platform.name}`}
                          >
                            <div className="flex items-center justify-between mb-2">
                              <span className="font-semibold">
                                {platform.name}
                              </span>
                              <Badge className="bg-green-100 text-green-800">
                                +{platform.growth}%
                              </Badge>
                            </div>
                            <div className="grid grid-cols-2 gap-4 text-sm">
                              <div>
                                <p className="text-gray-600">Reach</p>
                                <p className="font-semibold">
                                  {platform.reach}
                                </p>
                              </div>
                              <div>
                                <p className="text-gray-600">Engagement</p>
                                <p className="font-semibold">
                                  {platform.engagement}%
                                </p>
                              </div>
                            </div>
                          </div>
                        ),
                      )
                    ) : (
                      <div className="text-center py-8">
                        <BarChart3 className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
                        <p className="text-muted-foreground">
                          No platform performance data yet
                        </p>
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>

              {/* Best Performing Posts */}
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center">
                    <Star className="w-5 h-5 mr-2 text-yellow-500" />
                    Top Performing Posts
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="space-y-3">
                    {posts && posts.length > 0 ? (
                      posts
                        .filter(
                          (post: SocialPost) => post.status === "published",
                        )
                        .sort(
                          (a: SocialPost, b: SocialPost) =>
                            (b.metrics?.engagement || 0) -
                            (a.metrics?.engagement || 0),
                        )
                        .slice(0, 3)
                        .map((post: SocialPost) => (
                          <div
                            key={post.id}
                            className="flex items-center justify-between p-3 bg-gray-50 dark:bg-gray-800 rounded-lg"
                          >
                            <div className="flex-1">
                              <p className="font-medium text-sm line-clamp-2">
                                {post.content}
                              </p>
                              <p className="text-xs text-gray-600 mt-1">
                                {post.platforms?.join(", ")}
                              </p>
                            </div>
                            <div className="text-right space-y-1">
                              <p className="text-sm font-semibold">
                                {post.metrics?.likes || 0} likes
                              </p>
                              <p className="text-xs text-green-600">
                                {post.metrics?.engagement || 0}% engagement
                              </p>
                            </div>
                          </div>
                        ))
                    ) : (
                      <div className="text-center py-8">
                        <MessageCircle className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
                        <p className="text-muted-foreground">
                          No published posts yet
                        </p>
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>

              {/* Audience Growth Tracking */}
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center">
                    <TrendingUp className="w-5 h-5 mr-2 text-green-600" />
                    Audience Growth Tracking
                  </CardTitle>
                  <p className="text-sm text-muted-foreground">
                    Track your follower growth across all platforms
                  </p>
                </CardHeader>
                <CardContent>
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
                    <div className="p-4 bg-gradient-to-br from-blue-50 to-blue-100 dark:from-blue-900/20 dark:to-blue-800/20 rounded-lg">
                      <p className="text-sm text-blue-600 dark:text-blue-400">
                        This Week
                      </p>
                      <p className="text-2xl font-bold text-blue-900 dark:text-blue-100">
                        +{metrics?.followersGrowth?.thisWeek ?? 0}
                      </p>
                      <p className="text-xs text-green-600">
                        ↑ {metrics?.followersGrowth?.weeklyChange ?? 0}% vs last
                        week
                      </p>
                    </div>
                    <div className="p-4 bg-gradient-to-br from-green-50 to-green-100 dark:from-green-900/20 dark:to-green-800/20 rounded-lg">
                      <p className="text-sm text-green-600 dark:text-green-400">
                        This Month
                      </p>
                      <p className="text-2xl font-bold text-green-900 dark:text-green-100">
                        +{metrics?.followersGrowth?.thisMonth ?? 0}
                      </p>
                      <p className="text-xs text-green-600">
                        ↑ {metrics?.followersGrowth?.monthlyChange ?? 0}% vs
                        last month
                      </p>
                    </div>
                    <div className="p-4 bg-gradient-to-br from-purple-50 to-purple-100 dark:from-purple-900/20 dark:to-purple-800/20 rounded-lg">
                      <p className="text-sm text-purple-600 dark:text-purple-400">
                        Growth Rate
                      </p>
                      <p className="text-2xl font-bold text-purple-900 dark:text-purple-100">
                        {metrics?.followersGrowth?.rate ?? 0}%
                      </p>
                      <p className="text-xs text-purple-600">Monthly average</p>
                    </div>
                    <div className="p-4 bg-gradient-to-br from-orange-50 to-orange-100 dark:from-orange-900/20 dark:to-orange-800/20 rounded-lg">
                      <p className="text-sm text-orange-600 dark:text-orange-400">
                        Projected
                      </p>
                      <p className="text-2xl font-bold text-orange-900 dark:text-orange-100">
                        +{metrics?.followersGrowth?.projected ?? 0}
                      </p>
                      <p className="text-xs text-orange-600">Next 30 days</p>
                    </div>
                  </div>
                  <div className="space-y-3">
                    {platforms
                      .filter((p) => p.isConnected)
                      .map((platform) => {
                        const IconComponent = platform.icon;
                        const platformGrowth =
                          metrics?.platformGrowth?.[platform.id];
                        return (
                          <div
                            key={platform.id}
                            className="flex items-center justify-between p-3 bg-gray-50 dark:bg-gray-800 rounded-lg"
                          >
                            <div className="flex items-center space-x-3">
                              <IconComponent
                                className="w-5 h-5"
                                style={{ color: platform.color }}
                              />
                              <div>
                                <p className="font-medium">{platform.name}</p>
                                <p className="text-xs text-muted-foreground">
                                  {platform.followers?.toLocaleString() ?? 0}{" "}
                                  followers
                                </p>
                              </div>
                            </div>
                            <div className="text-right">
                              <p className="font-semibold text-green-600">
                                +{platformGrowth?.growth ?? 0}
                              </p>
                              <p className="text-xs text-muted-foreground">
                                ↑ {platformGrowth?.percentage ?? 0}% this month
                              </p>
                            </div>
                          </div>
                        );
                      })}
                    {platforms.filter((p) => p.isConnected).length === 0 && (
                      <div className="text-center py-8">
                        <Users className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
                        <p className="text-muted-foreground">
                          Connect platforms to track audience growth
                        </p>
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>

              {/* Content Performance Comparison */}
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center">
                    <BarChart3 className="w-5 h-5 mr-2 text-blue-600" />
                    Content Performance Comparison
                  </CardTitle>
                  <p className="text-sm text-muted-foreground">
                    Compare performance across different content types
                  </p>
                </CardHeader>
                <CardContent>
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
                    {[
                      {
                        type: "Images",
                        icon: Image,
                        engagement:
                          metrics?.contentPerformance?.images?.engagement ?? 0,
                        reach:
                          metrics?.contentPerformance?.images?.reach ?? "0",
                        color: "from-pink-500 to-rose-500",
                      },
                      {
                        type: "Videos",
                        icon: Video,
                        engagement:
                          metrics?.contentPerformance?.videos?.engagement ?? 0,
                        reach:
                          metrics?.contentPerformance?.videos?.reach ?? "0",
                        color: "from-purple-500 to-indigo-500",
                      },
                      {
                        type: "Carousels",
                        icon: Share2,
                        engagement:
                          metrics?.contentPerformance?.carousels?.engagement ??
                          0,
                        reach:
                          metrics?.contentPerformance?.carousels?.reach ?? "0",
                        color: "from-blue-500 to-cyan-500",
                      },
                      {
                        type: "Text Posts",
                        icon: Edit,
                        engagement:
                          metrics?.contentPerformance?.text?.engagement ?? 0,
                        reach: metrics?.contentPerformance?.text?.reach ?? "0",
                        color: "from-green-500 to-emerald-500",
                      },
                    ].map((content) => {
                      const ContentIcon = content.icon;
                      return (
                        <div
                          key={content.type}
                          className="p-4 rounded-lg border bg-white dark:bg-gray-900"
                        >
                          <div
                            className={`w-10 h-10 rounded-lg bg-gradient-to-br ${content.color} flex items-center justify-center mb-3`}
                          >
                            <ContentIcon className="w-5 h-5 text-white" />
                          </div>
                          <h4 className="font-semibold mb-2">{content.type}</h4>
                          <div className="space-y-1">
                            <div className="flex justify-between text-sm">
                              <span className="text-muted-foreground">
                                Engagement
                              </span>
                              <span className="font-medium">
                                {content.engagement}%
                              </span>
                            </div>
                            <div className="flex justify-between text-sm">
                              <span className="text-muted-foreground">
                                Avg. Reach
                              </span>
                              <span className="font-medium">
                                {content.reach}
                              </span>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {metrics?.aiRecommendation ? (
                    <div className="p-4 bg-gradient-to-r from-purple-50 to-blue-50 dark:from-purple-900/20 dark:to-blue-900/20 rounded-lg">
                      <h4 className="font-semibold mb-2 flex items-center">
                        <Sparkles className="w-4 h-4 mr-2 text-purple-600" />
                        AI Recommendation
                      </h4>
                      <p className="text-sm text-gray-700 dark:text-gray-300">
                        {metrics.aiRecommendation}
                      </p>
                    </div>
                  ) : (
                    <div className="p-4 bg-gray-50 dark:bg-gray-800 rounded-lg text-center">
                      <Sparkles className="w-8 h-8 mx-auto text-muted-foreground mb-2" />
                      <p className="text-sm text-muted-foreground">
                        Post content to receive AI-powered recommendations
                      </p>
                    </div>
                  )}
                </CardContent>
              </Card>

              {/* Best Time to Post Recommendations */}
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center">
                    <Clock className="w-5 h-5 mr-2 text-orange-600" />
                    Best Time to Post
                  </CardTitle>
                  <p className="text-sm text-muted-foreground">
                    AI-optimized posting schedule based on your audience
                    activity
                  </p>
                </CardHeader>
                <CardContent>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                    <div>
                      <h4 className="font-semibold mb-4">
                        Optimal Posting Times by Platform
                      </h4>
                      <div className="space-y-3">
                        {platforms
                          .filter((p) => p.isConnected)
                          .slice(0, 6)
                          .map((platform) => {
                            const IconComponent = platform.icon;
                            const times = [
                              {
                                platform: "instagram",
                                best: "6:00 PM - 9:00 PM",
                                day: "Tuesday & Thursday",
                              },
                              {
                                platform: "facebook",
                                best: "1:00 PM - 4:00 PM",
                                day: "Wednesday & Friday",
                              },
                              {
                                platform: "twitter",
                                best: "12:00 PM - 3:00 PM",
                                day: "Monday & Wednesday",
                              },
                              {
                                platform: "tiktok",
                                best: "7:00 PM - 10:00 PM",
                                day: "Thursday & Saturday",
                              },
                              {
                                platform: "youtube",
                                best: "2:00 PM - 5:00 PM",
                                day: "Friday & Sunday",
                              },
                              {
                                platform: "linkedin",
                                best: "8:00 AM - 10:00 AM",
                                day: "Tuesday & Wednesday",
                              },
                            ];
                            const timeData = times.find(
                              (t) => t.platform === platform.id,
                            ) || {
                              best: "9:00 AM - 12:00 PM",
                              day: "Weekdays",
                            };
                            return (
                              <div
                                key={platform.id}
                                className="flex items-center justify-between p-3 bg-gray-50 dark:bg-gray-800 rounded-lg"
                              >
                                <div className="flex items-center space-x-3">
                                  <IconComponent
                                    className="w-5 h-5"
                                    style={{ color: platform.color }}
                                  />
                                  <span className="font-medium">
                                    {platform.name}
                                  </span>
                                </div>
                                <div className="text-right">
                                  <p className="text-sm font-semibold text-green-600">
                                    {timeData.best}
                                  </p>
                                  <p className="text-xs text-muted-foreground">
                                    {timeData.day}
                                  </p>
                                </div>
                              </div>
                            );
                          })}
                        {platforms.filter((p) => p.isConnected).length ===
                          0 && (
                          <div className="text-center py-6">
                            <Clock className="w-10 h-10 mx-auto text-muted-foreground mb-3" />
                            <p className="text-sm text-muted-foreground">
                              Connect platforms to see optimal posting times
                            </p>
                          </div>
                        )}
                      </div>
                    </div>
                    <div>
                      <h4 className="font-semibold mb-4">
                        Weekly Engagement Heatmap
                      </h4>
                      {metrics?.heatmapData &&
                      Object.keys(metrics.heatmapData).length > 0 ? (
                        <div className="space-y-2">
                          {[
                            "Mon",
                            "Tue",
                            "Wed",
                            "Thu",
                            "Fri",
                            "Sat",
                            "Sun",
                          ].map((day) => (
                            <div
                              key={day}
                              className="flex items-center space-x-2"
                            >
                              <span className="w-8 text-xs font-medium">
                                {day}
                              </span>
                              <div className="flex-1 grid grid-cols-6 gap-1">
                                {[
                                  "6AM",
                                  "9AM",
                                  "12PM",
                                  "3PM",
                                  "6PM",
                                  "9PM",
                                ].map((time, idx) => {
                                  const intensity =
                                    metrics.heatmapData?.[day]?.[time] ?? 0;
                                  return (
                                    <div
                                      key={time}
                                      className={`h-6 rounded text-xs flex items-center justify-center ${
                                        intensity > 0.7
                                          ? "bg-green-500 text-white"
                                          : intensity > 0.4
                                            ? "bg-green-300 dark:bg-green-700"
                                            : "bg-gray-200 dark:bg-gray-700"
                                      }`}
                                      title={`${day} ${time}: ${Math.floor(intensity * 100)}% engagement`}
                                    >
                                      {idx === 0 && (
                                        <span className="sr-only">{time}</span>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          ))}
                          <div className="flex items-center justify-center space-x-4 mt-3 text-xs">
                            <div className="flex items-center space-x-1">
                              <div className="w-3 h-3 bg-gray-200 dark:bg-gray-700 rounded"></div>
                              <span>Low</span>
                            </div>
                            <div className="flex items-center space-x-1">
                              <div className="w-3 h-3 bg-green-300 dark:bg-green-700 rounded"></div>
                              <span>Medium</span>
                            </div>
                            <div className="flex items-center space-x-1">
                              <div className="w-3 h-3 bg-green-500 rounded"></div>
                              <span>High</span>
                            </div>
                          </div>
                        </div>
                      ) : (
                        <div className="text-center py-8 bg-gray-50 dark:bg-gray-800 rounded-lg">
                          <BarChart2 className="w-10 h-10 mx-auto text-muted-foreground mb-3" />
                          <p className="text-sm text-muted-foreground">
                            Post content to see your weekly engagement heatmap
                          </p>
                        </div>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>

              {/* Engagement Rate Analytics */}
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center">
                    <Heart className="w-5 h-5 mr-2 text-red-500" />
                    Engagement Rate Analytics
                  </CardTitle>
                  <p className="text-sm text-muted-foreground">
                    Detailed breakdown of engagement metrics across platforms
                  </p>
                </CardHeader>
                <CardContent>
                  {metrics?.engagementBreakdown ? (
                    <>
                      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
                        <div className="p-4 bg-gradient-to-br from-red-50 to-pink-100 dark:from-red-900/20 dark:to-pink-900/20 rounded-lg text-center">
                          <Heart className="w-8 h-8 mx-auto text-red-500 mb-2" />
                          <p className="text-3xl font-bold text-red-900 dark:text-red-100">
                            {metrics.engagementBreakdown.likes ?? 0}
                          </p>
                          <p className="text-sm text-red-600">Total Likes</p>
                          {metrics.engagementBreakdown.likesChange != null && (
                            <p
                              className={`text-xs mt-1 ${metrics.engagementBreakdown.likesChange >= 0 ? "text-green-600" : "text-red-600"}`}
                            >
                              {metrics.engagementBreakdown.likesChange >= 0
                                ? "↑"
                                : "↓"}{" "}
                              {Math.abs(
                                metrics.engagementBreakdown.likesChange,
                              )}
                              % this week
                            </p>
                          )}
                        </div>
                        <div className="p-4 bg-gradient-to-br from-blue-50 to-cyan-100 dark:from-blue-900/20 dark:to-cyan-900/20 rounded-lg text-center">
                          <MessageCircle className="w-8 h-8 mx-auto text-blue-500 mb-2" />
                          <p className="text-3xl font-bold text-blue-900 dark:text-blue-100">
                            {metrics.engagementBreakdown.comments ?? 0}
                          </p>
                          <p className="text-sm text-blue-600">
                            Total Comments
                          </p>
                          {metrics.engagementBreakdown.commentsChange !=
                            null && (
                            <p
                              className={`text-xs mt-1 ${metrics.engagementBreakdown.commentsChange >= 0 ? "text-green-600" : "text-red-600"}`}
                            >
                              {metrics.engagementBreakdown.commentsChange >= 0
                                ? "↑"
                                : "↓"}{" "}
                              {Math.abs(
                                metrics.engagementBreakdown.commentsChange,
                              )}
                              % this week
                            </p>
                          )}
                        </div>
                        <div className="p-4 bg-gradient-to-br from-purple-50 to-indigo-100 dark:from-purple-900/20 dark:to-indigo-900/20 rounded-lg text-center">
                          <Share2 className="w-8 h-8 mx-auto text-purple-500 mb-2" />
                          <p className="text-3xl font-bold text-purple-900 dark:text-purple-100">
                            {metrics.engagementBreakdown.shares ?? 0}
                          </p>
                          <p className="text-sm text-purple-600">
                            Total Shares
                          </p>
                          {metrics.engagementBreakdown.sharesChange != null && (
                            <p
                              className={`text-xs mt-1 ${metrics.engagementBreakdown.sharesChange >= 0 ? "text-green-600" : "text-red-600"}`}
                            >
                              {metrics.engagementBreakdown.sharesChange >= 0
                                ? "↑"
                                : "↓"}{" "}
                              {Math.abs(
                                metrics.engagementBreakdown.sharesChange,
                              )}
                              % this week
                            </p>
                          )}
                        </div>
                      </div>
                      <div className="space-y-3">
                        <h4 className="font-semibold">
                          Engagement by Platform
                        </h4>
                        {metrics.engagementBreakdown.byPlatform &&
                        metrics.engagementBreakdown.byPlatform.length > 0 ? (
                          metrics.engagementBreakdown.byPlatform.map(
                            (platformData: {
                              platform: string;
                              rate: number;
                            }) => {
                              const platform = findSocialPlatform(
                                platformData.platform,
                              );
                              const IconComponent = platform?.icon;
                              return (
                                <div
                                  key={platformData.platform}
                                  className="space-y-2"
                                >
                                  <div className="flex items-center justify-between">
                                    <div className="flex items-center space-x-2">
                                      {IconComponent && (
                                        <IconComponent
                                          className="w-4 h-4"
                                          style={{ color: platform?.color }}
                                        />
                                      )}
                                      <span className="text-sm font-medium">
                                        {platform?.name ??
                                          platformData.platform}
                                      </span>
                                    </div>
                                    <span className="text-sm font-semibold">
                                      {platformData.rate.toFixed(2)}%
                                    </span>
                                  </div>
                                  <Progress
                                    value={platformData.rate * 10}
                                    className="h-2"
                                  />
                                </div>
                              );
                            },
                          )
                        ) : (
                          <div className="text-center py-6">
                            <Heart className="w-10 h-10 mx-auto text-muted-foreground mb-3" />
                            <p className="text-sm text-muted-foreground">
                              Post content to see engagement analytics by
                              platform
                            </p>
                          </div>
                        )}
                      </div>
                    </>
                  ) : (
                    <div className="text-center py-12">
                      <Heart className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
                      <h4 className="font-semibold mb-2">
                        No Engagement Data Yet
                      </h4>
                      <p className="text-sm text-muted-foreground">
                        Connect your social platforms and start posting to see
                        engagement analytics
                      </p>
                    </div>
                  )}
                </CardContent>
              </Card>
            </TabsContent>

            {/* AI Insights Tab */}
            <TabsContent value="ai-insights" className="space-y-6">
              <Card className="bg-gradient-to-br from-purple-50 to-pink-100 dark:from-purple-900/20 dark:to-pink-900/20 border-purple-200">
                <CardHeader>
                  <CardTitle className="flex items-center">
                    <Brain className="w-5 h-5 mr-2 text-purple-600" />
                    AI-Powered Recommendations
                  </CardTitle>
                  <p className="text-sm text-gray-600">
                    Personalized insights to maximize your social media
                    performance
                  </p>
                </CardHeader>
                <CardContent className="space-y-4">
                  {aiInsights?.recommendations &&
                  aiInsights.recommendations.length > 0 ? (
                    aiInsights.recommendations.map(
                      (insight: AIRecommendation, idx: number) => (
                        <div
                          key={idx}
                          className={`p-4 rounded-lg border-l-4 ${
                            insight.priority === "high"
                              ? "border-red-500 bg-red-50 dark:bg-red-950/20"
                              : insight.priority === "medium"
                                ? "border-yellow-500 bg-yellow-50 dark:bg-yellow-950/20"
                                : "border-blue-500 bg-blue-50 dark:bg-blue-950/20"
                          }`}
                          data-testid={`card-ai-insight-${idx}`}
                        >
                          <div className="flex items-start justify-between">
                            <div className="flex-1">
                              <div className="flex items-center space-x-2 mb-2">
                                <h4 className="font-semibold">
                                  {insight.title}
                                </h4>
                                <Badge
                                  className={
                                    insight.priority === "high"
                                      ? "bg-red-100 text-red-800"
                                      : insight.priority === "medium"
                                        ? "bg-yellow-100 text-yellow-800"
                                        : "bg-blue-100 text-blue-800"
                                  }
                                >
                                  {insight.priority}
                                </Badge>
                              </div>
                              <p className="text-sm text-gray-700 dark:text-gray-300 mb-2">
                                {insight.description}
                              </p>
                              <div className="flex items-center justify-between">
                                <Badge variant="outline">
                                  {insight.category}
                                </Badge>
                                {insight.action && (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="text-purple-600 hover:text-purple-700"
                                    onClick={() =>
                                      insight.action &&
                                      handleAIAction(insight.action)
                                    }
                                    data-testid={`button-ai-action-${insight.action}`}
                                  >
                                    <Zap className="w-4 h-4 mr-1" />
                                    {insight.actionLabel || insight.action}
                                  </Button>
                                )}
                              </div>
                            </div>
                          </div>
                        </div>
                      ),
                    )
                  ) : (
                    <div className="text-center py-10">
                      <Brain className="w-12 h-12 mx-auto text-muted-foreground/40 mb-4" />
                      <p className="font-medium text-gray-600 dark:text-gray-400">
                        AI is learning your audience
                      </p>
                      <p className="text-sm text-muted-foreground mt-1 mb-5">
                        Post your first content and Max Booster will start
                        generating personalized insights.
                      </p>
                      <Button
                        size="sm"
                        onClick={() => setActiveTab("create")}
                        className="gap-2"
                      >
                        <Plus className="w-4 h-4" />
                        Create Your First Post
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>

              {/* AI Trend Analysis */}
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center">
                    <TrendingUp className="w-5 h-5 mr-2 text-green-600" />
                    Trending Topics &amp; Hashtags
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="space-y-3">
                    {metrics?.trendingTopics &&
                    metrics.trendingTopics.length > 0 ? (
                      metrics.trendingTopics.map(
                        (trend: TrendingTopic, idx: number) => (
                          <div
                            key={idx}
                            className="flex items-center justify-between p-3 bg-gray-50 dark:bg-gray-800 rounded-lg"
                            data-testid={`card-trending-topic-${idx}`}
                          >
                            <div className="flex-1">
                              <p className="font-semibold text-blue-600">
                                #{trend.tag}
                              </p>
                              <p className="text-xs text-gray-600">
                                {trend.volume} posts • {trend.relevance}%
                                relevant to you
                              </p>
                              <div className="flex gap-2 mt-2">
                                {trend.platforms?.map((platform: string) => (
                                  <Badge
                                    key={platform}
                                    variant="outline"
                                    className="text-xs"
                                  >
                                    {platform}
                                  </Badge>
                                ))}
                              </div>
                            </div>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => handleAddTrend(trend.tag)}
                              data-testid={`button-add-trend-${trend.tag}`}
                            >
                              <Plus className="w-4 h-4" />
                            </Button>
                          </div>
                        ),
                      )
                    ) : (
                      <div className="flex flex-col items-center py-6 text-center">
                        <TrendingUp className="w-8 h-8 mb-2 text-muted-foreground/40" />
                        <p className="text-sm text-muted-foreground">
                          Trending topics will appear as your genre data builds
                          up.
                        </p>
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>

              {/* AI Content Suggestions */}
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center">
                    <Sparkles className="w-5 h-5 mr-2 text-yellow-500" />
                    AI Content Ideas
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="space-y-3">
                    {aiInsights?.contentIdeas &&
                    aiInsights.contentIdeas.length > 0 ? (
                      aiInsights.contentIdeas.map(
                        (suggestion: ContentIdea, idx: number) => (
                          <div
                            key={idx}
                            className="flex items-start justify-between p-3 bg-gray-50 dark:bg-gray-800 rounded-lg"
                            data-testid={`card-content-idea-${idx}`}
                          >
                            <div className="flex-1">
                              <p className="font-medium text-sm mb-1">
                                {suggestion.idea}
                              </p>
                              <Badge variant="outline" className="text-xs">
                                {suggestion.platform}
                              </Badge>
                            </div>
                            <div className="text-right">
                              <div className="flex items-center space-x-1">
                                <Star className="w-4 h-4 text-yellow-500 fill-yellow-500" />
                                <span className="font-bold text-sm">
                                  {suggestion.score}
                                </span>
                              </div>
                              <p className="text-xs text-gray-600">AI Score</p>
                            </div>
                          </div>
                        ),
                      )
                    ) : (
                      <div className="text-center py-10">
                        <Sparkles className="w-12 h-12 mx-auto text-muted-foreground/40 mb-4" />
                        <p className="font-medium text-gray-600 dark:text-gray-400">
                          Ideas are on the way
                        </p>
                        <p className="text-sm text-muted-foreground mt-1 mb-5">
                          Connect your platforms and post a few times — AI will
                          generate tailored content ideas for your style.
                        </p>
                        <Button
                          size="sm"
                          onClick={() => setActiveTab("create")}
                          className="gap-2"
                        >
                          <Sparkles className="w-4 h-4" />
                          Start Creating
                        </Button>
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>
            </TabsContent>

            {/* Autopilot Tab */}
            <TabsContent value="autopilot" className="space-y-6">
              <AutopilotDashboard />

              {/* Multimodal Content Analysis for Autopilot */}
              <ContentAnalyzer />
            </TabsContent>

            <TabsContent value="press-kit" className="space-y-6">
              <PressKitTabContent />
            </TabsContent>

            <TabsContent value="radio-pitching" className="space-y-6">
              <RadioPitchingContent />
            </TabsContent>

            <TabsContent value="fan-campaigns" className="space-y-6">
              <FanCampaignsContent />
            </TabsContent>
          </Tabs>
        </div>
      )}
      <AlertDialog
        open={pendingDeleteCalendarPostId !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteCalendarPostId(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Scheduled Post</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete this scheduled post? This action
              cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => {
                if (pendingDeleteCalendarPostId !== null) {
                  deleteCalendarPostMutation.mutate(
                    pendingDeleteCalendarPostId,
                  );
                  setPendingDeleteCalendarPostId(null);
                }
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={pendingDeleteGeneratedItem !== null}
        onOpenChange={(open) => {
          if (!open && !deleteGeneratedContentMutation.isPending) {
            setPendingDeleteGeneratedItem(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete generated result?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes this saved AI result and its unshared generated media. Scheduled and published posts will not be changed.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteGeneratedContentMutation.isPending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={deleteGeneratedContentMutation.isPending}
              onClick={(event) => {
                event.preventDefault();
                if (pendingDeleteGeneratedItem) {
                  deleteGeneratedContentMutation.mutate(pendingDeleteGeneratedItem);
                }
              }}
            >
              {deleteGeneratedContentMutation.isPending ? "Deleting…" : "Delete result"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppLayout>
  );
}

interface PressKitPhoto {
  url?: string;
  caption?: string;
}

interface PressKitData {
  id?: string;
  artistName?: string;
  genres?: string[];
  shortBio?: string;
  bio?: string;
  contactEmail?: string;
  bookingEmail?: string;
  technicalRider?: string;
  socialLinks?: {
    instagram?: string;
    twitter?: string;
    youtube?: string;
    facebook?: string;
    spotify?: string;
  };
  photos?: PressKitPhoto[];
  isPublic?: boolean;
  slug?: string;
}

function PressKitTabContent() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [uploading, setUploading] = useState(false);

  const { data: pressKit, isLoading, isError } = useQuery<PressKitData | null>({
    queryKey: ["/api/press-kit"],
  });

  const updatePressKitMutation = useMutation({
    mutationFn: async (data: Record<string, unknown>) => {
      const res = await apiRequest("PUT", "/api/press-kit", data);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/press-kit"] });
      toast({
        title: "Success",
        description: "Press kit updated successfully",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Update Failed",
        description: error.message || "Could not update press kit",
        variant: "destructive",
      });
    },
  });

  const handleSave = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const formData = new FormData(e.currentTarget);
    const data = Object.fromEntries(formData.entries());

    const genres = (data.genres as string)
      .split(",")
      .map((g) => g.trim())
      .filter(Boolean);
    const socialLinks = {
      instagram: data.instagram,
      twitter: data.twitter,
      youtube: data.youtube,
      facebook: data.facebook,
      spotify: data.spotify,
    };

    updatePressKitMutation.mutate({
      ...data,
      genres,
      socialLinks,
      isPublic: pressKit?.isPublic ?? false,
    });
  };

  const handlePhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setUploading(true);
    try {
      const formData = new FormData();
      formData.append("file", file);
      formData.append("category", "press-kit");

      const res = (await uploadWithProgress(
        "/api/storage/upload",
        formData,
      )) as { file: { url: string } };
      const photoUrl = res.file.url;
      if (!photoUrl) throw new Error("The upload did not return a saved photo URL.");

      const currentPhotos = (pressKit?.photos as PressKitPhoto[]) || [];
      updatePressKitMutation.mutate({
        ...pressKit,
        photos: [...currentPhotos, { url: photoUrl, caption: "" }],
      });
    } catch (error) {
      toast({
        title: "Upload Failed",
        description: "Could not upload photo",
        variant: "destructive",
      });
    } finally {
      setUploading(false);
    }
  };

  const removePhoto = (index: number) => {
    const currentPhotos = [...(pressKit?.photos ?? [])];
    currentPhotos.splice(index, 1);
    updatePressKitMutation.mutate({ ...pressKit, photos: currentPhotos });
  };

  const copyPublicLink = async () => {
    if (pressKit?.slug) {
      const url = `${window.location.origin}/epk/${pressKit.slug}`;
      try {
        await navigator.clipboard.writeText(url);
        toast({
          title: "Link Copied",
          description: "Public EPK link copied to clipboard",
        });
      } catch {
        toast({
          title: "Copy Failed",
          description: "The browser could not copy the public EPK link.",
          variant: "destructive",
        });
      }
    }
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-12">
        <RefreshCw className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  if (isError) {
    return <p role="alert" className="text-destructive">The press kit could not be loaded. Please retry before editing.</p>;
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold tracking-tight">
            Electronic Press Kit (EPK)
          </h2>
          <p className="text-muted-foreground">
            Build your professional artist profile for promoters and press.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {pressKit?.isPublic && (
            <Button variant="outline" size="sm" onClick={copyPublicLink}>
              <Copy className="mr-2 h-4 w-4" />
              Copy Public Link
            </Button>
          )}
        </div>
      </div>

      <form
        key={pressKit?.id ?? "new"}
        onSubmit={handleSave}
        className="space-y-6"
      >
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 space-y-6">
            <Card>
              <CardHeader>
                <CardTitle>Artist Details</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="artistName">Artist Name</Label>
                    <Input
                      id="artistName"
                      name="artistName"
                      defaultValue={pressKit?.artistName}
                      placeholder="Stage Name"
                      required
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="genres">Genres</Label>
                    <Input
                      id="genres"
                      name="genres"
                      defaultValue={pressKit?.genres?.join(", ")}
                      placeholder="Indie, Rock, Pop"
                    />
                  </div>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="shortBio">Short Bio (One Liner)</Label>
                  <Input
                    id="shortBio"
                    name="shortBio"
                    defaultValue={pressKit?.shortBio}
                    placeholder="A brief catchy description"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="bio">Full Biography</Label>
                  <Textarea
                    id="bio"
                    name="bio"
                    defaultValue={pressKit?.bio}
                    placeholder="Your full story..."
                    className="min-h-[150px]"
                  />
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="flex flex-row items-center justify-between">
                <CardTitle>Photo Gallery</CardTitle>
                <div className="relative">
                  <Input
                    type="file"
                    id="photo-upload"
                    className="hidden"
                    accept="image/*"
                    onChange={handlePhotoUpload}
                    disabled={uploading}
                  />
                  <Label
                    htmlFor="photo-upload"
                    className={`cursor-pointer inline-flex items-center justify-center rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 bg-primary text-primary-foreground hover:bg-primary/90 h-9 px-3 ${uploading ? "opacity-50" : ""}`}
                  >
                    {uploading ? (
                      <RefreshCw className="mr-2 h-4 w-4 animate-spin" />
                    ) : (
                      <Plus className="mr-2 h-4 w-4" />
                    )}
                    Add Photo
                  </Label>
                </div>
              </CardHeader>
              <CardContent>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                  {pressKit?.photos?.map(
                    (photo: PressKitPhoto, index: number) => (
                      <div
                        key={index}
                        className="group relative aspect-square rounded-md overflow-hidden border"
                      >
                        <img
                          src={photo.url}
                          alt="Press"
                          className="h-full w-full object-cover"
                        />
                        <button
                          type="button"
                          onClick={() => removePhoto(index)}
                          className="absolute top-2 right-2 p-1.5 bg-red-600 text-white rounded-full opacity-0 group-hover:opacity-100 transition-opacity"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    ),
                  )}
                  {(!pressKit?.photos || pressKit.photos.length === 0) && (
                    <div className="col-span-full py-8 text-center border-2 border-dashed rounded-lg text-muted-foreground">
                      No photos added yet.
                    </div>
                  )}
                </div>
              </CardContent>
            </Card>
          </div>

          <div className="space-y-6">
            <Card>
              <CardHeader>
                <CardTitle>Contact &amp; Booking</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="contactEmail">Contact Email</Label>
                  <Input
                    id="contactEmail"
                    name="contactEmail"
                    type="email"
                    defaultValue={pressKit?.contactEmail}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="bookingEmail">Booking Email</Label>
                  <Input
                    id="bookingEmail"
                    name="bookingEmail"
                    type="email"
                    defaultValue={pressKit?.bookingEmail}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="technicalRider">
                    Technical Rider (Link or Text)
                  </Label>
                  <Textarea
                    id="technicalRider"
                    name="technicalRider"
                    defaultValue={pressKit?.technicalRider}
                    placeholder="Technical requirements..."
                  />
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Social Links</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="space-y-2">
                  <Label>Instagram</Label>
                  <Input
                    name="instagram"
                    defaultValue={pressKit?.socialLinks?.instagram}
                    placeholder="URL"
                  />
                </div>
                <div className="space-y-2">
                  <Label>Twitter/X</Label>
                  <Input
                    name="twitter"
                    defaultValue={pressKit?.socialLinks?.twitter}
                    placeholder="URL"
                  />
                </div>
                <div className="space-y-2">
                  <Label>YouTube</Label>
                  <Input
                    name="youtube"
                    defaultValue={pressKit?.socialLinks?.youtube}
                    placeholder="URL"
                  />
                </div>
                <div className="space-y-2">
                  <Label>Spotify</Label>
                  <Input
                    name="spotify"
                    defaultValue={pressKit?.socialLinks?.spotify}
                    placeholder="URL"
                  />
                </div>
              </CardContent>
            </Card>

            <div className="flex items-center justify-between p-4 bg-muted/30 rounded-lg border border-dashed">
              <div className="flex flex-col">
                <span className="font-medium">Public Visibility</span>
                <span className="text-xs text-muted-foreground">
                  Make your EPK public
                </span>
              </div>
              <Switch
                checked={pressKit?.isPublic}
                onCheckedChange={(checked) =>
                  updatePressKitMutation.mutate({
                    ...pressKit,
                    isPublic: checked,
                  })
                }
              />
            </div>

            <Button
              type="submit"
              className="w-full"
              disabled={updatePressKitMutation.isPending}
            >
              {updatePressKitMutation.isPending && (
                <RefreshCw className="mr-2 h-4 w-4 animate-spin" />
              )}
              Save Press Kit
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}

// ============================================================================
// RADIO / DJ / BLOG PITCHING CONTENT
// ============================================================================

interface RadioPitchItem {
  id: string;
  trackTitle: string;
  targetName: string;
  targetType: string;
  pitchNote?: string;
  featureUrl?: string;
  status: string;
}

interface RadioPitchStats {
  total: number;
  radio: number;
  blog: number;
  dj: number;
  podcast: number;
  features: number;
  pending: number;
}

function RadioPitchingContent() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [isNewOpen, setIsNewOpen] = useState(false);
  const [filterType, setFilterType] = useState("all");
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [newPitch, setNewPitch] = useState({
    trackTitle: "",
    targetName: "",
    targetType: "radio",
    contactEmail: "",
    contactUrl: "",
    genre: "",
    pitchNote: "",
    demoUrl: "",
  });

  const { data: pitches = [], isLoading } = useQuery<RadioPitchItem[]>({
    queryKey: ["/api/radio-pitches"],
  });
  const { data: stats } = useQuery<RadioPitchStats>({
    queryKey: ["/api/radio-pitches/stats"],
  });

  const createMutation = useMutation({
    mutationFn: async (data: Record<string, unknown>) => {
      const res = await apiRequest("POST", "/api/radio-pitches", data);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/radio-pitches"] });
      queryClient.invalidateQueries({ queryKey: ["/api/radio-pitches/stats"] });
      setIsNewOpen(false);
      setNewPitch({
        trackTitle: "",
        targetName: "",
        targetType: "radio",
        contactEmail: "",
        contactUrl: "",
        genre: "",
        pitchNote: "",
        demoUrl: "",
      });
      toast({
        title: "Pitch Tracked",
        description: "Your outreach has been logged.",
      });
    },
    onError: (error: Error) => toast({
      title: "Pitch Not Saved",
      description: error.message || "Could not log outreach. Your form has been kept.",
      variant: "destructive",
    }),
  });

  const updateStatusMutation = useMutation({
    mutationFn: async ({ id, status }: { id: string; status: string }) => {
      const res = await apiRequest("PUT", `/api/radio-pitches/${id}`, {
        status,
      });
      return res.json();
    },
    onMutate: ({ id }) => setUpdatingId(id),
    onSettled: () => setUpdatingId(null),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/radio-pitches"] });
      queryClient.invalidateQueries({ queryKey: ["/api/radio-pitches/stats"] });
    },
    onError: (error: Error) => toast({
      title: "Pitch Status Not Saved",
      description: error.message || "Could not update the pitch status.",
      variant: "destructive",
    }),
  });

  const filteredPitches =
    filterType === "all"
      ? pitches
      : pitches.filter(
          (p: RadioPitchItem) => p.targetType === filterType,
        );

  const typeColors: Record<string, string> = {
    radio: "bg-blue-100 text-blue-700",
    dj: "bg-purple-100 text-purple-700",
    blog: "bg-green-100 text-green-700",
    podcast: "bg-orange-100 text-orange-700",
    magazine: "bg-pink-100 text-pink-700",
  };


  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
        {[
          { label: "Total Pitches", value: stats?.total || 0 },
          { label: "Radio", value: stats?.radio || 0, color: "text-blue-600" },
          { label: "Blogs", value: stats?.blog || 0, color: "text-green-600" },
          { label: "DJs", value: stats?.dj || 0, color: "text-purple-600" },
          {
            label: "Featured",
            value: stats?.features || 0,
            color: "text-yellow-600",
          },
        ].map((s, i) => (
          <Card key={i}>
            <CardContent className="p-3 text-center">
              <p className={`text-xl font-bold ${s.color || ""}`}>{s.value}</p>
              <p className="text-xs text-gray-500">{s.label}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      <Card>
        <CardHeader>
          <div className="flex items-center justify-between flex-wrap gap-3">
            <CardTitle className="text-base flex items-center gap-2">
              <Radio className="w-5 h-5 text-blue-600" />
              Radio, Blog &amp; Press Outreach
            </CardTitle>
            <div className="flex items-center gap-2">
              <div className="flex gap-1 flex-wrap">
                {["all", "radio", "dj", "blog", "podcast", "magazine"].map(
                  (t) => (
                    <button
                      key={t}
                      onClick={() => setFilterType(t)}
                      className={`px-2 py-1 rounded text-xs font-medium transition-colors ${filterType === t ? "bg-blue-600 text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200"}`}
                    >
                      {t}
                    </button>
                  ),
                )}
              </div>
              <Dialog open={isNewOpen} onOpenChange={setIsNewOpen}>
                <DialogTrigger asChild>
                  <Button size="sm" className="gradient-bg">
                    <Plus className="w-4 h-4 mr-1" />
                    Track Pitch
                  </Button>
                </DialogTrigger>
                <DialogContent className="max-w-lg">
                  <DialogHeader>
                    <DialogTitle>Track Outreach</DialogTitle>
                    <DialogDescription>
                      Log a radio, DJ, blog, or press pitch
                    </DialogDescription>
                  </DialogHeader>
                  <div className="space-y-3">
                    <div>
                      <Label>Track / Release</Label>
                      <Input
                        placeholder="What you're pitching"
                        value={newPitch.trackTitle}
                        onChange={(e) =>
                          setNewPitch({
                            ...newPitch,
                            trackTitle: e.target.value,
                          })
                        }
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <Label>Target Name</Label>
                        <Input
                          placeholder="Station, blog, DJ name..."
                          value={newPitch.targetName}
                          onChange={(e) =>
                            setNewPitch({
                              ...newPitch,
                              targetName: e.target.value,
                            })
                          }
                        />
                      </div>
                      <div>
                        <Label>Type</Label>
                        <Select
                          value={newPitch.targetType}
                          onValueChange={(v) =>
                            setNewPitch({ ...newPitch, targetType: v })
                          }
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {[
                              "radio",
                              "dj",
                              "blog",
                              "podcast",
                              "magazine",
                              "influencer",
                              "other",
                            ].map((t) => (
                              <SelectItem key={t} value={t}>
                                {t}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <Label>Contact Email</Label>
                        <Input
                          type="email"
                          value={newPitch.contactEmail}
                          onChange={(e) =>
                            setNewPitch({
                              ...newPitch,
                              contactEmail: e.target.value,
                            })
                          }
                        />
                      </div>
                      <div>
                        <Label>Website / Submit Link</Label>
                        <Input
                          placeholder="https://..."
                          value={newPitch.contactUrl}
                          onChange={(e) =>
                            setNewPitch({
                              ...newPitch,
                              contactUrl: e.target.value,
                            })
                          }
                        />
                      </div>
                    </div>
                    <div>
                      <Label>Genre</Label>
                      <Input
                        placeholder={"Hip-Hop, R&B, Pop..."}
                        value={newPitch.genre}
                        onChange={(e) =>
                          setNewPitch({ ...newPitch, genre: e.target.value })
                        }
                      />
                    </div>
                    <div>
                      <Label>Demo / Stream Link</Label>
                      <Input
                        placeholder="SoundCloud, Spotify, Drive..."
                        value={newPitch.demoUrl}
                        onChange={(e) =>
                          setNewPitch({ ...newPitch, demoUrl: e.target.value })
                        }
                      />
                    </div>
                    <div>
                      <Label>Pitch Note</Label>
                      <Textarea
                        placeholder="Brief pitch message..."
                        value={newPitch.pitchNote}
                        onChange={(e) =>
                          setNewPitch({
                            ...newPitch,
                            pitchNote: e.target.value,
                          })
                        }
                        className="h-20"
                      />
                    </div>
                    <Button
                      className="w-full gradient-bg"
                      onClick={() => createMutation.mutate(newPitch)}
                      disabled={
                        !newPitch.trackTitle ||
                        !newPitch.targetName ||
                        createMutation.isPending
                      }
                    >
                      {createMutation.isPending ? "Saving..." : "Track Pitch"}
                    </Button>
                  </div>
                </DialogContent>
              </Dialog>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="space-y-3 py-2">
              {[1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="flex items-center justify-between p-3 border border-gray-200 dark:border-gray-700 rounded-lg"
                >
                  <div className="flex-1 space-y-2">
                    <div className="flex items-center gap-2">
                      <Skeleton className="h-4 w-32" />
                      <Skeleton className="h-5 w-16 rounded-full" />
                    </div>
                    <Skeleton className="h-3 w-24" />
                  </div>
                  <Skeleton className="h-7 w-20 rounded" />
                </div>
              ))}
            </div>
          ) : filteredPitches.length === 0 ? (
            <div className="text-center py-12">
              <Newspaper className="w-12 h-12 mx-auto mb-3 text-gray-300" />
              <p className="text-gray-500">No outreach tracked yet.</p>
              <p className="text-sm text-gray-400 mt-1">
                Track every radio, blog, DJ, and press pitch in one place.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {filteredPitches.map((p: RadioPitchItem) => (
                <div
                  key={p.id}
                  className="flex items-center justify-between p-3 border border-gray-200 dark:border-gray-700 rounded-lg"
                >
                  <div className="flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-medium text-sm">
                        {p.trackTitle}
                      </span>
                      <span className="text-gray-400 text-sm">→</span>
                      <span className="text-sm text-gray-700 dark:text-gray-300">
                        {p.targetName}
                      </span>
                      <Badge
                        className={`text-xs ${typeColors[p.targetType] || "bg-gray-100"}`}
                      >
                        {p.targetType}
                      </Badge>
                    </div>
                    {p.pitchNote && (
                      <p className="text-xs text-gray-400 mt-1 line-clamp-1">
                        {p.pitchNote}
                      </p>
                    )}
                    {p.featureUrl && (
                      <a
                        href={p.featureUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-xs text-green-500 hover:underline mt-1 inline-flex items-center gap-1"
                      >
                        <CheckCircle2 className="w-3 h-3" />
                        Featured
                      </a>
                    )}
                  </div>
                  <div className="flex items-center gap-2 ml-3">
                    <Select
                      value={p.status}
                      onValueChange={(v) =>
                        updateStatusMutation.mutate({ id: p.id, status: v })
                      }
                      disabled={updatingId === p.id}
                    >
                      <SelectTrigger className="w-36 h-8 text-xs">
                        {updatingId === p.id ? (
                          <RefreshCw className="w-3 h-3 animate-spin mr-1" />
                        ) : null}
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {[
                          "draft",
                          "submitted",
                          "under_review",
                          "following_up",
                          "featured",
                          "declined",
                        ].map((s) => (
                          <SelectItem key={s} value={s}>
                            {s.replace("_", " ")}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

// ============================================================================
// FAN EMAIL CAMPAIGNS CONTENT
// ============================================================================

interface FanCampaignItem {
  id: string;
  name: string;
  subject: string;
  campaignType?: string;
  status: string;
  recipientCount: number;
  openCount: number;
}

interface FanCampaignStats {
  totalCampaigns: number;
  sent: number;
  totalSubscribers: number;
  avgOpenRate: number;
}

function FanCampaignsContent() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [isNewOpen, setIsNewOpen] = useState(false);
  const [newCampaign, setNewCampaign] = useState({
    name: "",
    subject: "",
    body: "",
    campaignType: "newsletter",
  });
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const { data: campaigns = [], isLoading } = useQuery<FanCampaignItem[]>({
    queryKey: ["/api/fan-campaigns"],
  });
  const { data: stats } = useQuery<FanCampaignStats>({
    queryKey: ["/api/fan-campaigns/stats"],
  });

  const createMutation = useMutation({
    mutationFn: async (data: Record<string, unknown>) => {
      const res = await apiRequest("POST", "/api/fan-campaigns", data);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/fan-campaigns"] });
      queryClient.invalidateQueries({ queryKey: ["/api/fan-campaigns/stats"] });
      setIsNewOpen(false);
      setNewCampaign({
        name: "",
        subject: "",
        body: "",
        campaignType: "newsletter",
      });
      toast({
        title: "Campaign Created",
        description: "Draft saved. Ready to send.",
      });
    },
    onError: (error: Error) => toast({
      title: "Campaign Not Saved",
      description: error.message || "Could not save the campaign. Your form has been kept.",
      variant: "destructive",
    }),
  });

  const sendMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await apiRequest("POST", `/api/fan-campaigns/${id}/send`);
      return res.json();
    },
    onMutate: (id) => setSendingId(id),
    onSettled: () => setSendingId(null),
    onSuccess: (data: Record<string, unknown>) => {
      queryClient.invalidateQueries({ queryKey: ["/api/fan-campaigns"] });
      queryClient.invalidateQueries({ queryKey: ["/api/fan-campaigns/stats"] });
      toast({
        title: "Campaign processed",
        description: `${data.acceptedCount ?? 0} accepted by email provider; ${data.pendingCount ?? 0} pending; ${data.unknownCount ?? 0} need reconciliation. Acceptance is not delivery.`,
      });
    },
    onError: () =>
      toast({
        title: "Send Failed",
        description: "Could not send campaign. Please try again.",
        variant: "destructive",
      }),
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      await apiRequest("DELETE", `/api/fan-campaigns/${id}`);
    },
    onMutate: (id) => setDeletingId(id),
    onSettled: () => setDeletingId(null),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/fan-campaigns"] });
      queryClient.invalidateQueries({ queryKey: ["/api/fan-campaigns/stats"] });
    },
    onError: (error: Error) => toast({
      title: "Campaign Not Deleted",
      description: error.message || "Could not delete the campaign.",
      variant: "destructive",
    }),
  });

  const TEMPLATES = [
    {
      name: "New Release",
      subject: "🎵 New Music Out Now!",
      body: "Hey [Fan Name],\n\nI just dropped something new and I couldn't wait to share it with you...\n\n[Your message here]\n\nStream it now: [Link]\n\nAlways grateful,\n[Artist Name]",
    },
    {
      name: "Show Announcement",
      subject: "🎤 I'm coming to [City]!",
      body: "What's good [Fan Name],\n\nI'm hitting the road and [City] is on the list!\n\nDate: [Date]\nVenue: [Venue]\n\nGet your tickets before they sell out: [Link]\n\nSee you there,\n[Artist Name]",
    },
    {
      name: "Exclusive Update",
      subject: "🔒 For My Day Ones Only",
      body: "Hey [Fan Name],\n\nI wanted to share something exclusive with my inner circle before anyone else hears it...\n\n[Your update]\n\nAppreciate you riding with me.\n\n— [Artist Name]",
    },
  ];

  const statusColors: Record<string, string> = {
    draft: "bg-gray-100 text-gray-600",
    scheduled: "bg-blue-100 text-blue-700",
    sent: "bg-green-100 text-green-700",
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {[
          { label: "Total Campaigns", value: stats?.totalCampaigns || 0 },
          { label: "Historical sent (unverified)", value: stats?.sent || 0, color: "text-green-600" },
          {
            label: "Total Subscribers",
            value: stats?.totalSubscribers || 0,
            color: "text-blue-600",
          },
          {
            label: "Historical open rate (unverified)",
            value: `${stats?.avgOpenRate || 0}%`,
            color: "text-purple-600",
          },
        ].map((s, i) => (
          <Card key={i}>
            <CardContent className="p-4 text-center">
              <p className={`text-2xl font-bold mt-1 ${s.color || ""}`}>
                {s.value}
              </p>
              <p className="text-xs text-gray-500">{s.label}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2">
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between">
                <CardTitle className="text-base flex items-center gap-2">
                  <Mail className="w-5 h-5 text-blue-600" />
                  Fan Email Campaigns
                </CardTitle>
                <Dialog open={isNewOpen} onOpenChange={setIsNewOpen}>
                  <DialogTrigger asChild>
                    <Button size="sm" className="gradient-bg">
                      <Plus className="w-4 h-4 mr-1" />
                      New Campaign
                    </Button>
                  </DialogTrigger>
                  <DialogContent className="max-w-2xl max-h-[80vh] overflow-y-auto">
                    <DialogHeader>
                      <DialogTitle>Create Fan Campaign</DialogTitle>
                      <DialogDescription>
                        Write an email campaign to send to your fans
                      </DialogDescription>
                    </DialogHeader>
                    <div className="space-y-4">
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <Label>Campaign Name</Label>
                          <Input
                            placeholder="e.g. April Newsletter"
                            value={newCampaign.name}
                            onChange={(e) =>
                              setNewCampaign({
                                ...newCampaign,
                                name: e.target.value,
                              })
                            }
                          />
                        </div>
                        <div>
                          <Label>Type</Label>
                          <Select
                            value={newCampaign.campaignType}
                            onValueChange={(v) =>
                              setNewCampaign({
                                ...newCampaign,
                                campaignType: v,
                              })
                            }
                          >
                            <SelectTrigger>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {[
                                "newsletter",
                                "release_announcement",
                                "show_announcement",
                                "exclusive",
                                "merchandise",
                                "other",
                              ].map((t) => (
                                <SelectItem key={t} value={t}>
                                  {t.replace("_", " ")}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      </div>
                      <div>
                        <Label>Subject Line</Label>
                        <Input
                          placeholder="Something that makes fans want to open it..."
                          value={newCampaign.subject}
                          onChange={(e) =>
                            setNewCampaign({
                              ...newCampaign,
                              subject: e.target.value,
                            })
                          }
                        />
                      </div>
                      <div>
                        <Label>Message</Label>
                        <Textarea
                          className="min-h-[200px] font-mono text-sm mt-1"
                          placeholder="Write your message here. Use [Fan Name] and [Artist Name] as placeholders..."
                          value={newCampaign.body}
                          onChange={(e) =>
                            setNewCampaign({
                              ...newCampaign,
                              body: e.target.value,
                            })
                          }
                        />
                      </div>
                      <Button
                        className="w-full gradient-bg"
                        onClick={() => createMutation.mutate(newCampaign)}
                        disabled={
                          !newCampaign.name ||
                          !newCampaign.subject ||
                          !newCampaign.body ||
                          createMutation.isPending
                        }
                      >
                        {createMutation.isPending
                          ? "Saving..."
                          : "Save as Draft"}
                      </Button>
                    </div>
                  </DialogContent>
                </Dialog>
              </div>
            </CardHeader>
            <CardContent>
              {isLoading ? (
                <div className="space-y-3 py-2">
                  {[1, 2, 3].map((i) => (
                    <div
                      key={i}
                      className="p-4 border border-gray-200 dark:border-gray-700 rounded-lg space-y-3"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex-1 space-y-2">
                          <div className="flex items-center gap-2">
                            <Skeleton className="h-4 w-40" />
                            <Skeleton className="h-5 w-14 rounded-full" />
                          </div>
                          <Skeleton className="h-3 w-56" />
                        </div>
                        <Skeleton className="h-7 w-16 rounded" />
                      </div>
                    </div>
                  ))}
                </div>
              ) : campaigns.length === 0 ? (
                <div className="text-center py-12">
                  <Mail className="w-12 h-12 mx-auto mb-3 text-gray-300" />
                  <p className="text-gray-500">No campaigns yet.</p>
                  <p className="text-sm text-gray-400 mt-1">
                    Create your first fan email campaign and build your direct
                    connection with fans.
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {campaigns.map((c: FanCampaignItem) => (
                    <div
                      key={c.id}
                      className="p-4 border border-gray-200 dark:border-gray-700 rounded-lg"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <p className="font-medium text-sm">{c.name}</p>
                            <Badge
                              className={`text-xs ${statusColors[c.status] || "bg-gray-100"}`}
                            >
                              {c.status === "sent" ? "historical — unverified" : c.status}
                            </Badge>
                            <Badge variant="outline" className="text-xs">
                              {c.campaignType?.replace("_", " ")}
                            </Badge>
                          </div>
                          <p className="text-xs text-gray-500 mt-1">
                            Subject: {c.subject}
                          </p>
                          {c.status === "sent" && (
                            <div className="flex gap-4 mt-2 text-xs text-gray-500">
                              <span>📬 {c.recipientCount} historical recipients (unverified)</span>
                              <span>👁 {c.openCount} opens</span>
                              <span>
                                📈{" "}
                                {c.recipientCount > 0
                                  ? Math.round(
                                      (c.openCount / c.recipientCount) * 100,
                                    )
                                  : 0}
                                % open rate
                              </span>
                            </div>
                          )}
                        </div>
                        <div className="flex gap-2 flex-shrink-0">
                          {c.status === "draft" && (
                            <Button
                              size="sm"
                              onClick={() => sendMutation.mutate(c.id)}
                              disabled={sendingId === c.id}
                            >
                              {sendingId === c.id ? (
                                <RefreshCw className="w-3 h-3 mr-1 animate-spin" />
                              ) : (
                                <Send className="w-3 h-3 mr-1" />
                              )}
                              {sendingId === c.id ? "Processing…" : "Send / resume"}
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-red-400"
                            disabled={deletingId === c.id}
                            onClick={() => deleteMutation.mutate(c.id)}
                          >
                            {deletingId === c.id ? (
                              <RefreshCw className="w-3 h-3 animate-spin" />
                            ) : (
                              "×"
                            )}
                          </Button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        <div>
          <Card>
            <CardHeader>
              <CardTitle className="text-sm">✉️ Email Templates</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="space-y-3">
                {TEMPLATES.map((t, i) => (
                  <div
                    key={i}
                    className="p-3 bg-gray-50 dark:bg-gray-800 rounded-lg cursor-pointer hover:bg-blue-50 dark:hover:bg-blue-900/20 transition-colors"
                    onClick={() => {
                      setNewCampaign({
                        ...newCampaign,
                        name: t.name,
                        subject: t.subject,
                        body: t.body,
                      });
                      setIsNewOpen(true);
                    }}
                  >
                    <p className="text-sm font-medium">{t.name}</p>
                    <p className="text-xs text-gray-500 mt-0.5 line-clamp-2">
                      {t.subject}
                    </p>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>

          <Card className="mt-4">
            <CardHeader>
              <CardTitle className="text-sm">
                📊 Tips for High Open Rates
              </CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2 text-xs text-gray-600 dark:text-gray-400">
                <li>✅ Use your artist name in the sender field</li>
                <li>✅ Keep subject lines under 50 characters</li>
                <li>✅ Send on Tuesday or Thursday mornings</li>
                <li>✅ Personalize with fan name placeholders</li>
                <li>✅ Include one clear call-to-action link</li>
                <li>✅ Make them feel like inner circle access</li>
              </ul>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
