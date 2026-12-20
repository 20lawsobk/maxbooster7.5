#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { recordLearningOutcome } from "./completion-learning.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "../..");
const SCHEMA_VERSION = 1;
const INVENTORY_SCHEMA_VERSION = 2;
const MAX_INVENTORY_MS = 15_000;
const PREFLIGHT_COMMAND_TIMEOUT_MS = 5_000;
const FULL_SWEEP_TIMEOUT_MS = 4 * 60 * 60 * 1000;
const TERMINATION_GRACE_MS = 5_000;
const CODE_EXTENSIONS = new Set([
  ".c", ".cc", ".cpp", ".cjs", ".cts", ".go", ".h", ".hpp", ".java",
  ".js", ".jsx", ".mjs", ".mts", ".php", ".py", ".rb", ".rs", ".sh",
  ".sql", ".ts", ".tsx", ".vue",
]);
const BINARY_EXTENSIONS = new Set([
  ".7z", ".a", ".appimage", ".bin", ".bmp", ".class", ".dll", ".dmg",
  ".exe", ".flac", ".gif", ".gz", ".ico", ".jar", ".jpeg", ".jpg",
  ".m4a", ".mov", ".mp3", ".mp4", ".nar", ".o", ".ogg", ".otf",
  ".pdf", ".png", ".rlib", ".so", ".sqlite", ".tar", ".tif", ".tiff",
  ".ttf", ".vst3", ".wasm", ".wav", ".webm", ".webp", ".woff", ".woff2",
  ".xz", ".zip", ".zst",
]);
const INPUT_LIFECYCLES = new Set(["source", "imported-source", "tests", "config", "binary", "asset"]);
const PATH_VALIDATION_CHECKS = {
  source: ["behavior-contracts", "real-caller-coverage", "failure-retry-persistence"],
  "imported-source": ["subsystem-build-and-contracts", "real-consumer-coverage"],
  tests: ["exact-command-execution", "assertion-and-fixture-cleanup", "current-source-identity"],
  config: ["syntax-and-semantic-validation", "startup-build-runtime-contract"],
  docs: ["links-and-headings", "code-examples", "source-reference-consistency"],
  generated: ["producer-source-identity", "reproducibility-and-integrity", "consumer-load-or-restore"],
  archive: ["manifest-and-checksum", "restore-or-retention-contract", "consumer-boundary"],
  report: ["source-and-run-provenance", "schema-and-claim-integrity", "freshness"],
  binary: ["format-and-integrity", "abi-and-consumer-load"],
  asset: ["format-and-integrity", "consumer-reference-and-access"],
};

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function classifyPath(name, isBinary = undefined) {
  const extension = path.posix.extname(name).toLowerCase();
  const base = path.posix.basename(name);
  const segments = name.split("/");
  const lower = name.toLowerCase();
  const fileType = isBinary ?? BINARY_EXTENSIONS.has(extension)
    ? "binary"
    : extension ? extension.slice(1) : "extensionless";

  let lifecycle = "asset";
  if (segments[0] === "reports") lifecycle = "report";
  else if (segments.some(part => /^(archive|archives|archive-capsules|historical|history|scratch|legacy-copy)$/i.test(part)) ||
      lower.includes(".pdim-scratch-")) lifecycle = "archive";
  else if (segments[0] === "dist" || segments[0] === "coverage" ||
      segments.includes("__pycache__") || segments.includes("generated-artifacts") ||
      lower.endsWith(".map")) lifecycle = "generated";
  else if (segments[0] === "docs" || extension === ".md" || extension === ".rst" ||
      extension === ".adoc") lifecycle = "docs";
  else if (BINARY_EXTENSIONS.has(extension) || isBinary === true) lifecycle = "binary";
  else if (segments[0] === "tests" || /(^|[._-])(test|spec)([._-]|$)/i.test(base)) lifecycle = "tests";
  else if (segments[0] === "external" && CODE_EXTENSIONS.has(extension)) lifecycle = "imported-source";
  else if (CODE_EXTENSIONS.has(extension) &&
      (segments.some(part => ["client", "server", "shared", "scripts", "script", "src", "native"].includes(part)) ||
       ["main.py", "index.js", "index.ts"].includes(base))) lifecycle = "source";
  else if (CODE_EXTENSIONS.has(extension)) lifecycle = "source";
  else if (isConfigPath(name)) lifecycle = "config";

  const evidence = evidenceFor(name, lifecycle);
  return {
    pathId: `file-${sha256(name)}`,
    fileType,
    lifecycle,
    scopeEvidence: evidence,
    sourceInput: INPUT_LIFECYCLES.has(lifecycle),
  };
}

function isConfigPath(name) {
  const base = path.posix.basename(name);
  const extension = path.posix.extname(name).toLowerCase();
  return base.startsWith(".") || /(^|[-_.])(config|lock|manifest|workflow)([-_.]|$)/i.test(base) ||
    [".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".conf", ".xml", ".properties"].includes(extension) ||
    extension === ".atlas" ||
    ["Dockerfile", "Makefile", "CMakeLists.txt", "package-lock.json"].includes(base);
}

function evidenceFor(name, lifecycle) {
  const checks = [...(PATH_VALIDATION_CHECKS[lifecycle] ?? ["path-classification-and-integrity"])];
  if (lifecycle === "config" && ["package.json", "package-lock.json", ".replit", "replit.nix"].includes(name)) {
    checks.unshift("preflight-startup-contract");
  }
  return {
    status: "UNVERIFIED",
    checks,
    reason: "This path remains in the complete repository scope; inventory alone does not prove its required checks.",
  };
}

function runGit(root, args, timeout = 10_000) {
  const result = spawnSync("git", args, {
    cwd: root,
    timeout,
    maxBuffer: 32 * 1024 * 1024,
    env: {
      PATH: process.env.PATH || "/usr/bin:/bin",
      LANG: "C",
      GIT_OPTIONAL_LOCKS: "0",
    },
  });
  if (result.error) throw new Error(`git ${args.join(" ")} unavailable: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} exited ${result.status}: ${(result.stderr || Buffer.alloc(0)).toString("utf8").trim()}`);
  }
  return result.stdout;
}

function splitNul(buffer) {
  return buffer.toString("utf8").split("\0").filter(Boolean);
}

function parseStatus(buffer) {
  const records = splitNul(buffer);
  const worktreeChanged = new Set();
  const untrackedPaths = [];
  const statusEntries = [];
  let consumedRenameSource = false;
  for (const record of records) {
    if (consumedRenameSource) {
      consumedRenameSource = false;
      continue;
    }
    const status = record.slice(0, 2);
    const name = record.slice(3);
    statusEntries.push({ status, path: name });
    if (status === "??") untrackedPaths.push(name);
    else if (status[1] !== " ") worktreeChanged.add(name);
    if (status.includes("R") || status.includes("C")) consumedRenameSource = true;
  }
  return { raw: buffer.toString("utf8"), worktreeChanged, untrackedPaths, statusEntries };
}

