import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packCapsuleMembers, CAPSULE_COMPRESSION_ID, MAXCORE_CAPSULE_EXCLUDE_PATHS, PDIM_CAPSULE_EXCLUDE_PATHS } from "./lib/capsulePack.js";
import {
  deploymentTaskWorkerBudget,
  liveCapacity,
} from "./deployment/capacity.mjs";
import { packCachedDeploymentCapsule } from "./lib/deploymentCapsuleCache.js";
import { computeRemainingAppMembers } from "./lib/dockerignoreScan.js";
import { finalizeSourceManifest } from "./lib/finalize-source-manifest.mjs";
import {
  DEPLOYMENT_CONTROL_FILES,
  DEPLOYMENT_CONTROL_DIRECTORIES,
} from "./lib/deploymentControlFiles.js";
import {
  SOURCE_CAPSULE_SECRET_DENYLIST,
  isSourceCapsuleSecretLikePath,
} from "./lib/sourceCapsuleExclusions.js";

export const SOURCE_CAPSULE_INPUTS = [
  "client", "server", "shared", "script", "scripts", "electron",
  "attached_assets", "docs", "migrations", "boosterstate",
  "capacitor.config.ts", "vite.config.ts", "tailwind.config.ts",
  "postcss.config.js", "drizzle.config.ts", "tsconfig.json",
  "tsconfig.app.json", "tsconfig.node.json", "components.json",
  "electron-builder.yml", "design_guidelines.md",
];

export const SOURCE_CAPSULE_EXCLUDE_PATHS = [
  "**/node_modules",
  "**/.cloudflared",
  "**/cookies.txt",
  "**/*.log",
  "**/.cache",
  "**/__pycache__",
  "**/*.pyc",
  "server/services/diffusion/**/advanced_memory",
  "server/services/diffusion/**/__pycache__",
  "server/services/diffusion/**/*.npz",
  ...SOURCE_CAPSULE_SECRET_DENYLIST.map((pattern) => `**/${pattern}`),
];

export interface PublishedCapsuleRecord {
  capsule: string;
  sha256: string;
  compression: string;
  inputIdentity?: string;
}

type CapsuleReadyCallback = (record: PublishedCapsuleRecord) => void;

// These source-tree files are executable runtime inputs checked in the
// prepared app-remainder capsule, so keep them for the startup payload.
const SOURCE_CAPSULE_RUNTIME_FILES = new Set([
  "scripts/startup-health.mjs",
  "scripts/redis-supervisor.sh",
  "scripts/download-geodb.sh",
  "drizzle.config.ts",
  "client/index.html",
  "client/src/components/CookieConsent.tsx",
  "client/src/components/CookieBanner.tsx",
  "client/src/components/legal/CookieConsent.tsx",
  "client/src/pages/Privacy.tsx",
  "client/src/pages/PrivacyPolicy.tsx",
  "client/src/pages/DataDisclosure.tsx",
  "server/compliance/policies/data-retention.md",
  "server/compliance/policies/privacy-policy.md",
  "server/compliance/policies/data-processing-agreement.md",
  "server/services/auditLoggerService.ts",
  "server/safety/auditLogger.ts",
  "server/middleware/auditLogger.ts",
  "server/auth.ts",
  "server/middleware/auth.ts",
  "server/security-system.ts",
  "server/services/autofix/DIRECTIVE.md",
  "server/services/audioAnalyzer.py",
  "server/services/imageAnalyzer.py",
  "server/services/audioSeparator.py",
  "server/services/frameGenerator.py",
  "server/services/videoNeuralNet.py",
  "server/services/nn_weights/music_style_net.json",
  "server/services/aiMusicService.ts",
  "server/services/studioService.ts",
  "server/services/distributionService.ts",
  "server/services/aiContentService.ts",
  "server/autonomous-autopilot.ts",
  "server/routes/advertising.ts",
  "server/services/marketplaceService.ts",
  "server/services/aiAnalyticsService.ts",
  "server/services/aiInsightsEngine.ts",
  "server/services/paymentService.ts",
  "server/audit-system.ts",
]);
const SOURCE_CAPSULE_RUNTIME_DIRECTORIES = [
  // The application still launches the local diffusion API/trainer through
  // this tree; generated shards and state files are excluded by .dockerignore.
  "server/services/diffusion",
];

