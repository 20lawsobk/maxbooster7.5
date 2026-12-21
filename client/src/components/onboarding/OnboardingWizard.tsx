import { useState, useEffect, useRef } from "react";
import { useMutation } from "@tanstack/react-query";
import { motion, AnimatePresence } from "framer-motion";
import confetti from "canvas-confetti";
import { apiRequest } from "@/lib/queryClient";
import { useAuth } from "@/hooks/useAuth";
import {
  createLocalPreview,
  revokeLocalPreview,
  uploadImageFile,
} from "@/lib/imageUpload";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import {
  Music,
  Users,
  Headphones,
  Building2,
  Briefcase,
  ArrowRight,
  ArrowLeft,
  Check,
  Sparkles,
  Target,
  Share2,
  DollarSign,
  Mic2,
  BarChart3,
  Zap,
  Trophy,
  Star,
  Crown,
  Flame,
  Shield,
  Rocket,
  Gift,
  Camera,
  Upload,
} from "lucide-react";

type Persona = "artist" | "producer" | "label" | "manager";
type ExperienceLevel = "beginner" | "intermediate" | "advanced";
type Goal =
  | "produce"
  | "distribute"
  | "social"
  | "advertising"
  | "marketplace"
  | "analytics"
  | "royalties";

interface OnboardingData {
  profile: {
    firstName: string;
    lastName: string;
    artistName: string;
    bio: string;
    website: string;
    location: string;
    genres: string[];
    avatarUrl: string | null;
  };
  persona: Persona | null;
  experienceLevel: ExperienceLevel | null;
  goals: Goal[];
  preferSimplifiedView: boolean;
}

interface OnboardingWizardProps {
  onComplete: (data: OnboardingData) => void;
}

export function buildOnboardingPersistencePayload(
  data: OnboardingData,
) {
  return {
    firstName: data.profile.firstName,
    lastName: data.profile.lastName,
    artistName: data.profile.artistName,
    bio: data.profile.bio,
    website: data.profile.website,
    location: data.profile.location,
    genres: data.profile.genres,
    persona: data.persona,
    goals: data.goals,
    experienceLevel: data.experienceLevel,
    preferSimplifiedView: data.experienceLevel === "beginner",
  };
}

const STEP_XP = [150, 150, 200, 100, 250];
const TOTAL_XP = STEP_XP.reduce((a, b) => a + b, 0);

const RANKS = [
  {
    min: 0,
    label: "Newcomer",
    icon: Star,
    color: "from-slate-500 to-slate-400",
    textColor: "text-slate-400",
  },
  {
    min: 150,
    label: "Rising Artist",
    icon: Flame,
    color: "from-blue-600 to-cyan-400",
    textColor: "text-cyan-400",
  },
  {
    min: 350,
    label: "Pro Creator",
    icon: Shield,
    color: "from-purple-600 to-pink-400",
    textColor: "text-purple-400",
  },
  {
    min: 450,
    label: "Legend",
    icon: Crown,
    color: "from-yellow-500 to-orange-400",
    textColor: "text-yellow-400",
  },
];

const ACHIEVEMENTS = [
  {
    atStep: 0,
    title: "Profile Started",
    desc: "Your account identity is ready.",
    icon: Star,
    color: "text-blue-400",
  },
  {
    atStep: 1,
    title: "Identity Confirmed",
    desc: "You chose your place in music.",
    icon: Target,
    color: "text-purple-400",
  },
  {
    atStep: 2,
    title: "Goals Locked In",
    desc: "Your priorities are documented.",
    icon: Zap,
    color: "text-yellow-400",
  },
  {
    atStep: 3,
    title: "Level Assessed",
    desc: "Your experience level is saved.",
    icon: Rocket,
    color: "text-green-400",
  },
  {
    atStep: 4,
    title: "Ready to Launch",
    desc: "Your profile is complete.",
    icon: Rocket,
    color: "text-green-400",
  },
];