async function hashFile(root, relativePath, deadline) {
  const absolute = path.join(root, relativePath);
  let info;
  try {
    info = await fs.lstat(absolute);
  } catch (error) {
    if (error.code === "ENOENT") return { sha256: null, kind: "missing", bytes: 0, hashStatus: "UNAVAILABLE" };
    throw error;
  }
  if (info.isSymbolicLink()) {
    const target = await fs.readlink(absolute);
    return { sha256: sha256(`symlink\0${target}`), kind: "symlink", bytes: Buffer.byteLength(target), hashStatus: "HASHED" };
  }
  if (!info.isFile()) {
    return { sha256: null, kind: "unsupported", bytes: 0, hashStatus: "UNAVAILABLE" };
  }
  const digest = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(absolute, { highWaterMark: 256 * 1024 })) {
    if (Date.now() > deadline) throw new Error(`Inventory exceeded ${MAX_INVENTORY_MS}ms while reading ${relativePath}`);
    bytes += chunk.length;
    digest.update(chunk);
  }
  return { sha256: digest.digest("hex"), kind: "file", bytes, hashStatus: "HASHED" };
}

async function mapConcurrent(items, limit, worker) {
  const result = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      result[index] = await worker(items[index], index);
    }
  }));
  return result;
}

function sourceRevision(root) {
  return runGit(root, ["rev-parse", "HEAD"]).toString("utf8").trim();
}

function indexEntries(root) {
  const records = splitNul(runGit(root, ["ls-files", "--stage", "-z"]));
  return records.map(record => {
    const separator = record.indexOf("\t");
    const [mode, objectId, stage] = record.slice(0, separator).split(" ");
    return { path: record.slice(separator + 1), mode, objectId, stage: Number(stage) };
  });
}

async function buildInventory(root = DEFAULT_ROOT) {
  const started = Date.now();
  const deadline = started + MAX_INVENTORY_MS;
  const entries = indexEntries(root);
  if (entries.length === 0) throw new Error("Git returned an empty tracked-file inventory");
  const statusSnapshot = parseStatus(runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
  const worktreeChanged = statusSnapshot.worktreeChanged;
  const rows = await mapConcurrent(entries, 12, async entry => {
    const { path: name, mode, objectId, stage } = entry;
    const classification = classifyPath(name);
    let stat;
    if (stage !== 0) {
      stat = { sha256: null, kind: "conflict", bytes: null, hashStatus: "UNAVAILABLE" };
    } else if (worktreeChanged.has(name)) {
      stat = await hashFile(root, name, deadline);
    } else if (mode === "160000") {
      stat = { sha256: sha256(`gitlink\0${objectId}`), kind: "gitlink", bytes: null, hashStatus: "HASHED" };
    } else {
      stat = {
        sha256: null,
        kind: mode === "120000" ? "symlink" : "file",
        bytes: null,
        hashStatus: "GIT_OBJECT_ID",
      };
    }
    if (stat.kind === "unsupported" || stat.kind === "conflict") {
      classification.lifecycle = "UNVERIFIED";
      classification.scopeEvidence = evidenceFor(name, "UNVERIFIED");
    }
    return {
      path: name,
      gitMode: mode,
      gitObjectId: objectId,
      ...classification,
      ...stat,
      contentHashReason: classification.sourceInput
        ? "Unchanged tracked bytes use the Git index object ID; modified and untracked input bytes are SHA-256 hashed."
        : "Not part of the behavior-source digest; still identity-bound and included in lifecycle validation.",
    };
  });
  if (Date.now() > deadline) throw new Error(`Inventory exceeded ${MAX_INVENTORY_MS}ms`);
  const untrackedFiles = await mapConcurrent(statusSnapshot.untrackedPaths, 12, async name => {
    const classification = classifyPath(name);
    const stat = await hashFile(root, name, deadline);
    return {
      path: name,
      ...classification,
      ...stat,
      gitMode: null,
      gitObjectId: null,
      contentHashReason: classification.sourceInput
        ? "Untracked behavior input bytes are SHA-256 hashed."
        : "Not part of the behavior-source digest; still identity-bound and included in lifecycle validation.",
    };
  });
  const untrackedInputs = untrackedFiles.filter(row => row.sourceInput);
  const statuses = statusSnapshot.raw;
  const sourceInputStatuses = statusSnapshot.statusEntries
    .filter(({ path: name }) => classifyPath(name).sourceInput);
  const revision = sourceRevision(root);
  const inputRows = rows.filter(row => row.sourceInput).map(({ path: file, sha256: hash, lifecycle, gitMode, fileType, gitObjectId, hashStatus }) =>
    ({ path: file, sha256: hash, lifecycle, gitMode, fileType, gitObjectId, hashStatus }));
  const inputIdentity = sha256(canonical({
    tracked: inputRows,
    untracked: untrackedInputs.map(({ path: file, sha256: hash, lifecycle }) => ({ path: file, sha256: hash, lifecycle })),
  }));
  const dirtyInputIdentity = sha256(canonical({
    status: sourceInputStatuses,
    untrackedInputs: untrackedInputs.map(({ path: file, sha256: hash }) => ({ path: file, sha256: hash })),
    inputIdentity,
  }));
  const lifecycleCounts = Object.fromEntries(
    [...new Set(rows.map(row => row.lifecycle))].sort().map(value =>
      [value, rows.filter(row => row.lifecycle === value).length]),
  );
  const allPaths = [...rows, ...untrackedFiles];
  const countLifecycles = files => Object.fromEntries(
    [...new Set(files.map(row => row.lifecycle))].sort().map(value =>
      [value, files.filter(row => row.lifecycle === value).length]),
  );
  const pathIdentity = ({
    path: file, pathId, sha256: hash, fileType, lifecycle, sourceInput, scopeEvidence,
    kind, bytes, hashStatus, gitMode, gitObjectId,
  }) => ({
    path: file, pathId, sha256: hash, fileType, lifecycle, sourceInput, scopeEvidence,
    kind, bytes, hashStatus, gitMode, gitObjectId,
  });
  const inventoryDigest = sha256(canonical(rows.map(pathIdentity)));
  const completeInventoryDigest = sha256(canonical({
    tracked: rows.map(pathIdentity),
    untracked: untrackedFiles.map(pathIdentity),
  }));
  const missing = rows.filter(row => row.kind === "missing").map(row => row.path);
  const missingBehavior = allPaths
    .filter(row => row.kind === "missing" && (row.sourceInput || row.lifecycle === "binary"))
    .map(row => row.path);
  const missingNonBehavioral = allPaths
    .filter(row => row.kind === "missing" && !row.sourceInput && row.lifecycle !== "binary")
    .map(row => row.path);
  const unsupported = rows.filter(row => ["unsupported", "conflict"].includes(row.kind)).map(row => row.path);
  const unsupportedUntracked = untrackedFiles.filter(row => ["unsupported", "conflict"].includes(row.kind)).map(row => row.path);
  const identityUnavailable = allPaths
    .filter(row => row.sourceInput && !["HASHED", "GIT_OBJECT_ID"].includes(row.hashStatus))
    .map(row => row.path);
  const validationStatusCounts = Object.fromEntries(
    [...new Set(allPaths.map(row => row.scopeEvidence.status))].sort().map(status =>
      [status, allPaths.filter(row => row.scopeEvidence.status === status).length]),
  );
  const inventory = {
    schemaVersion: INVENTORY_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    sourceIdentity: {
      revision,
      inventorySha256: inventoryDigest,
      completeInventorySha256: completeInventoryDigest,
      inputInventorySha256: inputIdentity,
      inputIdentityMethod: "SHA-256 of canonical file identities; clean tracked inputs use Git index object IDs, dirty and untracked inputs use SHA-256 of current bytes.",
      dirtyInputSha256: dirtyInputIdentity,
      dirty: statuses.length > 0,
    },
    trackedPathCount: rows.length,
    untrackedPathCount: untrackedFiles.length,
    fullPathCount: allPaths.length,
    lifecycleCounts,
    untrackedLifecycleCounts: countLifecycles(untrackedFiles),
    fullLifecycleCounts: countLifecycles(allPaths),
    validationStatusCounts,
    trackedFiles: rows,
    untrackedFiles,
    untrackedInputFiles: untrackedInputs.map(({ path: file, sha256: hash, lifecycle, fileType, hashStatus }) =>
      ({ path: file, sha256: hash, lifecycle, fileType, hashStatus })),
    missingTrackedPaths: missing,
    missingUntrackedPaths: untrackedFiles.filter(row => row.kind === "missing").map(row => row.path),
    missingBehaviorPaths: missingBehavior,
    missingNonBehavioralPaths: missingNonBehavioral,
    missingNonInputPaths: missingNonBehavioral,
    unsupportedTrackedPaths: unsupported,
    unsupportedUntrackedPaths: unsupportedUntracked,
    unsupportedPaths: [...unsupported, ...unsupportedUntracked],
    inputIdentityUnavailablePaths: identityUnavailable,
    inventorySha256: inventoryDigest,
    completeInventorySha256: completeInventoryDigest,
    inventoryDurationMs: Date.now() - started,
  };
  return inventory;
}

function sealReport(report) {
  const copy = { ...report };
  delete copy.integrity;
  return { ...copy, integrity: { algorithm: "sha256", reportSha256: sha256(canonical(copy)) } };
}

function verifyReport(report) {
  if (!report || typeof report !== "object" || report.schemaVersion !== SCHEMA_VERSION ||
      report.integrity?.algorithm !== "sha256" || typeof report.integrity.reportSha256 !== "string") return false;
  const copy = { ...report };
  delete copy.integrity;
  return sha256(canonical(copy)) === report.integrity.reportSha256;
}

function statusFromCode(code, timedOut, blocked = false) {
  if (blocked) return "BLOCKED";
  if (timedOut) return "FAIL";
  return code === 0 ? "PASS" : "FAIL";
}

function commandResult(id, command, args, result) {
  return {
    id,
    command: [command, ...args],
    status: result.status,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    interrupted: result.interrupted,
    durationMs: result.durationMs,
    output: result.output ?? "",
    log: result.log,
    logSha256: result.logSha256,
    nextAction: result.status === "PASS" ? null : result.nextAction,
  };
}

async function writeAtomic(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, content, { flag: "wx", mode: 0o600 });
  await fs.rename(temp, file);
}

