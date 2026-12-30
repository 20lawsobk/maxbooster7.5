import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Max Booster's ad system has no ad spend and no outside ad platform. MaxCore
 * decides what to post, and the post goes out through the artist's own
 * connected social profiles. These checks read the source, so they need no
 * server, database, key or network, and they fail the moment a paid-ads API,
 * an ad-account permission or a non-MaxCore AI service creeps back in.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SOURCE_ROOTS = ["server", "shared", "client/src", "external/maxcore/artifacts", "external/pdim"];
const SKIP_DIRS = new Set([
  "node_modules", "dist", "build", "coverage", "reports", ".local", "__pycache__",
  "tests", "test", "__tests__", "uploads", "saved", "checkpoints",
]);
const CODE = /\.(ts|tsx|js|mjs|cjs|py)$/;

function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
      } else if (CODE.test(entry.name) && !/\.(test|spec)\.[a-z]+$/.test(entry.name)) {
        if (fs.statSync(full).size <= 2_000_000) out.push(full);
      }
    }
  };
  for (const root of SOURCE_ROOTS) walk(path.join(ROOT, root));
  return out;
}

function findings(files: string[], patterns: Record<string, RegExp>): string[] {
  const hits: string[] = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const [name, pattern] of Object.entries(patterns)) {
      if (pattern.test(text)) hits.push(`${path.relative(ROOT, file)}: ${name}`);
    }
  }
  return hits;
}

const AD_FILES = [
  "server/routes/advertising.ts",
  "server/routes/advertisingAutopilot.ts",
  "server/routes/adTracking.ts",
  "server/platform-apis.ts",
  ...fs
    .readdirSync(path.join(ROOT, "server/services"))
    .filter((name) => /^advertising\w*\.ts$/.test(name))
    .map((name) => `server/services/${name}`),
].map((file) => path.join(ROOT, file));

describe("organic ad system", () => {
  const files = sourceFiles();

  it("finds the source it is meant to guard", () => {
    expect(files.length).toBeGreaterThan(500);
    expect(AD_FILES.length).toBeGreaterThanOrEqual(10);
    for (const file of AD_FILES) expect(fs.existsSync(file)).toBe(true);
  });

  it("never calls a paid advertising API", () => {
    expect(
      findings(files, {
        "Meta ad account": /graph\.facebook\.com[^"'`\s]*\/act_/,
        "Snapchat Ads API": /adsapi\.snapchat\.com/,
        "TikTok Ads API": /business-api\.tiktok\.com|ads\.tiktok\.com\/open_api/,
        "Google Ads API": /googleads\.googleapis\.com/,
        "X/Twitter Ads API": /ads-api\.(twitter|x)\.com/,
        "LinkedIn ad accounts": /api\.linkedin\.com\/(rest|v2)\/adAccount/,
        "Pinterest ad accounts": /api\.pinterest\.com\/v5\/ad_accounts/,
        "Reddit Ads API": /ads-api\.reddit\.com/,
        "Amazon Ads API": /advertising-api\.amazon\.com/,
      }),
    ).toEqual([]);
  });

  it("never asks a connected profile for permission to run paid ads", () => {
    expect(
      findings(files, {
        "Meta ads permission": /["',\s]ads_(management|read)\b/,
        "LinkedIn ads permission": /["',\s](rw|r)_ads\b/,
        "Google Ads permission": /googleapis\.com\/auth\/adwords/,
      }),
    ).toEqual([]);
  });

  it("asks MaxCore, not an outside AI service, for every ad decision", () => {
    expect(
      findings(AD_FILES, {
        "outside AI service": /api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis|api\.replicate\.com|api\.stability\.ai|from ["'](openai|@anthropic-ai\/sdk|@google\/generative-ai|replicate)["']/,
        "local paid-ad model": /^import\s+(?!type\b)[^;]*shared\/ml\/(models\/Ad|models\/Advertising|coordination\/Advertising)/m,
      }),
    ).toEqual([]);
    const maxcore = AD_FILES.filter((file) => /MaxCore|maxcore/.test(fs.readFileSync(file, "utf8")));
    expect(maxcore.map((file) => path.relative(ROOT, file))).toEqual(
      expect.arrayContaining(["server/routes/advertising.ts", "server/services/advertisingEngineService.ts"]),
    );
  });

  it("does not forward the retired paid-ad optimizer to MaxCore", () => {
    const proxy = fs.readFileSync(path.join(ROOT, "server/routes/maxcoreProxy.ts"), "utf8");
    expect(proxy).not.toMatch(/^\s*"\/api\/optimize\/ad",/m);
    expect(proxy).toMatch(/^\s*"\/api\/platform\/ads\/optimize",/m);
  });

  it("posts through the artist's own connected profiles and keeps no budget", () => {
    const dispatch = fs.readFileSync(path.join(ROOT, "server/services/advertisingDispatchService.ts"), "utf8");
    expect(dispatch).toMatch(/platformAPI\??\.publishContent\(/);
    expect(
      findings(AD_FILES, {
        "budget field": /\b(dailyBudget|bidAmount|adSpend|costPerClick)\b|\bbudget\s*:/,
      }),
    ).toEqual([]);
  });
});
