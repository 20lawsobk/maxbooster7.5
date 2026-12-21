import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

const database = vi.hoisted(() => {
  const returning = vi.fn();
  const chain = {
    set: vi.fn(),
    where: vi.fn(),
    returning,
  };
  chain.set.mockReturnValue(chain);
  chain.where.mockReturnValue(chain);

  return {
    chain,
    dbUpdate: vi.fn(() => chain),
  };
});

vi.mock("../../server/db.js", () => ({
  db: { update: database.dbUpdate },
}));

import {
  hasRequiredOnboardingProfile,
  onboardingProfileSubmissionSchema,
} from "../../server/lib/onboardingProfile.js";
import { saveOnboardingProfile } from "../../server/services/onboardingProfileService.js";

const validProfile = {
  firstName: "  Alex ",
  lastName: " Taylor  ",
  artistName: "  Alex T  ",
  bio: "Independent artist",
  website: "https://example.com",
  location: "Detroit",
  genres: ["hip-hop", "rnb"],
  persona: "artist",
  goals: ["produce", "marketplace"],
  experienceLevel: "beginner",
};

describe("required core onboarding profile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    database.chain.returning.mockResolvedValue([{ id: "owner-1" }]);
  });

  it("requires account identity, artist identity, genre, role, goals, and experience", () => {
    const parsed = onboardingProfileSubmissionSchema.safeParse(validProfile);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.firstName).toBe("Alex");
    expect(parsed.data.lastName).toBe("Taylor");
    expect(parsed.data.artistName).toBe("Alex T");

    const missingCoreFields = onboardingProfileSubmissionSchema.safeParse({
      ...validProfile,
      firstName: " ",
      artistName: "",
      genres: [],
      goals: [],
    });
    expect(missingCoreFields.success).toBe(false);
  });

  it("allows optional profile details and rejects unsafe website protocols", () => {
    const withoutOptionalFields = onboardingProfileSubmissionSchema.safeParse({
      ...validProfile,
      bio: undefined,
      website: "   ",
      location: undefined,
    });
    expect(withoutOptionalFields.success).toBe(true);
    if (withoutOptionalFields.success) {
      expect(withoutOptionalFields.data.website).toBe("");
    }

    const unsupportedScheme = ["java", "script"].join("") + ":alert(1)";
    const unsafeWebsite = onboardingProfileSubmissionSchema.safeParse({
      ...validProfile,
      website: unsupportedScheme,
    });
    expect(unsafeWebsite.success).toBe(false);
  });

  it("persists profile fields and completion data to the authenticated owner row", async () => {
    const parsed = onboardingProfileSubmissionSchema.parse(validProfile);
    const saved = await saveOnboardingProfile("owner-1", parsed);

    expect(saved).toBe(true);
    expect(database.dbUpdate).toHaveBeenCalledTimes(1);
    expect(database.chain.set).toHaveBeenCalledTimes(1);
    const update = database.chain.set.mock.calls[0][0];
    expect(update).toMatchObject({
      firstName: "Alex",
      lastName: "Taylor",
      artistName: "Alex T",
      bio: "Independent artist",
      website: "https://example.com",
      location: "Detroit",
      onboardingCompleted: true,
      onboardingStep: 100,
    });
    expect(update.onboardingData).toBeDefined();
    expect(database.chain.where).toHaveBeenCalledTimes(1);
    expect(database.chain.returning).toHaveBeenCalledTimes(1);
  });

  it("does not report success when the owner row was not updated", async () => {
    database.chain.returning.mockResolvedValueOnce([]);
    const parsed = onboardingProfileSubmissionSchema.parse(validProfile);

    await expect(saveOnboardingProfile("missing-user", parsed)).resolves.toBe(
      false,
    );
  });

  it("recognizes only profiles with all required onboarding data", () => {
    expect(
      hasRequiredOnboardingProfile({
        firstName: "Alex",
        lastName: "Taylor",
        artistName: "Alex T",
        onboardingData: {
          genres: ["hip-hop"],
          persona: "artist",
          goals: ["produce"],
          experienceLevel: "beginner",
        },
      }),
    ).toBe(true);
    expect(
      hasRequiredOnboardingProfile({
        firstName: "Alex",
        lastName: "Taylor",
        artistName: "Alex T",
        onboardingData: {
          genres: [],
          persona: "artist",
          goals: [],
          experienceLevel: "beginner",
        },
      }),
    ).toBe(false);
    expect(
      hasRequiredOnboardingProfile({
        firstName: "Alex",
        lastName: "Taylor",
        artistName: "Alex T",
        onboardingData: {
          genres: ["hip-hop"],
          persona: "artist",
          goals: ["produce"],
          experienceLevel: "unknown",
        },
      }),
    ).toBe(false);
  });

  it("routes new signups into required setup and blocks legacy completion bypasses", () => {
    const registerPage = readFileSync(
      "client/src/pages/Register.tsx",
      "utf8",
    );
    const paymentRegistration = readFileSync(
      "client/src/pages/RegisterSuccess.tsx",
      "utf8",
    );
    const wizard = readFileSync(
      "client/src/components/onboarding/OnboardingWizard.tsx",
      "utf8",
    );
    const authRoutes = readFileSync("server/routes.ts", "utf8");
    const taskService = readFileSync(
      "server/services/onboardingService.ts",
      "utf8",
    );

    expect(registerPage).toContain('navigate("/onboarding")');
    expect(registerPage).toContain('? "/onboarding"');
    expect(paymentRegistration).toContain('navigate("/onboarding")');
    expect(wizard).toContain("/api/onboarding/complete-profile");
    expect(wizard).not.toContain("Skip setup");
    expect(wizard).not.toContain("connectedPlatforms");
    expect(authRoutes.match(/hasRequiredOnboardingProfile\(currentProfile\)/g))
      .toHaveLength(2);
    expect(taskService).toContain(
      "if (currentProfile && hasRequiredOnboardingProfile(currentProfile))",
    );
  });
});

