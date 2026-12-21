import { z } from "zod";

const websiteSchema = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => {
    if (!value) return true;
    try {
      const protocol = new URL(value).protocol;
      return protocol === "http:" || protocol === "https:";
    } catch {
      return false;
    }
  }, "Website must use http or https");

const onboardingGoalSchema = z.enum([
  "produce",
  "distribute",
  "social",
  "advertising",
  "marketplace",
  "analytics",
  "royalties",
]);

export const onboardingProfileSubmissionSchema = z.object({
  firstName: z.string().trim().min(1, "First name is required").max(80),
  lastName: z.string().trim().min(1, "Last name is required").max(80),
  artistName: z.string().trim().min(1, "Artist name is required").max(100),
  bio: z.string().trim().max(500).default(""),
  website: websiteSchema.default(""),
  location: z.string().trim().max(120).default(""),
  genres: z
    .array(z.string().trim().min(1).max(40))
    .min(1, "Choose at least one genre")
    .max(10)
    .refine((genres) => new Set(genres).size === genres.length, {
      message: "Genres must be unique",
    }),
  persona: z.enum(["artist", "producer", "label", "manager"]),
  goals: z.array(onboardingGoalSchema).min(1).max(7),
  experienceLevel: z.enum(["beginner", "intermediate", "advanced"]),
  preferSimplifiedView: z.boolean().optional(),
});

export type OnboardingProfileSubmission = z.infer<
  typeof onboardingProfileSubmissionSchema
>;

export function hasRequiredOnboardingProfile(user: {
  firstName?: string | null;
  lastName?: string | null;
  artistName?: string | null;
  bio?: string | null;
  website?: string | null;
  location?: string | null;
  onboardingData?: unknown;
}): boolean {
  const data =
    user.onboardingData &&
    typeof user.onboardingData === "object" &&
    !Array.isArray(user.onboardingData)
      ? (user.onboardingData as Record<string, unknown>)
      : {};

  return onboardingProfileSubmissionSchema.safeParse({
    firstName: user.firstName ?? "",
    lastName: user.lastName ?? "",
    artistName: user.artistName ?? "",
    bio: "",
    website: "",
    location: "",
    genres: data.genres,
    persona: data.persona,
    goals: data.goals,
    experienceLevel: data.experienceLevel,
  }).success;
}