function normalizeExcludes(patterns: string[]) {
  return [...new Set(patterns.map((pattern) => {
    const normalized = pattern.replace(/\\/g, "/");
    if (
      !normalized || normalized.startsWith("/") ||
      normalized.split("/").some((part) => part === "." || part === "..")
    ) {
      throw new Error(`Invalid source capsule exclusion: ${pattern}`);
    }
    return normalized;
  }))];
}

function matchesExcludes(relative: string, patterns: string[]) {
  return patterns.some((pattern) => {
    let expression = "";
    for (let index = 0; index < pattern.length; index++) {
      const character = pattern[index];
      if (character === "*" && pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          expression += "(?:.*/)?";
          index += 2;
        } else {
          expression += ".*";
          index++;
        }
      } else if (character === "*") {
        expression += "[^/]*";
      } else {
        expression += character.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
      }
    }
    return new RegExp(`^${expression}$`).test(relative) ||
      (!pattern.includes("*") && relative.startsWith(`${pattern}/`));
  });
}

/** Select source files for the manual-recovery capsule, never following links. */
export function collectSourceCapsuleMembers(
  root: string,
  inputs: string[] = SOURCE_CAPSULE_INPUTS,
) {
  const exclusions = normalizeExcludes(SOURCE_CAPSULE_EXCLUDE_PATHS);
  const protectedPaths = [
    ...DEPLOYMENT_CONTROL_FILES,
    ...DEPLOYMENT_CONTROL_DIRECTORIES,
  ];
  const members = new Set<string>();

  function collect(relative: string) {
    const normalized = relative.replace(/\\/g, "/");
    if (/[\r\n]/.test(normalized)) {
      throw new Error(`Source capsule path contains a newline: ${JSON.stringify(normalized)}`);
    }
    if (matchesExcludes(normalized, exclusions) || isSourceCapsuleSecretLikePath(normalized)) return;
    if (SOURCE_CAPSULE_RUNTIME_FILES.has(normalized)) return;
    if (SOURCE_CAPSULE_RUNTIME_DIRECTORIES.some((directory) =>
      normalized === directory || normalized.startsWith(`${directory}/`),
    )) return;
    if (protectedPaths.some((protectedPath) =>
      normalized === protectedPath || normalized.startsWith(`${protectedPath}/`),
    )) return;

    const absolute = path.join(root, relative);
    const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      throw new Error(`Source capsule does not accept symbolic links: ${normalized}`);
    }
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
        collect(path.join(relative, entry.name));
      }
    } else if (stat.isFile()) {
      members.add(normalized);
    }
  }

  for (const input of inputs) {
    if (
      !input || path.isAbsolute(input) ||
      input.split(/[\\/]/).includes("..") ||
      input.split(/[\\/]/).includes(".")
    ) {
      throw new Error(`Invalid source capsule input: ${input}`);
    }
    collect(input);
  }
  return [...members].sort();
}