async function ensurePrivateDirectory(root, parts) {
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Private output path is not a real directory: ${path.relative(root, current)}`);
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await fs.mkdir(current, { mode: 0o700 });
      const created = await fs.lstat(current);
      if (created.isSymbolicLink() || !created.isDirectory()) {
        throw new Error(`Private output path changed during creation: ${path.relative(root, current)}`);
      }
    }
  }
  await fs.chmod(current, 0o700);
  return current;
}

async function runOwned(command, args, {
  cwd,
  timeoutMs,
  logPath,
  env = cleanEnvironment(),
  signal,
} = {}) {
  const started = Date.now();
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  const output = createWriteStream(logPath, { flags: "w", mode: 0o600 });
  await new Promise((resolve, reject) => {
    output.once("open", resolve);
    output.once("error", reject);
  });
  let child;
  let timedOut = false;
  let interrupted = false;
  let settled = false;
  let timeout;
  let hardKill;
  let abortHandler;
  let resolveClose;
  const closed = new Promise(resolve => { resolveClose = resolve; });
  const terminate = (reason) => {
    if (!child || settled) return;
    if (reason === "timeout") timedOut = true;
    else interrupted = true;
    try { process.kill(-child.pid, "SIGTERM"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
    hardKill = setTimeout(() => {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }, TERMINATION_GRACE_MS);
    hardKill.unref();
  };
  try {
    child = spawn(command, args, {
      cwd, env, detached: process.platform !== "win32",
      stdio: ["ignore", output, output],
    });
    child.once("error", error => {
      output.write(`\n[repository-verification] ${error.message}\n`);
      settled = true;
      resolveClose(127);
    });
    child.once("close", code => {
      settled = true;
      clearTimeout(hardKill);
      resolveClose(code ?? 1);
    });
    timeout = setTimeout(() => terminate("timeout"), timeoutMs);
    timeout.unref();
    if (signal) {
      abortHandler = () => terminate("interrupted");
      if (signal.aborted) abortHandler();
      else signal.addEventListener("abort", abortHandler, { once: true });
    }
    const exitCode = await closed;
    clearTimeout(timeout);
    if (signal && abortHandler) signal.removeEventListener("abort", abortHandler);
    const outputClosed = new Promise(resolve => output.once("close", resolve));
    output.end();
    await outputClosed;
    const text = await fs.readFile(logPath, "utf8").catch(() => "");
    const blocked = exitCode === 127 && /\b(?:ENOENT|not found)\b/i.test(text);
    const status = statusFromCode(exitCode, timedOut, blocked);
    return {
      status,
      exitCode,
      timedOut,
      interrupted,
      durationMs: Date.now() - started,
      output: text.slice(-12_000),
      log: logPath,
      logSha256: sha256(text),
      nextAction: status === "BLOCKED" ? `Install or expose ${command}, then rerun this check.` :
        timedOut ? `Investigate the timeout; the owned process group was terminated after ${timeoutMs}ms.` :
          interrupted ? "Rerun the interrupted verification when ready." :
            status === "FAIL" ? `Inspect ${logPath} and fix the reported local failure.` : null,
    };
  } finally {
    clearTimeout(timeout);
    if (signal && abortHandler) signal.removeEventListener("abort", abortHandler);
    if (!output.closed) output.destroy();
  }
}

function cleanEnvironment() {
  return {
    PATH: process.env.PATH || "/usr/bin:/bin",
    HOME: process.env.HOME || "/tmp",
    TMPDIR: process.env.TMPDIR || "/tmp",
    LANG: "C",
    CI: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
}

async function runLocalCheck(id, command, args, root, runDirectory, timeoutMs = PREFLIGHT_COMMAND_TIMEOUT_MS) {
  const logPath = path.join(runDirectory, "logs", `${id}.log`);
  const result = await runOwned(command, args, { cwd: root, timeoutMs, logPath });
  return commandResult(id, command, args, result);
}

async function localPreflight(root, runDirectory, inventory) {
  const checks = [];
  const manifestPath = path.join(root, "package.json");
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    const dev = manifest?.scripts?.dev;
    const launcher = await fs.readFile(path.join(root, "scripts", "start-dev.sh"), "utf8");
    const readinessGate = launcher.indexOf('if [[ "$_READINESS_STATUS" != "0" ]]');
    const completionAnalysis = launcher.indexOf("node scripts/testing/repository-verification.mjs dev &");
    if (dev !== "bash scripts/start-dev.sh" || readinessGate < 0 ||
        completionAnalysis <= readinessGate) {
      throw new Error("npm run dev must start the app directly and defer repository completion analysis until listener readiness");
    }
    checks.push({
      id: "startup-contract",
      command: ["read package.json and scripts/start-dev.sh", "verify app-first startup and readiness-gated completion analysis"],
      status: "PASS",
      exitCode: 0,
      timedOut: false,
      durationMs: 0,
      output: "The development command starts the app directly; bounded repository understanding and Atlas start after configured listeners are ready.",
    });
  } catch (error) {
    checks.push({
      id: "startup-contract",
      command: ["read package.json and scripts/start-dev.sh", "verify app-first startup and readiness-gated completion analysis"],
      status: "FAIL",
      exitCode: 1,
      timedOut: false,
      durationMs: 0,
      output: error.message,
      nextAction: "Restore the app-first npm dev launcher and run completion analysis only after configured listener readiness.",
    });
  }

  const missingBehaviorPaths = inventory.missingBehaviorPaths ?? inventory.missingTrackedPaths;
  const missingNonBehavioralPaths = inventory.missingNonBehavioralPaths ?? [];
  const unsupportedPaths = inventory.unsupportedPaths ?? inventory.unsupportedTrackedPaths;
  if (missingBehaviorPaths.length || unsupportedPaths.length ||
      inventory.inputIdentityUnavailablePaths?.length) {
    const identityUnavailable = inventory.inputIdentityUnavailablePaths?.length > 0;
    checks.push({
      id: "tracked-inventory",
      command: ["git ls-files -z", "git status --untracked-files=all", "hash and classify every in-scope path"],
      status: identityUnavailable && !missingBehaviorPaths.length ? "BLOCKED" : "FAIL",
      exitCode: 1,
      timedOut: false,
      durationMs: inventory.inventoryDurationMs,
      output: JSON.stringify({
        missingBehavior: missingBehaviorPaths.slice(0, 100),
        missingNonBehavioral: missingNonBehavioralPaths.length,
        unsupported: unsupportedPaths.slice(0, 100),
        identityUnavailable: (inventory.inputIdentityUnavailablePaths ?? []).slice(0, 100),
      }),
      nextAction: "Restore missing behavior inputs or required assets, or resolve unavailable input hashes; every path remains listed in the inventory.",
    });
  } else {
    checks.push({
      id: "tracked-inventory",
      command: ["git ls-files -z", "git status --untracked-files=all", "hash and classify every in-scope path"],
      status: "PASS",
      exitCode: 0,
      timedOut: false,
      durationMs: inventory.inventoryDurationMs,
      output: `${inventory.trackedPathCount} tracked and ${inventory.untrackedPathCount ?? 0} untracked paths classified (${inventory.fullPathCount ?? inventory.trackedPathCount} total); ${inventory.fullLifecycleCounts?.source ?? inventory.lifecycleCounts.source ?? 0} source, ${inventory.fullLifecycleCounts?.tests ?? inventory.lifecycleCounts.tests ?? 0} test, and ${inventory.fullLifecycleCounts?.report ?? inventory.lifecycleCounts.report ?? 0} report paths; all path types remain in validation scope.`,
    });
  }

  const required = [
    ["node", process.execPath, ["--version"]],
    ["npm", "npm", ["--version"]],
    ["git", "git", ["--version"]],
    ["bash", "bash", ["--version"]],
    ["local-tsx", path.join(root, "node_modules/.bin/tsx"), ["--version"]],
  ];
  for (const [id, command, args] of required) {
    checks.push(await runLocalCheck(`tool-${id}`, command, args, root, runDirectory));
  }
  checks.push(await runLocalCheck(
    "launcher-shell-syntax", "bash", ["-n", "scripts/start-dev.sh"], root, runDirectory,
  ));
  checks.push(await runLocalCheck(
    "controller-syntax", process.execPath, ["--check", "scripts/testing/repository-verification.mjs"], root, runDirectory,
  ));

  const externalPrerequisites = [
    { id: "private-development-storage", status: "UNVERIFIED", reason: "The existing launcher checks its required development storage configuration; this offline gate does not read secrets." },
    { id: "local-services-and-database", status: "UNVERIFIED", reason: "Redis, sidecars, database reachability, migrations, and application health are outside this repository-only preflight." },
    { id: "providers-and-deployment", status: "BLOCKED", reason: "Provider delivery, production data, and deployment are intentionally not contacted or mutated by this controller." },
    { id: "hardware-and-device-acceptance", status: "BLOCKED", reason: "Specialized hardware and real desktop/mobile devices are not exercised by local preflight." },
  ];
  return { checks, externalPrerequisites };
}

function findingFromCheck(check) {
  if (check.status === "PASS" || check.status === "NOT APPLICABLE") return null;
  return {
    checkId: check.id,
    status: check.status,
    command: check.command,
    exitCode: check.exitCode,
    timedOut: check.timedOut,
    output: check.output,
    nextAction: check.nextAction ?? `Inspect the retained output for ${check.id} and rerun after correction.`,
  };
}

function overallGateStatus(checks) {
  if (checks.some(check => check.status === "FAIL")) return "FAIL";
  if (checks.some(check => check.status === "BLOCKED")) return "BLOCKED";
  if (checks.some(check => check.status === "UNVERIFIED")) return "UNVERIFIED";
  return "PASS";
}

function renderMarkdown(report, inventory) {
  const lines = [
    "# Repository verification",
    "",
    `- Mode: ${report.mode}`,
    `- Gate: **${report.gateStatus}**`,
    `- Overall readiness: **${report.readinessStatus}**`,
    `- Revision: \`${report.sourceIdentity?.revision ?? "unavailable"}\``,
    `- Input identity: \`${report.sourceIdentity?.inputInventorySha256 ?? "unavailable"}\``,
    `- Dirty-input identity: \`${report.sourceIdentity?.dirtyInputSha256 ?? "unavailable"}\``,
    `- Tracked and untracked paths: ${inventory?.trackedPathCount ?? "unavailable"} + ${inventory?.untrackedPathCount ?? 0} = ${inventory?.fullPathCount ?? inventory?.trackedPathCount ?? "unavailable"} (enumerated; no completeness percentage)`,
    `- Complete inventory: \`${inventory?.completeInventorySha256 ?? "unavailable"}\``,
    `- Report integrity: \`${report.integrity?.reportSha256 ?? "unsealed"}\``,
    "",
    "## Checks",
    "",
    `- File-to-check mapping: \`${report.inventory?.path ?? "unavailable"}\` (SHA-256 \`${report.inventory?.sha256 ?? "unavailable"}\`)`,
    "",
    "| Check | Status | Exact command | Exit | Duration | Evidence |",
    "| --- | --- | --- | ---: | ---: | --- |",
  ];
  for (const check of report.checks ?? []) {
    const command = (check.command ?? []).join(" ").replaceAll("|", "\\|");
    const evidence = String(check.log ?? check.output ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");
    lines.push(`| ${check.id} | ${check.status} | \`${command}\` | ${check.exitCode ?? "—"} | ${check.durationMs ?? 0} ms | ${evidence} |`);
  }
  const lifecycleCounts = inventory?.fullLifecycleCounts ?? report.inventory?.lifecycleCounts ?? {};
  if (Object.keys(lifecycleCounts).length) {
    lines.push("", "## Full path lifecycle counts", "", "| Lifecycle | Paths |", "| --- | ---: |");
    for (const [lifecycle, count] of Object.entries(lifecycleCounts)) {
      lines.push(`| ${lifecycle} | ${count} |`);
    }
  }
  if (report.skipped?.length) {
    lines.push("", "## Skipped checks and blockers", "");
    for (const item of report.skipped) lines.push(`- **${item.status} — ${item.id}:** ${item.reason}`);
  }
  if (report.findings?.length) {
    lines.push("", "## Findings", "");
    for (const finding of report.findings) {
      lines.push(`- **${finding.status} — ${finding.checkId}:** ${finding.output || "No diagnostic output."} Next: ${finding.nextAction}`);
    }
  }
  if (report.externalPrerequisites?.length) {
    lines.push("", "## External and runtime prerequisites", "");
    for (const item of report.externalPrerequisites) lines.push(`- **${item.status} — ${item.id}:** ${item.reason}`);
  }
  lines.push(
    "",
    "This finite local report is not a production-readiness certification. A pass applies only to the listed commands and source identity.",
    "",
  );
  return lines.join("\n");
}

