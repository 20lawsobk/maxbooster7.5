import { defineConfig, mergeConfig, type TestUserConfig } from "vitest/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import base from "./vitest.config";
import { createContract } from "./scripts/testing/coverage-shared-provider.mjs";

const repositoryRoot = path.dirname(fileURLToPath(import.meta.url));
const profile = process.env.MAXBOOSTER_COVERAGE_PROFILE || "unit";

if (profile !== "unit" && profile !== "platform") {
  throw new Error(`Unsupported MAXBOOSTER_COVERAGE_PROFILE: ${profile}`);
}

const commonThresholds = {
  // Branch coverage remains visible in reports without an undocumented gate.
  statements: 20,
  functions: 20,
  lines: 20,
};

type CoverageSettings = NonNullable<TestUserConfig["coverage"]>;

const unitCoverage: CoverageSettings = {
  enabled: true,
  provider: "v8" as const,
  include: [
    // V8 instruments JavaScript/TypeScript, not the adjacent Python/Markdown.
    "server/services/**/*.{ts,tsx,js,mjs,cjs}",
    "server/middleware/**/*.{ts,tsx,js,mjs,cjs}",
    "server/safety/**/*.{ts,tsx,js,mjs,cjs}",
    "server/lib/**/*.{ts,tsx,js,mjs,cjs}",
  ],
  exclude: [
    "server/services/diffusion/**",
    "**/__tests__/**",
    "**/*.d.ts",
    "**/*.test.*",
    "**/*.spec.*",
  ],
  reporter: ["text", "lcov"],
  thresholds: commonThresholds,
};

function createPlatformCoverage(): CoverageSettings {
  const reportsDirectory = path.resolve(
    repositoryRoot,
    process.env.MAXBOOSTER_TEST_COVERAGE_DIR || "reports/test-verification/coverage",
  );

  return {
    enabled: true,
    provider: "v8" as const,
    include: [
      "client/src/**/*.{ts,tsx,js,mjs,cjs}",
      "server/**/*.{ts,tsx,js,mjs,cjs}",
      "shared/**/*.{ts,tsx,js,mjs,cjs}",
      "built-in plugins dsp/**/*.{ts,tsx,js,mjs,cjs}",
      "external/{maxcore,pdim}/artifacts/*/src/**/*.{ts,tsx,js,mjs,cjs}",
      "external/{maxcore,pdim}/lib/*/src/**/*.{ts,tsx,js,mjs,cjs}",
    ],
    exclude: [
      "**/node_modules/**",
      "**/*.d.ts",
      "**/__tests__/**",
      "**/tests/**",
      "**/*.test.*",
      "**/*.spec.*",
    ],
    reportsDirectory,
    reporter: [
      "json-summary",
      "json",
      "lcov",
      [
        path.join(repositoryRoot, "scripts/testing/coverage-raw-sidecar-reporter.cjs"),
        {
          output: path.resolve(reportsDirectory, "raw-p1"),
          contract: createContract(repositoryRoot),
        },
      ],
    ],
    reportOnFailure: true,
    thresholds: commonThresholds,
  };
}

export default mergeConfig(
  base,
  defineConfig({
    root: repositoryRoot,
    test: {
      ...(profile === "platform" ? { include: ["tests/coverage/**/*.test.ts"] } : {}),
      coverage: profile === "platform" ? createPlatformCoverage() : unitCoverage,
    },
  }),
);