// Bundle into dist before node_modules is packed. The resulting CLI uses only
// Node built-ins and the installed zstd executable, not the removed source tree.
export async function publishCapsule(
  root: string,
  mode: string,
  capsule: string,
  inputs: string[],
  selectedMembers?: string[],
  onCapsuleReady?: CapsuleReadyCallback,
) {
  if (!capsule?.endsWith(".pdim")) throw new Error("Capsule output must end in .pdim");
  if (selectedMembers && mode !== "remainder" && mode !== "source") {
    throw new Error("Preselected members are supported only for application capsules");
  }
  const excludeArgs = inputs.filter(input => input.startsWith("--exclude="));
  const sourceInputs = inputs.filter(input => !input.startsWith("--exclude="));
  if (excludeArgs.length && mode !== "paths") {
    throw new Error("Path exclusions are supported only in path mode");
  }
  const excludePaths = excludeArgs.map(argument => argument.slice("--exclude=".length));
  for (const input of [capsule, ...sourceInputs, ...excludePaths]) {
    if (!input || path.isAbsolute(input) || input.split(/[\\/]/).includes("..")) {
      throw new Error("Capsule paths must stay inside the build root");
    }
  }
  const threads = deploymentTaskWorkerBudget(
    process.env.DEPLOY_TASK_CPU,
    liveCapacity().cpus,
  );
  if (mode === "remainder") {
    if (capsule !== "app_remainder.pdim" || inputs.length) {
      throw new Error("Remainder operation requires only app_remainder.pdim");
    }
    const members = selectedMembers ?? computeRemainingAppMembers(root);
    if (!members.length) throw new Error("Application remainder is empty");
    // Remove only files included in the verified capsule; leave bootstrap and
    // start.sh helper modules on disk for pre-restoration startup.
    return packCapsuleMembers({
      root, members, capsule, threads, preserveSource: false,
      onCapsuleReady: (result) => onCapsuleReady?.({
        capsule, sha256: result.sha256, compression: result.compression,
      }),
    });
  }
  if (mode === "source") {
    if (capsule !== "source.pdim" || excludeArgs.length) {
      throw new Error("Source operation requires source.pdim and uses its built-in safety exclusions");
    }
    const selectedInputs = sourceInputs.length ? sourceInputs : SOURCE_CAPSULE_INPUTS;
    const inventory = collectSourceCapsuleMembers(root, selectedInputs);
    const members = selectedMembers ?? inventory;
    if (members.some((member) => !inventory.includes(member))) {
      throw new Error("Selected source members do not match the safe source inventory");
    }
    if (!members.length) throw new Error("Source capsule is empty");
    const packed = await packCapsuleMembers({
      root,
      members,
      capsule,
      threads,
      preserveSource: true,
      excludePaths: SOURCE_CAPSULE_EXCLUDE_PATHS,
    });
    if (!packed) throw new Error("Source capsule produced no archive");
    await finalizeSourceManifest(packed.capsulePath, packed.manifestPath);
    onCapsuleReady?.({
      capsule, sha256: packed.sha256, compression: packed.compression,
    });
    // Delete only after the streamed archive hash and finalized manifest agree.
    for (const member of members) {
      fs.rmSync(path.resolve(root, member), { force: true });
    }
    return packed;
  }
  if (mode === "directory" || mode === "prepare") {
    if (sourceInputs.length !== 1 || !fs.statSync(path.join(root, sourceInputs[0])).isDirectory()) {
      throw new Error("Required capsule directory is missing");
    }
    const directoryExcludes = sourceInputs[0] === "external/maxcore" ? MAXCORE_CAPSULE_EXCLUDE_PATHS
      : sourceInputs[0] === "external/pdim" ? PDIM_CAPSULE_EXCLUDE_PATHS : [];
    return packCachedDeploymentCapsule({
      root, dir: sourceInputs[0], capsule, threads, excludePaths: directoryExcludes,
      preserveSource: mode === "prepare",
    }, (result) => onCapsuleReady?.({
      capsule, sha256: result.sha256, compression: result.compression,
      inputIdentity: result.inputIdentity,
    }));
  }
  if (mode !== "paths") throw new Error("Unknown capsule operation");
  const normalizedExcludes = normalizeExcludes(excludePaths);
  const members: string[] = [];
  function collect(relative: string, isDirectory?: boolean) {
    if (/[\r\n]/.test(relative)) throw new Error("Archive member contains a newline");
    if (matchesExcludes(relative.replace(/\\/g, "/"), normalizedExcludes)) return;
    const absolute = path.join(root, relative);
    const directory = isDirectory ?? fs.lstatSync(absolute).isDirectory();
    if (directory) {
      // Preserve empty directories and their permissions in the source backup.
      members.push(relative + "/");
      for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
        const child = path.join(relative, entry.name);
        if (entry.isDirectory()) collect(child, true);
        else if (entry.isFile() || entry.isSymbolicLink()) collect(child, false);
        else collect(child);
      }
    } else {
      members.push(relative);
    }
  }
  for (const input of sourceInputs) collect(input);
  if (!members.length) throw new Error("No source files to pack");
  // Historical shell owns source-tree cleanup, after its manifest is written.
  return packCapsuleMembers({
    root, members, capsule, threads, preserveSource: true, excludePaths: normalizedExcludes,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, capsule, ...inputs] = process.argv.slice(2);
  if (mode === "format") console.log(CAPSULE_COMPRESSION_ID);
  else publishCapsule(process.cwd(), mode, capsule, inputs).catch(error => {
    console.error("[publish-capsules]", error.message);
    process.exitCode = 1;
  });
}