async function saveReport(runDirectory, report, inventory) {
  const inventoryPath = path.join(runDirectory, "inventory.json");
  await writeAtomic(inventoryPath, `${JSON.stringify(inventory, null, 2)}\n`);
  report.inventory = {
    path: path.relative(report.repositoryRoot ?? DEFAULT_ROOT, inventoryPath),
    sha256: sha256(await fs.readFile(inventoryPath)),
    trackedPathCount: inventory.trackedPathCount,
    lifecycleCounts: inventory.lifecycleCounts,
  };
  report.sourceIdentity = inventory.sourceIdentity;
  report.findings = (report.checks ?? []).map(findingFromCheck).filter(Boolean);
  report.gateStatus = overallGateStatus(report.checks ?? []);
  report.readinessStatus = "UNVERIFIED";
  report.productionReady = false;
  const sealed = sealReport(report);
  if (!verifyReport(sealed)) throw new Error("Internal report integrity verification failed");
  await writeAtomic(path.join(runDirectory, "report.json"), `${JSON.stringify(sealed, null, 2)}\n`);
  await writeAtomic(path.join(runDirectory, "report.md"), renderMarkdown(sealed, inventory));
  return sealed;
}

function newRunDirectory(root) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(root, ".local", "repository-verification", "runs", `${timestamp}-${process.pid}-${randomUUID()}`);
}