const personas = [
  {
    value: "artist" as Persona,
    label: "Solo Artist",
    icon: Music,
    description: "Independent musician creating your own music",
    class: "The Performer",
    color: "from-purple-600 to-pink-500",
    border: "border-purple-500/40 hover:border-purple-400",
    features: ["Music distribution", "Social autopilot", "Analytics"],
  },
  {
    value: "producer" as Persona,
    label: "Producer",
    icon: Headphones,
    description: "Creating beats and producing tracks",
    class: "The Architect",
    color: "from-blue-600 to-cyan-500",
    border: "border-blue-500/40 hover:border-blue-400",
    features: ["Beat marketplace", "Studio DAW", "Collaboration"],
  },
  {
    value: "label" as Persona,
    label: "Record Label",
    icon: Building2,
    description: "Managing multiple artists and releases",
    class: "The Empire",
    color: "from-orange-600 to-yellow-500",
    border: "border-orange-500/40 hover:border-orange-400",
    features: ["Multi-artist dashboard", "Royalty splits", "Catalog"],
  },
  {
    value: "manager" as Persona,
    label: "Artist Manager",
    icon: Briefcase,
    description: "Growing and managing artist careers",
    class: "The Strategist",
    color: "from-green-600 to-emerald-400",
    border: "border-green-500/40 hover:border-green-400",
    features: ["Campaign management", "Financial tracking", "Team tools"],
  },
];

const experienceLevels = [
  {
    value: "beginner" as ExperienceLevel,
    label: "Rookie",
    sublabel: "Just starting out",
    xpBonus: "+10 XP Guidance Bonus",
    icon: Star,
  },
  {
    value: "intermediate" as ExperienceLevel,
    label: "Established",
    sublabel: "Released music before",
    xpBonus: "+10 XP Experience Bonus",
    icon: Shield,
  },
  {
    value: "advanced" as ExperienceLevel,
    label: "Veteran",
    sublabel: "Industry professional",
    xpBonus: "+10 XP Pro Bonus",
    icon: Crown,
  },
];

const goals = [
  { value: "produce" as Goal, label: "Produce & Record", icon: Mic2, xp: 30 },
  {
    value: "distribute" as Goal,
    label: "Distribute Music",
    icon: Share2,
    xp: 30,
  },
  { value: "social" as Goal, label: "Grow Social Media", icon: Users, xp: 30 },
  {
    value: "advertising" as Goal,
    label: "Run Ad Campaigns",
    icon: Target,
    xp: 30,
  },
  {
    value: "marketplace" as Goal,
    label: "Sell on Marketplace",
    icon: DollarSign,
    xp: 30,
  },
  {
    value: "analytics" as Goal,
    label: "Track Analytics",
    icon: BarChart3,
    xp: 30,
  },
  {
    value: "royalties" as Goal,
    label: "Collect Royalties",
    icon: Trophy,
    xp: 30,
  },
];

const profileGenres = [
  { value: "hip-hop", label: "Hip-Hop / Rap" },
  { value: "pop", label: "Pop" },
  { value: "rnb", label: "R&B / Soul" },
  { value: "rock", label: "Rock" },
  { value: "electronic", label: "Electronic" },
  { value: "indie", label: "Indie" },
  { value: "jazz", label: "Jazz" },
  { value: "country", label: "Country" },
  { value: "latin", label: "Latin" },
  { value: "other", label: "Other" },
];

function getRank(xp: number) {
  return [...RANKS].reverse().find((r) => xp >= r.min) ?? RANKS[0];
}

function XPBar({ xp, total }: { xp: number; total: number }) {
  const pct = Math.round((xp / (total || 1)) * 100);
  const rank = getRank(xp);
  const RankIcon = rank.icon;
  return (
    <div className="w-full">
      <div className="flex items-center justify-between mb-1">
        <div className="flex items-center gap-1.5">
          <RankIcon className={cn("w-3.5 h-3.5", rank.textColor)} />
          <span className={cn("text-xs font-bold", rank.textColor)}>
            {rank.label}
          </span>
        </div>
        <span className="text-xs text-white/60">
          {xp} / {total} XP
        </span>
      </div>
      <div className="h-2.5 bg-white/10 rounded-full overflow-hidden">
        <motion.div
          className={cn("h-full rounded-full bg-gradient-to-r", rank.color)}
          initial={{ width: 0 }}
          animate={{ width: `${pct}%` }}
          transition={{ duration: 0.6, ease: "easeOut" }}
        />
      </div>
    </div>
  );
}

