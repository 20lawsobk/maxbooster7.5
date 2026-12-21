import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const adminInitializer = readFileSync(
  new URL("../../server/init-admin.ts", import.meta.url),
  "utf8",
);
const adminAccountSetup = adminInitializer.slice(
  adminInitializer.indexOf("if (admin) {"),
  adminInitializer.indexOf("// Ensure admin has all user resources initialized"),
);

describe("admin onboarding eligibility", () => {
  it("does not mark existing or newly created admins as onboarded during bootstrap", () => {
    expect(adminAccountSetup).not.toMatch(/onboardingCompleted\s*:/);
    expect(adminAccountSetup).not.toMatch(/onboardingStep\s*:/);
    expect(adminAccountSetup).not.toMatch(/source:\s*["']admin_init["']/);
  });
});