async function runPreflight(root, runDirectory, { mode = "preflight" } = {}) {
  const startedAt = new Date().toISOString();
  let inventory = {
    schemaVersion: INVENTORY_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    sourceIdentity: {
      revision: null,
      inventorySha256: null,
      completeInventorySha256: null,
      inputInventorySha256: null,
      dirtyInputSha256: null,
      dirty: null,
    },
    trackedPathCount: 0,
    untrackedPathCount: 0,
    fullPathCount: 0,
    lifecycleCounts: {},
    untrackedLifecycleCounts: {},
    fullLifecycleCounts: {},
    validationStatusCounts: {},
    trackedFiles: [],
    untrackedFiles: [],
    untrackedInputFiles: [],
    missingTrackedPaths: [],
    missingUntrackedPaths: [],
    missingBehaviorPaths: [],
    missingNonBehavioralPaths: [],
    missingNonInputPaths: [],
    unsupportedTrackedPaths: [],
    unsupportedUntrackedPaths: [],
    unsupportedPaths: [],
    inventorySha256: null,
    completeInventorySha256: null,
    inventoryDurationMs: 0,
    error: null,
  };
  const checks = [];
  let externalPrerequisites = [];
  try {
    inventory = await buildInventory(root);
    const result = await localPreflight(root, runDirectory, inventory);
    checks.push(...result.checks);
    externalPrerequisites = result.externalPrerequisites;
  } catch (error) {
    inventory.error = error.message;
    checks.push({
      id: "tracked-inventory",
      command: ["git ls-files -z", "hash and classify every tracked path"],
      status: /unavailable|not a git repository|timed out/i.test(error.message) ? "BLOCKED" : "FAIL",
      exitCode: 1,
      timedOut: /exceeded|timed out/i.test(error.message),
      durationMs: 0,
      output: error.message,
      nextAction: "Restore Git access and rerun; inventory failure must not be treated as a pass.",
    });
  }
  let afterInventory;
  if (inventory.sourceIdentity.inputInventorySha256) {
    try {
      afterInventory = await buildInventory(root);
      const unchanged = inventory.sourceIdentity.inputInventorySha256 === afterInventory.sourceIdentity.inputInventorySha256 &&
        inventory.sourceIdentity.dirtyInputSha256 === afterInventory.sourceIdentity.dirtyInputSha256;
      checks.push({
        id: "source-drift",
        command: ["rehash tracked and untracked inputs", "compare preflight input identity"],
        status: unchanged ? "PASS" : "FAIL",
        exitCode: unchanged ? 0 : 1,
        timedOut: false,
        durationMs: afterInventory.inventoryDurationMs,
        output: unchanged ? "Behavior-relevant input identity stayed unchanged during preflight." :
          `Source changed during preflight: before=${inventory.sourceIdentity.inputInventorySha256}; after=${afterInventory.sourceIdentity.inputInventorySha256}.`,
        nextAction: unchanged ? null : "Rerun from a stable checkout; do not reuse this report as current evidence.",
      });
      if (!unchanged) inventory = afterInventory;
    } catch (error) {
      checks.push({
        id: "source-drift",
        command: ["rehash tracked and untracked inputs", "compare preflight input identity"],
        status: "FAIL",
        exitCode: 1,
        timedOut: /exceeded|timed out/i.test(error.message),
        durationMs: 0,
        output: error.message,
        nextAction: "Investigate the failed final source snapshot and rerun.",
      });
    }
  }
  const report = {
    schemaVersion: SCHEMA_VERSION,
    mode,
    repositoryRoot: root,
    startedAt,
    finishedAt: new Date().toISOString(),
    scope: mode === "dev"
      ? "Bounded repository checks and source-bound completion analysis; no application services, provider calls, migrations, or production systems are included in this report."
      : "Bounded offline repository checks only; no application services, credentials, migrations, providers, or production systems.",
    executionPolicy: {
      inventoryDeadlineMs: MAX_INVENTORY_MS,
      perCommandTimeoutMs: PREFLIGHT_COMMAND_TIMEOUT_MS,
      maximumExpectedDurationMs: mode === "dev" ? null : 120_000,
      concurrentFileReads: 12,
      retries: 0,
      ...(mode === "dev" ? {
        repositoryAnalysisLimits: {
          maxFiles: 50_000,
          maxFileBytes: 2 * 1024 * 1024,
          maxTotalBytes: 256 * 1024 * 1024,
          atlasPasses: 2,
        },
      } : {}),
    },
    checks,
    externalPrerequisites,
    skipped: [
      { id: "full-test-groups", status: "UNVERIFIED", reason: "The comprehensive repository suite is available only through the explicit verify:repository command." },
      { id: "provider-destructive-hardware-production", status: "BLOCKED", reason: "These checks require separate authorization, owned isolated resources, hardware, or deployment access." },
    ],
  };
  return { report: await saveReport(runDirectory, report, inventory), inventory };
}