function AchievementToast({
  achievement,
  onDone,
}: {
  achievement: (typeof ACHIEVEMENTS)[0];
  onDone: () => void;
}) {
  const Icon = achievement.icon;
  useEffect(() => {
    const t = setTimeout(onDone, 2800);
    return () => clearTimeout(t);
  }, [onDone]);
  return (
    <motion.div
      initial={{ opacity: 0, y: -40, scale: 0.9 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: -20, scale: 0.9 }}
      className="fixed top-6 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 bg-black/90 border border-yellow-500/40 rounded-2xl px-5 py-3 shadow-2xl shadow-yellow-500/10"
    >
      <div className="w-9 h-9 rounded-full bg-yellow-500/20 flex items-center justify-center">
        <Icon className={cn("w-5 h-5", achievement.color)} />
      </div>
      <div>
        <p className="text-xs text-yellow-400 font-bold tracking-wider uppercase">
          Achievement Unlocked
        </p>
        <p className="text-sm text-white font-semibold">{achievement.title}</p>
        <p className="text-xs text-white/50">{achievement.desc}</p>
      </div>
      <Gift className="w-4 h-4 text-yellow-400 animate-pulse ml-1" />
    </motion.div>
  );
}

function XPGain({ amount }: { amount: number }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 0, scale: 0.8 }}
      animate={{
        opacity: [0, 1, 1, 0],
        y: [-10, -40, -60, -80],
        scale: [0.8, 1.2, 1, 0.8],
      }}
      transition={{ duration: 1.4, ease: "easeOut" }}
      className="fixed top-1/2 left-1/2 -translate-x-1/2 pointer-events-none z-50"
    >
      <span className="text-2xl font-black text-yellow-400 drop-shadow-lg">
        +{amount} XP
      </span>
    </motion.div>
  );
}

