import { eq, sql } from "drizzle-orm";
import { users } from "../../shared/schema.js";
import { db } from "../db.js";
import type { OnboardingProfileSubmission } from "../lib/onboardingProfile.js";

export async function saveOnboardingProfile(
  userId: string,
  profile: OnboardingProfileSubmission,
): Promise<boolean> {
  const completedAt = new Date().toISOString();
  const onboardingData = {
    persona: profile.persona,
    accountType: profile.persona,
    artistType:
      profile.persona === "artist" || profile.persona === "manager"
        ? "solo"
        : profile.persona,
    goals: profile.goals,
    experienceLevel: profile.experienceLevel,
    userLevel: profile.experienceLevel,
    preferSimplifiedView:
      profile.preferSimplifiedView ?? profile.experienceLevel === "beginner",
    genres: profile.genres,
    welcomeCompleted: true,
    profileSetupCompletedAt: completedAt,
    completedAt,
  };

  const [updated] = await db
    .update(users)
    .set({
      firstName: profile.firstName,
      lastName: profile.lastName,
      artistName: profile.artistName,
      bio: profile.bio || null,
      website: profile.website || null,
      location: profile.location || null,
      onboardingCompleted: true,
      onboardingStep: 100,
      onboardingData: sql`COALESCE(${users.onboardingData}, '{}'::jsonb) || ${JSON.stringify(onboardingData)}::jsonb`,
    })
    .where(eq(users.id, userId))
    .returning({ id: users.id });

  return Boolean(updated);
}