async function runFullSweep(root, runDirectory, abortController) {
  const startedAt = new Date().toISOString();
  const preflight = await runPreflight(root, runDirectory);
  if (preflight.report.gateStatus !== "PASS") {
    const report = {
      ...preflight.report,
      mode: "full",
      startedAt,
      finishedAt: new Date().toISOString(),
      skipped: [
        ...(preflight.report.skipped ?? []),
        { id: "full-test-groups", status: "BLOCKED", reason: "Required local preflight did not pass; existing verification groups were not started." },
      ],
    };
    return saveReport(runDirectory, report, preflight.inventory);
  }

  const outputDirectory = path.join(runDirectory, "existing-groups");
  const python = await findExecutable("python3", root);
  const args = [
    path.join(root, "scripts/testing/run-all.py"),
    "--output", outputDirectory,
  ];
  const childLog = path.join(runDirectory, "logs", "full-sweep.log");
  const result = await runOwned(python ?? "python3", args, {
    cwd: root,
    timeoutMs: FULL_SWEEP_TIMEOUT_MS,
    logPath: childLog,
    env: cleanEnvironment(),
    signal: abortController.signal,
  });
  const checks = [...preflight.report.checks];
  checks.push(commandResult(
    "existing-verification-groups", python ?? "python3", args, result,
  ));
  let groupsReport = null;
  try {
    groupsReport = JSON.parse(await fs.readFile(path.join(outputDirectory, "orchestration/results.json"), "utf8"));
  } catch {
    checks[checks.length - 1].status = result.status === "PASS" ? "FAIL" : result.status;
    checks[checks.length - 1].output += "\nExisting runner did not produce a readable orchestration results file.";
  }
  if (groupsReport) {
    for (const row of [...(groupsReport.runs ?? []), ...(groupsReport.postprocessing ?? [])]) {
      const status = row.timedOut ? "FAIL" : row.exitCode === 0 && row.status === "passed" ? "PASS" : row.status === "blocked" ? "BLOCKED" : "FAIL";
      checks.push({
        id: `group:${row.group ?? "postprocessing"}/${row.id}`,
        command: row.command ?? [],
        status,
        exitCode: row.exitCode,
        timedOut: Boolean(row.timedOut),
        durationMs: Math.round((row.durationSeconds ?? 0) * 1000),
        log: row.log,
        logSha256: row.logSha256,
        output: row.error ?? "",
        nextAction: status === "PASS" ? null : `Inspect retained group output ${row.log ?? ""} and resolve its concrete failure or prerequisite.`,
      });
    }
    const sourceReceiptStatus = groupsReport.sourceInputsUnchanged === true ? "PASS" :
      groupsReport.sourceInputsUnchanged === false ? "FAIL" : "BLOCKED";
    checks.push({
      id: "existing-runner-source-integrity",
      command: ["scripts/testing/common.py source_inputs", "compare existing runner input receipt"],
      status: sourceReceiptStatus,
      exitCode: sourceReceiptStatus === "PASS" ? 0 : 1,
      timedOut: false,
      durationMs: 0,
      output: `Existing runner sourceInputsUnchanged=${String(groupsReport.sourceInputsUnchanged)}; sha256=${groupsReport.sourceInputsSha256 ?? "unavailable"}.`,
      nextAction: sourceReceiptStatus === "PASS" ? null : "Treat group outcomes as stale or blocked; inspect the runner's source-input receipt and rerun on stable inputs.",
    });
  }
  const readinessOutput = path.join(runDirectory, "launch-readiness");
  const readinessArgs = [
    path.join(root, "scripts/testing/launch-readiness-audit.py"),
    "--register", path.join(outputDirectory, "platform-register.json"),
    "--plan", path.join(outputDirectory, "completion-plan.json"),
    "--output", readinessOutput,
  ];
  let readinessCheck;
  if (result.interrupted || result.timedOut || result.status === "BLOCKED") {
    readinessCheck = {
      id: "launch-readiness-audit",
      command: [python ?? "python3", ...readinessArgs],
      status: "BLOCKED",
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      output: "The launch-readiness audit was not started because the full verification runner was interrupted, timed out, or unavailable.",
      nextAction: "Resolve or restart the incomplete full sweep before relying on a launch-readiness assessment.",
    };
  } else {
    const readinessResult = await runOwned(python ?? "python3", readinessArgs, {
      cwd: root,
      timeoutMs: 180_000,
      logPath: path.join(runDirectory, "logs", "launch-readiness-audit.log"),
      env: cleanEnvironment(),
      signal: abortController.signal,
    });
    readinessCheck = commandResult("launch-readiness-audit", python ?? "python3", readinessArgs, readinessResult);
    if (readinessCheck.status === "PASS") {
      const summaryLine = readinessResult.output.trim().split("\n").at(-1);
      try {
        const auditSummary = JSON.parse(summaryLine);
        readinessCheck.output = JSON.stringify(auditSummary);
        if (auditSummary.sourceFreshness !== "PASS") {
          readinessCheck.status = "UNVERIFIED";
          readinessCheck.nextAction = "Refresh the canonical register and completion plan from current source, then rerun the full verification.";
        }
      } catch {
        readinessCheck.status = "FAIL";
        readinessCheck.nextAction = "Inspect the retained launch-readiness audit output; its source-freshness summary could not be verified.";
      }
    }
  }
  checks.push(readinessCheck);
  const after = await buildInventory(root).catch(error => ({ error: error.message }));
  const beforeIdentity = preflight.inventory.sourceIdentity;
  const drift = !after.sourceIdentity ||
    beforeIdentity.inputInventorySha256 !== after.sourceIdentity.inputInventorySha256 ||
    beforeIdentity.dirtyInputSha256 !== after.sourceIdentity.dirtyInputSha256;
  checks.push({
    id: "full-sweep-source-drift",
    command: ["rehash tracked and untracked inputs", "compare pre-run and post-run identity"],
    status: drift ? "FAIL" : "PASS",
    exitCode: drift ? 1 : 0,
    timedOut: false,
    durationMs: after.inventoryDurationMs ?? 0,
    output: drift ? `Source identity changed or final inventory failed: ${after.error ?? `${beforeIdentity.inputInventorySha256} -> ${after.sourceIdentity?.inputInventorySha256}`}` :
      "Behavior-relevant source inputs remained unchanged throughout the full sweep.",
    nextAction: drift ? "Treat group results as stale, inspect changed input paths, and rerun from a stable checkout." : null,
  });
  checks.push({
    id: "providers-deployment-hardware-destructive",
    command: [],
    status: "BLOCKED",
    exitCode: null,
    timedOut: false,
    durationMs: 0,
    output: "Provider, production/deployment, destructive, and specialized hardware/device checks were not run.",
    nextAction: "Use a separately authorized, isolated acceptance procedure for each external prerequisite.",
  });
  const report = {
    schemaVersion: SCHEMA_VERSION,
    mode: "full",
    startedAt,
    finishedAt: new Date().toISOString(),
    scope: "Existing local verification groups; reports are source-bound. External, destructive, hardware, and deployment acceptance remains blocked.",
    executionPolicy: {
      fullSweepTimeoutMs: FULL_SWEEP_TIMEOUT_MS,
      readinessAuditTimeoutMs: 180_000,
      commandOrdering: "sequential",
      processGroupTerminationGraceMs: TERMINATION_GRACE_MS,
      retries: 0,
    },
    checks,
    externalPrerequisites: preflight.report.externalPrerequisites,
    skipped: [
      { id: "provider-checks", status: "BLOCKED", reason: "No provider credentials are forwarded and no provider group is opted in." },
      { id: "production-deployment-checks", status: "BLOCKED", reason: "Production and deployment are not accessed." },
      { id: "destructive-hardware-device-checks", status: "BLOCKED", reason: "Requires separate explicit authorization or unavailable hardware." },
      { id: "readiness-gauge", status: "UNVERIFIED", reason: "Its generic profile includes health, environment, build, and test checks outside this offline orchestration; the source-bound launch-readiness audit is run separately." },
    ],
    existingRunner: {
      command: [python ?? "python3", ...args],
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      interrupted: result.interrupted,
      log: childLog,
      resultPath: path.join(outputDirectory, "orchestration/results.json"),
      sourceInputsUnchanged: groupsReport?.sourceInputsUnchanged ?? null,
      selectedGroups: groupsReport?.selectedGroups ?? [],
      runnerStatus: groupsReport?.status ?? "unavailable",
    },
  };
  const finalInventory = after.sourceIdentity ? after : preflight.inventory;
  return saveReport(runDirectory, report, finalInventory);
}