export default function OnboardingWizard({
  onComplete,
}: OnboardingWizardProps) {
  const { user } = useAuth();
  const [step, setStep] = useState(0);
  const [xp, setXp] = useState(0);
  const [showXpGain, setShowXpGain] = useState(false);
  const [gainAmount, setGainAmount] = useState(0);
  const [achievement, setAchievement] = useState<
    (typeof ACHIEVEMENTS)[0] | null
  >(null);
  const [done, setDone] = useState(false);
  const [data, setData] = useState<OnboardingData>({
    profile: {
      firstName: user?.firstName || "",
      lastName: user?.lastName || "",
      artistName: user?.artistName || "",
      bio: user?.bio || "",
      website: user?.website || "",
      location: user?.location || "",
      genres: [],
      avatarUrl: user?.avatarUrl || user?.profileImageUrl || null,
    },
    persona: null,
    experienceLevel: null,
    goals: [],
    preferSimplifiedView: false,
  });
  const [avatarPreview, setAvatarPreview] = useState<string | null>(
    user?.avatarUrl || user?.profileImageUrl || null,
  );
  const [avatarUploading, setAvatarUploading] = useState(false);
  const { toast } = useToast();
  const confettiRef = useRef(false);

  const completeMutation = useMutation({
    mutationFn: async () => {
      const response = await apiRequest(
        "POST",
        "/api/onboarding/complete-profile",
        buildOnboardingPersistencePayload(data),
      );
      return response.json();
    },
    onSuccess: () => {
      setDone(true);
      if (!confettiRef.current) {
        confettiRef.current = true;
        confetti({
          particleCount: 120,
          spread: 80,
          origin: { y: 0.6 },
          colors: ["#a855f7", "#ec4899", "#facc15", "#22d3ee"],
        });
        setTimeout(
          () =>
            confetti({
              particleCount: 60,
              spread: 100,
              origin: { y: 0.5 },
              angle: 60,
            }),
          400,
        );
        setTimeout(
          () =>
            confetti({
              particleCount: 60,
              spread: 100,
              origin: { y: 0.5 },
              angle: 120,
            }),
          600,
        );
      }
    },
    onError: (error) => {
      toast({
        title: "Setup failed",
        description:
          error instanceof Error
            ? error.message
            : "Unable to save your setup. Please try again.",
        variant: "destructive",
      });
    },
  });

  const awardXP = (amount: number, achievementIndex?: number) => {
    setXp((prev) => prev + amount);
    setGainAmount(amount);
    setShowXpGain(true);
    setTimeout(() => setShowXpGain(false), 1500);
    if (achievementIndex !== undefined) {
      setTimeout(() => setAchievement(ACHIEVEMENTS[achievementIndex]), 600);
    }
  };

  const canProceed = () => {
    if (step === 0) {
      const { firstName, lastName, artistName, website, genres } = data.profile;
      const normalizedWebsite = website.trim();
      let validWebsite = !normalizedWebsite;
      if (!validWebsite) {
        try {
          const parsed = new URL(normalizedWebsite);
          validWebsite =
            parsed.protocol === "https:" || parsed.protocol === "http:";
        } catch {
          validWebsite = false;
        }
      }
      return Boolean(
        firstName.trim() &&
          lastName.trim() &&
          artistName.trim() &&
          genres.length > 0 &&
          validWebsite &&
          data.profile.bio.length <= 500,
      );
    }
    if (step === 1) return data.persona !== null;
    if (step === 2) return data.goals.length > 0;
    if (step === 3) return data.experienceLevel !== null;
    if (step === 4) {
      return Boolean(
        data.persona &&
          data.experienceLevel &&
          data.goals.length > 0 &&
          data.profile.firstName.trim() &&
          data.profile.lastName.trim() &&
          data.profile.artistName.trim() &&
          data.profile.genres.length > 0,
      );
    }
    return true;
  };

  const handleNext = () => {
    if (!canProceed()) return;
    awardXP(STEP_XP[step], step);
    setStep((s) => s + 1);
  };

  const handleBack = () => setStep((s) => Math.max(0, s - 1));

  const toggleGoal = (g: Goal) => {
    setData((d) => ({
      ...d,
      goals: d.goals.includes(g)
        ? d.goals.filter((x) => x !== g)
        : [...d.goals, g],
    }));
  };

  const toggleGenre = (genre: string) => {
    setData((current) => ({
      ...current,
      profile: {
        ...current.profile,
        genres: current.profile.genres.includes(genre)
          ? current.profile.genres.filter((item) => item !== genre)
          : [...current.profile.genres, genre],
      },
    }));
  };

  const updateProfile = (
    field:
      | "firstName"
      | "lastName"
      | "artistName"
      | "bio"
      | "website"
      | "location",
    value: string,
  ) => {
    setData((current) => ({
      ...current,
      profile: { ...current.profile, [field]: value },
    }));
  };

  const handleAvatarChange = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    if (!file || avatarUploading) return;
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      toast({
        title: "Choose an image file",
        description: "Use a JPG, PNG, or WebP profile photo.",
        variant: "destructive",
      });
      event.target.value = "";
      return;
    }

    const previewUrl = createLocalPreview(file);
    setAvatarPreview(previewUrl);
    setAvatarUploading(true);
    try {
      const serverUrl = await uploadImageFile(file, "/api/auth/avatar", "avatar");
      setAvatarPreview(serverUrl);
      setData((current) => ({
        ...current,
        profile: { ...current.profile, avatarUrl: serverUrl },
      }));
      toast({ title: "Profile photo saved" });
    } catch (error) {
      setAvatarPreview(data.profile.avatarUrl);
      toast({
        title: "Photo upload failed",
        description: error instanceof Error ? error.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      revokeLocalPreview(previewUrl);
      setAvatarUploading(false);
      event.target.value = "";
    }
  };

  const rank = getRank(xp);
  const RankIcon = rank.icon;

  const STEP_TITLES = [
    "Build Your Profile",
    "Choose Your Class",
    "Set Your Goals",
    "Assess Your Level",
    "Review Your Setup",
  ];
  const STEP_SUBTITLES = [
    "Add the details people will see on your account.",
    "Who are you in the music world?",
    "What do you want to achieve?",
    "How experienced are you?",
    "Social and payout connections can be added later.",
  ];

  if (done) {
    return (
      <div className="min-h-screen bg-black flex items-center justify-center p-4">
        <motion.div
          initial={{ opacity: 0, scale: 0.8 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.5 }}
          className="text-center max-w-md w-full"
        >
          <motion.div
            animate={{ rotate: [0, -10, 10, -5, 5, 0], scale: [1, 1.15, 1] }}
            transition={{ duration: 0.8, delay: 0.3 }}
            className="w-24 h-24 rounded-full bg-gradient-to-br from-yellow-500 to-orange-500 flex items-center justify-center mx-auto mb-6 shadow-2xl shadow-yellow-500/30"
          >
            <Trophy className="w-12 h-12 text-white" />
          </motion.div>
          <motion.h1
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.4 }}
            className="text-4xl font-black text-white mb-2"
          >
            Mission Complete!
          </motion.h1>
          <motion.p
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 0.6 }}
            className="text-white/60 mb-6"
          >
            You've earned{" "}
            <span className="text-yellow-400 font-bold">{xp} XP</span> and
            reached{" "}
            <span className={cn("font-bold", rank.textColor)}>
              {rank.label}
            </span>{" "}
            rank. Your journey starts now.
          </motion.p>
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.8 }}
            className="grid grid-cols-2 gap-3 mb-8"
          >
            {ACHIEVEMENTS.map((a, i) => {
              const Icon = a.icon;
              return (
                <div
                  key={i}
                  className="flex items-center gap-2 bg-white/5 rounded-xl p-3 border border-white/10"
                >
                  <Icon className={cn("w-5 h-5 flex-shrink-0", a.color)} />
                  <span className="text-xs text-white/80 font-medium">
                    {a.title}
                  </span>
                </div>
              );
            })}
          </motion.div>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 1 }}
          >
            <Button
              onClick={() =>
                onComplete({
                  ...data,
                  preferSimplifiedView:
                    data.experienceLevel === "beginner",
                })
              }
              size="lg"
              className="w-full bg-gradient-to-r from-purple-600 to-pink-600 hover:from-purple-700 hover:to-pink-700 text-white font-bold text-lg py-6 rounded-2xl"
            >
              Enter Max Booster <Rocket className="ml-2 w-5 h-5" />
            </Button>
          </motion.div>
        </motion.div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-black flex flex-col items-center justify-center p-4">
      <AnimatePresence>
        {showXpGain && <XPGain amount={gainAmount} key={xp} />}
        {achievement && (
          <AchievementToast
            key={achievement.title}
            achievement={achievement}
            onDone={() => setAchievement(null)}
          />
        )}
      </AnimatePresence>

      <div className="w-full max-w-2xl">
        {/* Header */}
        <div className="mb-6">
          <div className="flex items-center justify-between mb-1">
            <div className="flex items-center gap-2">
              <div
                className={cn(
                  "w-7 h-7 rounded-full bg-gradient-to-br flex items-center justify-center",
                  rank.color,
                )}
              >
                <RankIcon className="w-3.5 h-3.5 text-white" />
              </div>
              <span className="text-sm text-white/70">Max Booster Setup</span>
            </div>
            <span className="text-xs text-white/40">
              Your profile is saved when you finish.
            </span>
          </div>
          <XPBar xp={xp} total={TOTAL_XP} />
          <div className="flex justify-between mt-3">
            {STEP_TITLES.map((t, i) => (
              <div key={i} className="flex flex-col items-center gap-1">
                <div
                  className={cn(
                    "w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold transition-all duration-300",
                    i < step
                      ? "bg-green-500 text-white"
                      : i === step
                        ? "bg-gradient-to-br from-purple-600 to-pink-500 text-white ring-2 ring-purple-400/40"
                        : "bg-white/10 text-white/30",
                  )}
                >
                  {i < step ? <Check className="w-3.5 h-3.5" /> : i + 1}
                </div>
                <span
                  className={cn(
                    "text-[10px] hidden sm:block",
                    i === step ? "text-white/60" : "text-white/20",
                  )}
                >
                  {t.split(" ")[0]}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* Step Card */}
        <AnimatePresence mode="wait">
          <motion.div
            key={step}
            initial={{ opacity: 0, x: 40, scale: 0.97 }}
            animate={{ opacity: 1, x: 0, scale: 1 }}
            exit={{ opacity: 0, x: -40, scale: 0.97 }}
            transition={{ duration: 0.25, ease: "easeOut" }}
            className="bg-white/[0.04] border border-white/10 rounded-3xl p-6 sm:p-8 backdrop-blur-sm"
          >
            {/* Step header */}
            <div className="mb-6">
              <div className="flex items-center gap-2 mb-1">
                <Badge
                  variant="outline"
                  className="text-[10px] border-white/20 text-white/40 font-mono"
                >
                  STEP {step + 1} OF 5
                </Badge>
                <Badge
                  variant="outline"
                  className="text-[10px] border-yellow-500/30 text-yellow-500/80 font-mono"
                >
                  +{STEP_XP[step]} XP
                </Badge>
              </div>
              <h2 className="text-2xl font-black text-white">
                {STEP_TITLES[step]}
              </h2>
              <p className="text-white/50 text-sm mt-0.5">
                {STEP_SUBTITLES[step]}
              </p>
            </div>

            {/* Step 0: Account and core artist profile */}
            {step === 0 && (
              <div className="space-y-5">
                <div className="rounded-xl border border-white/10 bg-white/[0.02] px-4 py-3 text-sm text-white/50">
                  Account:{" "}
                  <span className="text-white/75">
                    {user?.email || user?.username || "Signed in"}
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="onboarding-first-name" className="text-white/80">
                      First name <span className="text-rose-400">*</span>
                    </Label>
                    <Input
                      id="onboarding-first-name"
                      autoComplete="given-name"
                      value={data.profile.firstName}
                      onChange={(event) =>
                        updateProfile("firstName", event.target.value)
                      }
                      maxLength={80}
                      required
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="onboarding-last-name" className="text-white/80">
                      Last name <span className="text-rose-400">*</span>
                    </Label>
                    <Input
                      id="onboarding-last-name"
                      autoComplete="family-name"
                      value={data.profile.lastName}
                      onChange={(event) =>
                        updateProfile("lastName", event.target.value)
                      }
                      maxLength={80}
                      required
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="onboarding-artist-name" className="text-white/80">
                    Artist or professional name{" "}
                    <span className="text-rose-400">*</span>
                  </Label>
                  <Input
                    id="onboarding-artist-name"
                    autoComplete="nickname"
                    placeholder="How people know your music"
                    value={data.profile.artistName}
                    onChange={(event) =>
                      updateProfile("artistName", event.target.value)
                    }
                    maxLength={100}
                    required
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="onboarding-website" className="text-white/80">
                      Website <span className="text-white/40">(optional)</span>
                    </Label>
                    <Input
                      id="onboarding-website"
                      type="url"
                      autoComplete="url"
                      placeholder="https://example.com"
                      value={data.profile.website}
                      onChange={(event) =>
                        updateProfile("website", event.target.value)
                      }
                      maxLength={2048}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="onboarding-location" className="text-white/80">
                      Location <span className="text-white/40">(optional)</span>
                    </Label>
                    <Input
                      id="onboarding-location"
                      autoComplete="address-level2"
                      placeholder="City, region"
                      value={data.profile.location}
                      onChange={(event) =>
                        updateProfile("location", event.target.value)
                      }
                      maxLength={120}
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="onboarding-bio" className="text-white/80">
                    Short bio <span className="text-white/40">(optional)</span>
                  </Label>
                  <Textarea
                    id="onboarding-bio"
                    value={data.profile.bio}
                    onChange={(event) =>
                      updateProfile("bio", event.target.value)
                    }
                    maxLength={500}
                    rows={3}
                    placeholder="Tell people what you create and what sets you apart."
                  />
                  <p className="text-xs text-white/40 text-right">
                    {data.profile.bio.length}/500
                  </p>
                </div>

                <div className="space-y-2">
                  <Label className="text-white/80">
                    Choose your genres <span className="text-rose-400">*</span>
                  </Label>
                  <div className="flex flex-wrap gap-2" aria-label="Music genres">
                    {profileGenres.map((genre) => {
                      const selected = data.profile.genres.includes(genre.value);
                      return (
                        <button
                          key={genre.value}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => toggleGenre(genre.value)}
                          className={cn(
                            "rounded-full border px-3 py-2 text-sm transition-colors",
                            selected
                              ? "border-purple-400 bg-purple-500/20 text-white"
                              : "border-white/15 bg-white/[0.03] text-white/60 hover:border-white/30",
                          )}
                        >
                          {genre.label}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-xs text-white/40">
                    Select at least one to personalize your workspace.
                  </p>
                </div>

                <div className="flex flex-col sm:flex-row sm:items-center gap-4 rounded-2xl border border-white/10 bg-white/[0.02] p-4">
                  <div className="flex items-center gap-3">
                    <div className="flex h-14 w-14 items-center justify-center overflow-hidden rounded-full bg-white/10">
                      {avatarPreview ? (
                        <img
                          src={avatarPreview}
                          alt="Profile preview"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <Camera className="h-6 w-6 text-white/50" />
                      )}
                    </div>
                    <div>
                      <p className="text-sm font-medium text-white/80">
                        Profile photo
                      </p>
                      <p className="text-xs text-white/40">Optional</p>
                    </div>
                  </div>
                  <div className="sm:ml-auto">
                    <Label
                      htmlFor="onboarding-avatar"
                      className={cn(
                        "inline-flex cursor-pointer items-center gap-2 rounded-lg border border-white/15 px-3 py-2 text-sm text-white/70 hover:bg-white/5",
                        avatarUploading && "pointer-events-none opacity-50",
                      )}
                    >
                      <Upload className="h-4 w-4" />
                      {avatarUploading ? "Uploading…" : "Upload photo"}
                    </Label>
                    <input
                      id="onboarding-avatar"
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      className="sr-only"
                      onChange={handleAvatarChange}
                      disabled={avatarUploading}
                    />
                  </div>
                </div>
              </div>
            )}

            {/* Step 1: Persona / Class Selection */}
            {step === 1 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {personas.map((p) => {
                  const Icon = p.icon;
                  const selected = data.persona === p.value;
                  return (
                    <motion.button
                      key={p.value}
                      whileHover={{ scale: 1.02 }}
                      whileTap={{ scale: 0.98 }}
                      onClick={() =>
                        setData((d) => ({ ...d, persona: p.value }))
                      }
                      className={cn(
                        "relative text-left p-4 rounded-2xl border-2 transition-all duration-200",
                        selected
                          ? "border-white/40 bg-white/10"
                          : cn("border-white/10 bg-white/[0.02]", p.border),
                      )}
                    >
                      {selected && (
                        <motion.div
                          initial={{ scale: 0 }}
                          animate={{ scale: 1 }}
                          className="absolute top-3 right-3 w-5 h-5 bg-green-500 rounded-full flex items-center justify-center"
                        >
                          <Check className="w-3 h-3 text-white" />
                        </motion.div>
                      )}
                      <div
                        className={cn(
                          "w-10 h-10 rounded-xl bg-gradient-to-br flex items-center justify-center mb-3",
                          p.color,
                        )}
                      >
                        <Icon className="w-5 h-5 text-white" />
                      </div>
                      <p className="text-[10px] font-bold tracking-widest uppercase text-white/30 mb-0.5">
                        {p.class}
                      </p>
                      <p className="font-bold text-white text-sm">{p.label}</p>
                      <p className="text-xs text-white/40 mt-0.5 leading-relaxed">
                        {p.description}
                      </p>
                      <div className="mt-3 flex flex-wrap gap-1">
                        {p.features.map((f) => (
                          <span
                            key={f}
                            className="text-[10px] px-2 py-0.5 rounded-full bg-white/5 text-white/40 border border-white/10"
                          >
                            {f}
                          </span>
                        ))}
                      </div>
                    </motion.button>
                  );
                })}
              </div>
            )}

            {/* Step 2: Goals */}
            {step === 2 && (
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                {goals.map((g) => {
                  const Icon = g.icon;
                  const selected = data.goals.includes(g.value);
                  return (
                    <motion.button
                      key={g.value}
                      whileHover={{ scale: 1.03 }}
                      whileTap={{ scale: 0.97 }}
                      onClick={() => toggleGoal(g.value)}
                      className={cn(
                        "relative p-4 rounded-2xl border-2 text-left transition-all duration-200",
                        selected
                          ? "border-purple-500/60 bg-purple-500/10"
                          : "border-white/10 bg-white/[0.02] hover:border-white/20",
                      )}
                    >
                      {selected && (
                        <motion.div
                          initial={{ scale: 0 }}
                          animate={{ scale: 1 }}
                          className="absolute top-2 right-2 w-4 h-4 bg-purple-500 rounded-full flex items-center justify-center"
                        >
                          <Check className="w-2.5 h-2.5 text-white" />
                        </motion.div>
                      )}
                      <Icon
                        className={cn(
                          "w-5 h-5 mb-2",
                          selected ? "text-purple-400" : "text-white/40",
                        )}
                      />
                      <p
                        className={cn(
                          "text-xs font-semibold",
                          selected ? "text-white" : "text-white/60",
                        )}
                      >
                        {g.label}
                      </p>
                    </motion.button>
                  );
                })}
              </div>
            )}

            {/* Step 3: Experience Level */}
            {step === 3 && (
              <div className="flex flex-col gap-3">
                {experienceLevels.map((lvl) => {
                  const Icon = lvl.icon;
                  const selected = data.experienceLevel === lvl.value;
                  return (
                    <motion.button
                      key={lvl.value}
                      whileHover={{ scale: 1.01 }}
                      whileTap={{ scale: 0.99 }}
                      onClick={() =>
                        setData((d) => ({ ...d, experienceLevel: lvl.value }))
                      }
                      className={cn(
                        "flex items-center gap-4 p-4 rounded-2xl border-2 text-left transition-all duration-200",
                        selected
                          ? "border-cyan-500/60 bg-cyan-500/10"
                          : "border-white/10 bg-white/[0.02] hover:border-white/20",
                      )}
                    >
                      <div
                        className={cn(
                          "w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0",
                          selected ? "bg-cyan-500/20" : "bg-white/5",
                        )}
                      >
                        <Icon
                          className={cn(
                            "w-5 h-5",
                            selected ? "text-cyan-400" : "text-white/40",
                          )}
                        />
                      </div>
                      <div className="flex-1">
                        <p
                          className={cn(
                            "font-bold text-sm",
                            selected ? "text-white" : "text-white/70",
                          )}
                        >
                          {lvl.label}
                        </p>
                        <p className="text-xs text-white/40">{lvl.sublabel}</p>
                      </div>
                      <span
                        className={cn(
                          "text-[10px] font-bold",
                          selected ? "text-cyan-400" : "text-white/20",
                        )}
                      >
                        {lvl.xpBonus}
                      </span>
                      {selected && (
                        <motion.div
                          initial={{ scale: 0 }}
                          animate={{ scale: 1 }}
                          className="w-5 h-5 bg-cyan-500 rounded-full flex items-center justify-center flex-shrink-0"
                        >
                          <Check className="w-3 h-3 text-white" />
                        </motion.div>
                      )}
                    </motion.button>
                  );
                })}
              </div>
            )}

            {/* Step 4: Review and optional integrations */}
            {step === 4 && (
              <div className="space-y-4">
                <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-5">
                  <div className="flex items-center gap-4">
                    <div className="flex h-16 w-16 items-center justify-center overflow-hidden rounded-full bg-white/10">
                      {avatarPreview ? (
                        <img
                          src={avatarPreview}
                          alt=""
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <Camera className="h-7 w-7 text-white/40" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <h3 className="truncate text-lg font-bold text-white">
                        {data.profile.artistName}
                      </h3>
                      <p className="text-sm text-white/50">
                        {[data.profile.firstName, data.profile.lastName]
                          .filter(Boolean)
                          .join(" ")}
                      </p>
                      <p className="mt-1 text-xs text-white/40">
                        {personas.find((persona) => persona.value === data.persona)?.label}
                      </p>
                    </div>
                  </div>
                  <div className="mt-4 flex flex-wrap gap-2">
                    {data.profile.genres.map((genre) => (
                      <Badge
                        key={genre}
                        variant="outline"
                        className="border-purple-400/30 text-purple-200"
                      >
                        {profileGenres.find((item) => item.value === genre)?.label ?? genre}
                      </Badge>
                    ))}
                  </div>
                  {data.profile.bio && (
                    <p className="mt-4 text-sm leading-relaxed text-white/60">
                      {data.profile.bio}
                    </p>
                  )}
                </div>

                <div className="rounded-2xl border border-blue-400/20 bg-blue-500/5 p-4">
                  <p className="font-semibold text-blue-100">
                    You can connect services later
                  </p>
                  <p className="mt-1 text-sm text-blue-100/60">
                    Social accounts, music distributors, analytics, and Stripe payouts are optional and are not connected by this setup.
                  </p>
                </div>
              </div>
            )}

            {/* Navigation */}
            <div className="flex items-center justify-between mt-8">
              <Button
                variant="ghost"
                onClick={handleBack}
                disabled={step === 0}
                className="text-white/40 hover:text-white hover:bg-white/10 disabled:opacity-20"
              >
                <ArrowLeft className="w-4 h-4 mr-1" /> Back
              </Button>

              {step < 4 ? (
                <Button
                  onClick={handleNext}
                  disabled={!canProceed() || avatarUploading}
                  className={cn(
                    "bg-gradient-to-r from-purple-600 to-pink-600 hover:from-purple-700 hover:to-pink-700",
                    "text-white font-bold px-6 rounded-xl disabled:opacity-30 disabled:cursor-not-allowed",
                  )}
                >
                  Next <ArrowRight className="w-4 h-4 ml-1" />
                </Button>
              ) : (
                <Button
                  onClick={() => {
                    awardXP(STEP_XP[4], 4);
                    completeMutation.mutate();
                  }}
                  disabled={completeMutation.isPending || avatarUploading}
                  className="bg-gradient-to-r from-yellow-500 to-orange-500 hover:from-yellow-600 hover:to-orange-600 text-black font-black px-8 rounded-xl"
                >
                  {completeMutation.isPending ? (
                    "Launching..."
                  ) : (
                    <>
                      <Sparkles className="w-4 h-4 mr-1.5" /> Launch My Career
                    </>
                  )}
                </Button>
              )}
            </div>
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
}