async function findExecutable(name, cwd) {
  const result = spawnSync("bash", ["-c", "command -v -- \"$1\"", "verification", name], {
    cwd, encoding: "utf8", timeout: 3_000, env: cleanEnvironment(),
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

function installSignalHandlers(controller) {
  const handler = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  return () => {
    process.off("SIGINT", handler);
    process.off("SIGTERM", handler);
  };
}

function parseArgs(args) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) return { help: true };
  const mode = args[0] ?? "preflight";
  const options = { mode, root: DEFAULT_ROOT, apply: false };
  for (let index = 1; index < args.length; index++) {
    if (args[index] === "--root" && args[index + 1]) options.root = path.resolve(args[++index]);
    else if (args[index] === "--plan" && args[index + 1]) options.planPath = path.resolve(args[++index]);
    else if (args[index] === "--plan-sha256" && args[index + 1]) options.expectedPlanSha256 = args[++index];
    else if (args[index] === "--apply") options.apply = true;
    else if (args[index] === "--help" || args[index] === "-h") return { help: true };
    else throw new Error(`Unknown argument: ${args[index]}`);
  }
  if (!["dev", "preflight", "full", "execute"].includes(mode)) throw new Error(`Unknown mode: ${mode}`);
  if (mode === "execute" && !options.planPath) throw new Error("execute mode requires --plan <manifest.json>");
  if (mode !== "execute" && (options.planPath || options.expectedPlanSha256 || options.apply)) {
    throw new Error("--plan, --plan-sha256, and --apply are valid only in execute mode");
  }
  return options;
}

async function main(args = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(args);
  } catch (error) {
    console.error(`repository-verification: ${error.message}`);
    return 2;
  }
  if (options.help) {
    console.log("Usage: node scripts/testing/repository-verification.mjs [dev|preflight|full|execute] [options]");
    console.log("dev runs bounded preflight plus repository understanding and Atlas; preflight runs checks only; full runs local verification groups.");
    console.log("execute applies a reviewed source-bound plan only when --apply and --plan-sha256 are supplied.");
    return 0;
  }
  const controller = new AbortController();
  const removeHandlers = installSignalHandlers(controller);
  if (options.mode === "execute") {
    try {
      const { executeCompletionPlan } = await import("./completion-executor.mjs");
      const report = await executeCompletionPlan({
        ...options,
        signal: controller.signal,
        env: process.env,
      });
      await reportLearningOutcome(options.root, path.dirname(report.reportPath), report);
      console.log(`Completion plan ${report.status}; product readiness remains ${report.readinessStatus}.`);
      console.log(`Report: ${report.reportPath}`);
      console.log(`Journal: ${report.journalPath}`);
      if (report.blockReason) console.error(report.blockReason);
      return ["APPLIED_VERIFIED", "ALREADY_APPLIED_VERIFIED", "DRY_RUN_READY"].includes(report.status) ? 0 : 1;
    } catch (error) {
      console.error(`repository-verification: ${error.message}`);
      return 1;
    } finally {
      removeHandlers();
    }
  }
  const runDirectory = newRunDirectory(options.root);
  let result;
  try {
    result = options.mode === "preflight" || options.mode === "dev"
      ? await runPreflight(options.root, runDirectory, { mode: options.mode })
      : { report: await runFullSweep(options.root, runDirectory, controller) };
  } catch (error) {
    console.error(`repository-verification: ${error.message}`);
    return 1;
  } finally {
    removeHandlers();
  }
  const report = result.report;
  await reportLearningOutcome(options.root, runDirectory, report);
  console.log(`Repository verification ${report.gateStatus}; readiness remains ${report.readinessStatus}.`);
  console.log(`Report: ${path.join(runDirectory, "report.md")}`);
  console.log(`Inventory: ${path.join(runDirectory, "inventory.json")}`);
  for (const finding of report.findings ?? []) {
    console.error(`${finding.status}: ${finding.checkId}: ${finding.output}`);
    if (finding.nextAction) console.error(`  Next: ${finding.nextAction}`);
  }
  return report.gateStatus === "PASS" ? 0 : 1;
}

export async function runPythonRepositoryInventory({
  root,
  runDirectory,
  report,
  runner = runOwned,
  inventoryBuilder = buildInventory,
} = {}) {
  const sourceIdentity = report?.sourceIdentity;
  const driftCheck = report?.checks?.find(check => check.id === "source-drift");
  if (report?.mode !== "dev" || driftCheck?.status !== "PASS") {
    return {
      role: "supplemental-local-inventory",
      readinessImpact: "NONE",
      status: "BLOCKED",
      reason: "Python inventory requires a passing dev source-drift check.",
    };
  }
  if (!/^[a-f0-9]{64}$/.test(sourceIdentity?.inputInventorySha256 ?? "") ||
      !/^[a-f0-9]{64}$/.test(sourceIdentity?.dirtyInputSha256 ?? "")) {
    return {
      role: "supplemental-local-inventory",
      readinessImpact: "NONE",
      status: "BLOCKED",
      reason: "The dev verification report lacks valid source identity digests.",
    };
  }

  root = path.resolve(root);
  const scriptPath = path.join(root, "production_audit_understand.py");
  const outputDirectory = path.join(root, ".local", "repository-verification", "python-inventory");
  const reportDirectory = path.join(outputDirectory, "understanding");
  const logPath = path.join(runDirectory, "logs", "python-repository-understanding.log");
  try {
    const scriptInfo = await fs.lstat(scriptPath);
    if (scriptInfo.isSymbolicLink() || !scriptInfo.isFile() || scriptInfo.size > 2 * 1024 * 1024) {
      throw new Error("Python understanding entry point is not a bounded regular file");
    }
    await ensurePrivateDirectory(root, [".local", "repository-verification", "python-inventory"]);
    const args = [
      "-B", scriptPath,
      "--repo", root,
      "--output", outputDirectory,
      "--source-input-sha256", sourceIdentity.inputInventorySha256,
      "--source-dirty-sha256", sourceIdentity.dirtyInputSha256,
    ];
    const result = await runner("python3", args, {
      cwd: root,
      timeoutMs: 180_000,
      logPath,
      env: cleanEnvironment(),
    });
    if (result.status !== "PASS") {
      return {
        role: "supplemental-local-inventory",
        readinessImpact: "NONE",
        status: result.status,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
        reportDirectory: path.relative(root, reportDirectory),
        log: path.relative(root, logPath),
        reason: result.nextAction ?? "The Python source inventory did not complete.",
      };
    }

    const after = await inventoryBuilder(root);
    const sourceIdentityMatches =
      after.sourceIdentity?.inputInventorySha256 === sourceIdentity.inputInventorySha256 &&
      after.sourceIdentity?.dirtyInputSha256 === sourceIdentity.dirtyInputSha256;
    return {
      role: "supplemental-local-inventory",
      readinessImpact: "NONE",
      status: sourceIdentityMatches ? "GENERATED" : "STALE",
      exitCode: 0,
      timedOut: false,
      durationMs: result.durationMs,
      reportDirectory: path.relative(root, reportDirectory),
      reportPath: path.relative(root, path.join(reportDirectory, "intent_map.json")),
      log: path.relative(root, logPath),
      sourceIdentityMatches,
      reason: sourceIdentityMatches
        ? null
        : "Repository inputs changed while the Python inventory was running.",
    };
  } catch (error) {
    return {
      role: "supplemental-local-inventory",
      readinessImpact: "NONE",
      status: error.code === "ENOENT" && error.path === scriptPath ? "UNAVAILABLE" : "FAILED",
      reportDirectory: path.relative(root, reportDirectory),
      log: path.relative(root, logPath),
      reason: error.code === "ENOENT" && error.path === scriptPath
        ? "This repository does not contain the Python inventory entry point."
        : String(error.message ?? error).slice(0, 500),
    };
  }
}

export async function reportLearningOutcome(
  root,
  runDirectory,
  report,
  { durableHistory = true, env = process.env } = {},
) {
  let repositoryUnderstanding = null;
  if (report.mode === "full" || report.mode === "dev") {
    try {
      const driftCheckId = report.mode === "full" ? "full-sweep-source-drift" : "source-drift";
      const drift = report.checks?.find(check => check.id === driftCheckId);
      if (drift?.status !== "PASS") {
        repositoryUnderstanding = {
          status: "BLOCKED",
          reason: `Repository understanding requires a passing ${driftCheckId} check.`,
        };
      } else {
        const current = await buildInventory(root);
        const sourceMatches = current.sourceIdentity.inputInventorySha256 ===
            report.sourceIdentity?.inputInventorySha256 &&
          current.sourceIdentity.dirtyInputSha256 === report.sourceIdentity?.dirtyInputSha256;
        if (!sourceMatches) {
          repositoryUnderstanding = {
            status: "STALE",
            reason: "The source identity changed after verification; no current dossier was generated.",
          };
        } else {
          const { buildRepositoryUnderstanding, saveRepositoryUnderstanding } =
            await import("./completion-understanding.mjs");
          const dossier = await buildRepositoryUnderstanding({ root, report });
          const after = await buildInventory(root);
          const sourceStillMatches = after.sourceIdentity.inputInventorySha256 ===
              report.sourceIdentity?.inputInventorySha256 &&
            after.sourceIdentity.dirtyInputSha256 === report.sourceIdentity?.dirtyInputSha256;
          if (!dossier.sourceIdentity.runSourceMatch || !sourceStillMatches) {
            repositoryUnderstanding = {
              status: "STALE",
            reason: "Source identity changed during analysis or the dossier could not bind to the verification run.",
            };
          } else {
            const artifact = await saveRepositoryUnderstanding({ root, dossier });
            let atlas = { status: "NOT_CONFIGURED" };
            const atlasPolicyPath = path.join(root, "atlas", "production.atlas");
            try {
              const atlasPolicyInfo = await fs.lstat(atlasPolicyPath);
              if (atlasPolicyInfo.isSymbolicLink() || !atlasPolicyInfo.isFile() || atlasPolicyInfo.size > 64 * 1024) {
                throw new Error("Atlas production policy is not a bounded regular file");
              }
              const policyHandle = await fs.open(
                atlasPolicyPath,
                fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
              );
              let policySource;
              try {
                const openedPolicyInfo = await policyHandle.stat();
                if (!openedPolicyInfo.isFile() || openedPolicyInfo.ino !== atlasPolicyInfo.ino ||
                    openedPolicyInfo.size > 64 * 1024) {
                  throw new Error("Atlas production policy changed while it was being opened");
                }
                policySource = await policyHandle.readFile("utf8");
              } finally {
                await policyHandle.close();
              }
              const { parseAtlasPolicy, runAtlasPolicy, saveAtlasReport } =
                await import("./atlas-runtime.mjs");
              const program = parseAtlasPolicy(policySource, "atlas/production.atlas");
              const atlasReport = await runAtlasPolicy({
                root,
                program,
                policySource,
                policyPath: "atlas/production.atlas",
                report,
                initialDossier: dossier,
                inventory: after,
              });
              const afterAtlas = await buildInventory(root);
              const atlasSourceMatches = afterAtlas.sourceIdentity.inputInventorySha256 ===
                  report.sourceIdentity?.inputInventorySha256 &&
                afterAtlas.sourceIdentity.dirtyInputSha256 === report.sourceIdentity?.dirtyInputSha256;
              if (!atlasSourceMatches || !atlasReport.sourceIdentity.runSourceMatch) {
                atlas = {
                  status: "STALE",
                  reason: "Repository source identity changed during the Atlas policy scan.",
                };
              } else {
                atlas = {
                  status: "GENERATED",
                  reportStatus: atlasReport.status,
                  policyStatus: atlasReport.policy.evaluation.status,
                  artifact: await saveAtlasReport({ root, report: atlasReport }),
                };
              }
            } catch (error) {
              if (error.code !== "ENOENT") {
                atlas = { status: "BLOCKED", reason: `Atlas policy could not run: ${error.message}` };
              }
            }
            repositoryUnderstanding = {
              status: dossier.sourceIdentity.complete ? "CURRENT" :
                dossier.truncation.occurred ? "TRUNCATED" : "PARTIAL",
              dossier,
              artifact,
              atlas,
              reason: dossier.sourceIdentity.complete ? null :
                "Some source inputs were omitted by the dossier's explicit safety bounds.",
            };
          }
        }
      }
    } catch (error) {
      repositoryUnderstanding = {
        status: "BLOCKED",
        reason: `Repository understanding could not be generated: ${error.message}`,
      };
    }
  }
  if (report.mode === "dev") {
    const pythonInventory = await runPythonRepositoryInventory({ root, runDirectory, report });
    repositoryUnderstanding = {
      ...(repositoryUnderstanding ?? { status: "NOT_RUN" }),
      pythonInventory,
    };
    console.log(
      `[completion-learning] Python inventory ${pythonInventory.status}` +
      `${pythonInventory.reportPath ? `: ${pythonInventory.reportPath}` : ""}`,
    );
    if (pythonInventory.reason) {
      console.error(`[completion-learning] Python inventory note: ${pythonInventory.reason}`);
    }
  }
  try {
    const learning = await recordLearningOutcome({
      root,
      runDirectory,
      report,
      durableHistory,
      env,
      repositoryUnderstanding,
    });
    console.log(`[completion-learning] history=${learning.summary.history.status}; durable=${learning.summary.history.persistence.status}; analyzed=${learning.summary.history.analyzedRecords}; proposals=${learning.summary.currentProposals.length}; repositoryUnderstanding=${learning.summary.repositoryUnderstanding.status}; competitorBenchmark=${learning.summary.benchmark.competitorComparisons}`);
    console.log(`[completion-learning] report: ${learning.summaryPath}`);
    return learning;
  } catch (error) {
    console.error(`[completion-learning] WARNING: outcome was not recorded; verification result is unchanged: ${error.message}`);
    return null;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().then(code => { process.exitCode = code; })
    .catch(error => { console.error(`repository-verification: ${error.message}`); process.exitCode = 1; });
}

export {
  buildInventory,
  canonical,
  classifyPath,
  cleanEnvironment,
  main,
  runOwned,
  sealReport,
  verifyReport,
};
