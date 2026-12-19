/**
 * Build-only recovery journal for the destructive capsulePack API.
 * Only Node builtins are used: invoke this BEFORE npm/tsx on build reentry.
 * Publishing recovery metadata lives in build-container /tmp; completed,
 * checksum-verified capsules are the recovery source. Local simulations retain
 * their workspace-local journal. These support same-container reentry, not
 * container replacement, and never copy full runtime trees into /tmp.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

export const RECOVERY_HELPER_PATH = "script/lib/deploymentPackRecovery.mjs";
/**
 * Delete only previously admitted build-owned paths. GNU rm avoids Node's
 * per-entry JS traversal on large dependency/cache trees. Paths are argv, never
 * shell text; symlinks are unlinked rather than followed. Callers remain
 * responsible for ownership/policy validation before invoking this helper.
 */
export function removeBuildPaths(paths) {
  for (const target of paths) {
    if (typeof target !== "string" || !path.isAbsolute(target) ||
        target !== path.normalize(target) || target === path.parse(target).root ||
        target.endsWith(path.sep)) {
      throw new Error("Build cleanup requires normalized absolute non-root paths");
    }
  }
  if (paths.length) execFileSync("rm", ["-rf", "--", ...paths], { stdio: "inherit" });
}
const TRANSACTION_PATH = ".deployment-pack-state/transaction";
const DIRECTORIES = ["python_runtime", "node_modules", "external/maxcore", "external/pdim"];
const DIRECTORY_CAPSULES = {
  "python_runtime": ["python_runtime.pdim", ".pdim-restored-py"],
  "node_modules": ["node_modules.pdim", ".pdim-restored"],
  "external/maxcore": ["external_maxcore.pdim", ".pdim-restored-maxcore"],
  "external/pdim": ["external_pdim.pdim", ".pdim-restored-pdim"],
};
const MEMBER_CAPSULES = new Set(["source.pdim", "app_remainder.pdim"]);
const VALID_COMPRESSIONS = /^(gzip(-[1-9])?|xz(-[0-9]e?)?|zstd-(6|19))$/;

function safeRelative(value) {
  if (
    typeof value !== "string" || !value || value.includes("\\") ||
    value.includes("\0") || path.posix.isAbsolute(value) ||
    path.posix.normalize(value) !== value ||
    value.split("/").some((part) => part === "." || part === "..") ||
    value === ".deployment-pack-state" || value.startsWith(".deployment-pack-state/") ||
    value === ".git" || value.startsWith(".git/")
  ) {
    throw new Error(`Invalid deployment pack recovery path: ${String(value)}`);
  }
  return value;
}

function assertRealParents(root, relative) {
  let current = root;
  for (const segment of relative.split("/").slice(0, -1)) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
      throw new Error(`Unsafe recovery parent: ${current}`);
    }
  }
}

// This is an explicit destructive-build declaration, not platform attestation.
// Only the publishing entry point supplies it. Never export it in dev settings.
export function isPublishingEnvironment(env = process.env, root = process.cwd()) {
  return env.DEPLOY_PACK === "1" && env.PUBLISH_PAYLOAD_CLEANUP === "1" &&
    env.PUBLISH_BUILD_ROOT === path.resolve(root);
}

export function assertBuildContext(root, env = process.env) {
  if ((env.PUBLISH_BUILD_ROOT !== undefined || env.PUBLISH_PAYLOAD_CLEANUP === "1") &&
      !isPublishingEnvironment(env, root)) {
    throw new Error("Publishing authorization refused: requires DEPLOY_PACK=1 AND root-scoped publishing entry point; no recovery/build mutations were authorized");
  }
}

/** Only publishing children get disposable cache locations. Never remove or
 * repoint the workspace's caches, HOME, credentials, or Python environments. */
export function createPublishingCacheEnvironment(root, env) {
  assertBuildContext(root, env);
  if (!isPublishingEnvironment(env, root)) throw new Error("Publishing cache isolation requires authorized root");
  const directory = fs.mkdtempSync("/tmp/maxbooster-publish-cache-");
  const relative = path.relative(path.resolve(root), directory);
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
    fs.rmdirSync(directory);
    throw new Error("Publishing caches must be outside the payload");
  }
  const cache = (name) => path.join(directory, name);
  return {
    directory,
    env: {
      ...env,
      XDG_CACHE_HOME: cache("xdg"),
      npm_config_cache: cache("npm"),
      NPM_CONFIG_CACHE: cache("npm"),
      NODE_COMPILE_CACHE: cache("node"),
      BOOSTERSTATE_CARGO_HOME: cache("cargo"),
      PIP_CACHE_DIR: cache("pip"),
      UV_CACHE_DIR: cache("uv"),
    },
  };
}

export function deploymentPackStateDirectory(root, env = process.env) {
  root = path.resolve(root);
  assertBuildContext(root, env);
  if (!isPublishingEnvironment(env, root)) return path.join(root, TRANSACTION_PATH);
  if (fs.realpathSync(root) !== root) throw new Error("Publishing root must not be a symlink");
  const identity = createHash("sha256").update(root).digest("hex");
  const directory = path.join("/tmp", `maxbooster-build-recovery-${identity}`);
  if (directory === root || directory.startsWith(`${root}${path.sep}`)) {
    throw new Error("Publishing recovery must be outside the uploaded workspace");
  }
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink() ||
      (process.getuid && stat.uid !== process.getuid()))) {
    throw new Error("Unsafe publishing recovery directory");
  }
  return directory;
}

function transactionDirectory(root) {
  assertRealParents(root, `${TRANSACTION_PATH}/journal.json`);
  const directory = deploymentPackStateDirectory(root);
  const legacy = path.join(root, TRANSACTION_PATH);
  // A local simulation must not start a second transaction while an external
  // publishing snapshot for the same root awaits recovery.
  const publishing = path.join("/tmp", `maxbooster-build-recovery-${createHash("sha256").update(root).digest("hex")}`);
  if (directory === legacy && fs.existsSync(publishing)) {
    throw new Error("Publishing recovery exists for this root; use the publishing entry point, not a local simulation");
  }
  // A prior workspace-local journal must be recovered, never silently removed
  // by payload cleanup. Do not guess which transaction wins if both exist.
  if (directory !== legacy && fs.existsSync(legacy)) {
    if (fs.existsSync(directory)) throw new Error("Conflicting local and publishing recovery journals");
    return legacy;
  }
  return directory;
}

function writeJournal(directory, journal) {
  const temporary = path.join(directory, "journal.json.next");
  const fd = fs.openSync(temporary, "w", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(journal));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, path.join(directory, "journal.json"));
  const parent = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(parent);
  } finally {
    fs.closeSync(parent);
  }
}

function copy(root, source, destination, merge = false) {
  // GNU cp preserves modes/symlinks and uses cheap CoW clones where available.
  // On non-CoW filesystems this requires enough disk for a real backup.
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  execFileSync("cp", [
    "-a", "--reflink=auto", ...(merge ? ["--no-clobber"] : []),
    "--", source, destination,
  ], { cwd: root, stdio: "inherit" });
}

function copyFile(source, destination) {
  const stat = fs.lstatSync(source);
  if (!stat.isFile()) throw new Error(`Recovery source is not a regular file: ${source}`);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(destination, stat.mode);
  fs.utimesSync(destination, stat.atime, stat.mtime);
}

function hashFileSync(file) {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function readCommittedManifest(root, capsule, record) {
  if (!record || !/^[a-f0-9]{64}$/.test(record.sha256 || "") ||
      !VALID_COMPRESSIONS.test(record.compression || "")) {
    throw new Error(`Missing or invalid committed-capsule record: ${capsule}`);
  }
  const manifestName = capsule.replace(/\.pdim$/, ".manifest.json");
  const capsulePath = path.join(root, capsule);
  const manifestPath = path.join(root, manifestName);
  const capsuleStat = fs.lstatSync(capsulePath, { throwIfNoEntry: false });
  const manifestStat = fs.lstatSync(manifestPath, { throwIfNoEntry: false });
  if (!capsuleStat?.isFile() || capsuleStat.isSymbolicLink() ||
      !manifestStat?.isFile() || manifestStat.isSymbolicLink()) {
    throw new Error(`Verified recovery capsule is missing or unsafe: ${capsule}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`Invalid recovery manifest for ${capsule}: ${error.message}`);
  }
  if (manifest.sha256 !== record.sha256) {
    throw new Error(
      `Recovery manifest checksum mismatch for ${capsule}: journal expects ${record.sha256}, manifest reports ${manifest.sha256}`,
    );
  }
  if (manifest.compression !== record.compression) {
    throw new Error(
      `Recovery manifest codec mismatch for ${capsule}: journal expects ${record.compression}, manifest reports ${manifest.compression}`,
    );
  }
  return { capsulePath, manifestPath, manifest };
}

function verifyRecordedCapsule(root, capsule, record) {
  const committed = readCommittedManifest(root, capsule, record);
  const { capsulePath } = committed;
  const actual = hashFileSync(capsulePath);
  if (actual !== record.sha256) {
    throw new Error(
      `Recovery archive checksum mismatch for ${capsule}: expected ${record.sha256}, actual ${actual}`,
    );
  }
  return committed;
}

function restoreCapsuleFromVerifiedArtifact(root, capsule, targetDir, sentinel, record) {
  const helper = path.join(root, "dist/pdim-restore.mjs");
  if (!fs.lstatSync(helper, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Recovery helper is missing: dist/pdim-restore.mjs`);
  }
  const marker = path.join(root, targetDir, sentinel);
  fs.rmSync(marker, { force: true });
  const moduleUrl = pathToFileURL(helper).href;
  const manifest = capsule.replace(/\.pdim$/, ".manifest.json");
  const script = [
    `import { restoreCapsule } from ${JSON.stringify(moduleUrl)};`,
    `const ok = await restoreCapsule(${JSON.stringify(capsule)}, ${JSON.stringify(manifest)}, ${JSON.stringify(targetDir)}, ${JSON.stringify(sentinel)}, { preserveExisting: true, expectedSha256: ${JSON.stringify(record.sha256)}, expectedCompression: ${JSON.stringify(record.compression)} });`,
    `if (!ok) process.exitCode = 1;`,
  ].join("\n");
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: root,
    stdio: "inherit",
  });
  fs.rmSync(marker, { force: true });
}

function restoreMembersFromVerifiedArtifact(root, capsule, record) {
  const helper = path.join(root, "dist/pdim-restore.mjs");
  if (!fs.lstatSync(helper, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Recovery helper is missing: dist/pdim-restore.mjs");
  }
  const manifest = capsule.replace(/\.pdim$/, ".manifest.json");
  const script = [
    `import { restoreAppRemainderCapsule } from ${JSON.stringify(pathToFileURL(helper).href)};`,
    `const ok = await restoreAppRemainderCapsule(${JSON.stringify(capsule)}, ${JSON.stringify(manifest)}, undefined, { preserveExistingChanges: true, skipSentinel: true, expectedSha256: ${JSON.stringify(record.sha256)}, expectedCompression: ${JSON.stringify(record.compression)} });`,
    `if (!ok) process.exitCode = 1;`,
  ].join("\n");
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: root,
    stdio: "inherit",
  });
}

function processIdentity(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm is parenthesized and may contain spaces/parentheses.
    const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    return `${fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${startTicks}`;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return null;
    throw error;
  }
}

function ownerIsRunning(pid, identity) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  if (identity && processIdentity(pid) !== identity) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

export function recoverDeploymentPack(root) {
  root = path.resolve(root);
  const directory = transactionDirectory(root);
  const journalPath = path.join(directory, "journal.json");
  if (!fs.existsSync(directory)) return false;
  if (!fs.existsSync(journalPath)) {
    // Never guess which unknown backup is safe to delete.
    throw new Error(`Deployment pack recovery journal missing in ${directory}; preserve this directory and recover the source tree manually`);
  }
  const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  if (
    ![1, 2].includes(journal.schemaVersion) || journal.root !== root ||
    !["preparing", "active", "packed"].includes(journal.phase) ||
    !Array.isArray(journal.directories)
  ) {
    throw new Error("Invalid deployment pack recovery journal; refusing destructive cleanup");
  }
  if (ownerIsRunning(journal.ownerPid, journal.ownerIdentity)) {
    throw new Error(`Deployment packing owner ${journal.ownerPid} is still running; concurrent builds are not supported`);
  }
  for (const dir of journal.directories) {
    if (!DIRECTORIES.includes(dir)) throw new Error(`Invalid recovery directory: ${dir}`);
  }
  if (journal.phase === "preparing") {
    // No destructive operation begins until the active journal is committed.
    fs.rmSync(directory, { recursive: true });
    return true;
  }

  if (journal.schemaVersion === 1) {
    // Read old full-copy journals so a build already interrupted before this
    // change can still recover. New transactions never create these copies.
    if (!Array.isArray(journal.members)) {
      throw new Error("Invalid legacy deployment pack journal");
    }
    for (const member of journal.members) safeRelative(member);
    for (const relative of [...journal.directories, ...journal.members]) {
      const backup = path.join(directory, "sources", relative);
      assertRealParents(path.join(directory, "sources"), relative);
      if (!fs.lstatSync(backup, { throwIfNoEntry: false })) {
        throw new Error(`Deployment pack recovery backup missing: ${relative}`);
      }
      assertRealParents(root, relative);
      if (journal.directories.includes(relative)) {
        const destination = fs.lstatSync(path.join(root, relative), { throwIfNoEntry: false });
        if (destination && (!destination.isDirectory() || destination.isSymbolicLink())) {
          throw new Error(`Unsafe recovery directory destination: ${relative}`);
        }
      }
    }
    console.log("==> Recovering build inputs from the legacy copy journal...");
    for (const dir of journal.directories) {
      const destination = path.join(root, dir);
      const stat = fs.lstatSync(destination, { throwIfNoEntry: false });
      if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
        throw new Error(`Unsafe recovery directory destination: ${dir}`);
      }
      fs.mkdirSync(destination, { recursive: true });
      copy(root, `${path.join(directory, "sources", dir)}/.`, destination, true);
    }
    for (const member of journal.members) {
      if (!fs.lstatSync(path.join(root, member), { throwIfNoEntry: false })) {
        copyFile(path.join(directory, "sources", member), path.join(root, member));
      }
    }
    fs.rmSync(directory, { recursive: true });
    return true;
  }

  if (!Array.isArray(journal.memberSets) ||
      !journal.capsules || typeof journal.capsules !== "object" ||
      Array.isArray(journal.capsules)) {
    throw new Error("Invalid capsule-backed deployment recovery journal");
  }
  const memberSets = journal.memberSets.map((set) => {
    if (!set || !MEMBER_CAPSULES.has(set.capsule) || !Array.isArray(set.members)) {
      throw new Error("Invalid capsule-backed recovery member set");
    }
    const members = [...new Set(set.members.map(safeRelative))];
    for (const member of members) assertRealParents(root, member);
    return { capsule: set.capsule, members };
  });
  for (const capsule of Object.keys(journal.capsules)) {
    if (!MEMBER_CAPSULES.has(capsule) &&
        !Object.values(DIRECTORY_CAPSULES).some(([name]) => name === capsule)) {
      throw new Error(`Unexpected recovery capsule record: ${capsule}`);
    }
  }

  const missingMembers = (set) => set.members.filter((member) =>
    !fs.lstatSync(path.join(root, member), { throwIfNoEntry: false }),
  );
  const remainderSet = memberSets.find((set) => set.capsule === "app_remainder.pdim");
  const sourceSet = memberSets.find((set) => set.capsule === "source.pdim");
  const needsRemainder = remainderSet && missingMembers(remainderSet).length > 0;
  const needsSource = sourceSet && missingMembers(sourceSet).length > 0;
  const sourceCapsulePath = path.join(root, "source.pdim");
  const sourceCapsuleMissing = !fs.lstatSync(sourceCapsulePath, { throwIfNoEntry: false });

  // Validate all recovery inputs before touching any destination. The source
  // archive may itself be packed inside app_remainder, so it is checked after
  // that verified archive restores it.
  const verifiedDirectories = [];
  for (const dir of journal.directories) {
    const [capsule] = DIRECTORY_CAPSULES[dir];
    const record = journal.capsules[capsule];
    const present = fs.lstatSync(path.join(root, dir), { throwIfNoEntry: false });
    if (!record) {
      if (!present) throw new Error(`Recovery source missing for ${dir}: no completed capsule was recorded`);
      continue;
    }
    assertRealParents(root, dir);
    if (present && (!present.isDirectory() || present.isSymbolicLink())) {
      throw new Error(`Unsafe recovery directory destination: ${dir}`);
    }
    verifyRecordedCapsule(root, capsule, record);
    verifiedDirectories.push({ dir, capsule, record });
  }

  if (needsRemainder) {
    const record = journal.capsules["app_remainder.pdim"];
    if (!record) throw new Error("App-remainder recovery was requested but no completed capsule was recorded");
    verifyRecordedCapsule(root, "app_remainder.pdim", record);
  }
  if (needsSource) {
    const record = journal.capsules["source.pdim"];
    if (!record) throw new Error("Source recovery was requested but no completed capsule was recorded");
    if (sourceCapsuleMissing) {
      if (!needsRemainder ||
          !remainderSet?.members.includes("source.pdim") ||
          !remainderSet.members.includes("source.manifest.json") ||
          !journal.capsules["app_remainder.pdim"]) {
        throw new Error("Source capsule is absent and no verified app-remainder recovery path is available");
      }
    } else {
      verifyRecordedCapsule(root, "source.pdim", record);
    }
  }

  console.log("==> Recovering build inputs from checksum-verified capsules...");
  if (needsRemainder) {
    restoreMembersFromVerifiedArtifact(
      root, "app_remainder.pdim", journal.capsules["app_remainder.pdim"],
    );
  }
  if (needsSource) {
    verifyRecordedCapsule(root, "source.pdim", journal.capsules["source.pdim"]);
    restoreMembersFromVerifiedArtifact(root, "source.pdim", journal.capsules["source.pdim"]);
  }
  for (const { dir, capsule, record } of verifiedDirectories) {
    // Restore even when the path exists: packing may have been interrupted
    // midway through recursive deletion. The helper merges only missing
    // entries, preserving later edits.
    const [, sentinel] = DIRECTORY_CAPSULES[dir];
    restoreCapsuleFromVerifiedArtifact(root, capsule, dir, sentinel, record);
  }

  // The capsule-backed journal is tiny; remove it only after all restores pass.
  fs.rmSync(directory, { recursive: true });
  return true;
}

export function beginDeploymentPack(root) {
  root = path.resolve(root);
  const directory = transactionDirectory(root);
  if (fs.existsSync(directory)) {
    throw new Error("Previous deployment pack transaction must be recovered before a new pack");
  }
  fs.mkdirSync(path.dirname(directory), { recursive: true });
  // Atomic claim: two build processes must not share/overwrite an undo log.
  fs.mkdirSync(directory, { mode: 0o700 });
  const journal = {
    schemaVersion: 2, root, ownerPid: process.pid,
    ownerIdentity: processIdentity(process.pid), phase: "preparing",
    directories: DIRECTORIES.filter((dir) => fs.existsSync(path.join(root, dir))),
    memberSets: [],
    capsules: {},
  };
  writeJournal(directory, journal);
  journal.phase = "active";
  writeJournal(directory, journal);
  return {
    preserveMembers(members, capsule) {
      if (!MEMBER_CAPSULES.has(capsule)) {
        throw new Error(`Invalid recovery capsule for selected members: ${capsule}`);
      }
      if (journal.memberSets.some((set) => set.capsule === capsule)) {
        throw new Error(`Recovery member set already recorded: ${capsule}`);
      }
      const selected = [...new Set(members.map(safeRelative))];
      for (const member of selected) {
        assertRealParents(root, member);
        const stat = fs.lstatSync(path.join(root, member), { throwIfNoEntry: false });
        if (!stat?.isFile() || stat.isSymbolicLink()) {
          throw new Error(`App recovery member is not a regular file: ${member}`);
        }
      }
      journal.memberSets.push({ capsule, members: selected });
      writeJournal(directory, journal);
    },
    recordCapsule(record) {
      if (!record || typeof record.capsule !== "string" ||
          (!MEMBER_CAPSULES.has(record.capsule) &&
           !Object.values(DIRECTORY_CAPSULES).some(([name]) => name === record.capsule))) {
        throw new Error("Unexpected completed recovery capsule");
      }
      const committed = readCommittedManifest(root, record.capsule, record);
      journal.capsules[record.capsule] = {
        sha256: committed.manifest.sha256,
        compression: committed.manifest.compression,
      };
      writeJournal(directory, journal);
    },
    complete() {
      journal.phase = "packed";
      // Keep undo data for the NEXT build, even after a successful size gate.
      writeJournal(directory, journal);
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Observe the OUTER command, not just build.ts's last message. In particular,
  // npm exit and private-cache removal occur after "build complete".
  const started = process.hrtime.bigint();
  let phase = "authorization";
  const publishing = process.argv[2] === "--publish-disposable-copy";
  const report = (event, extra = {}) => {
    if (!publishing) return;
    fs.writeSync(2, `[publishing-entry] ${JSON.stringify({
      event, phase, timestamp: new Date().toISOString(),
      elapsedSeconds: Number(process.hrtime.bigint() - started) / 1e9,
      ...extra,
    })}\n`);
  };
  if (publishing) {
    report("started");
    // Observes natural exit; never force success or bypass outstanding work.
    process.once("exit", code => report("process-exit", { code }));
  }
  if (!["--recover", "--publish-disposable-copy"].includes(process.argv[2]) || process.argv.length > 4) {
    console.error("Usage: node script/lib/deploymentPackRecovery.mjs --recover [root] | --publish-disposable-copy <root>");
    process.exitCode = 1;
  } else {
    try {
      const root = path.resolve(process.argv[3] || process.cwd());
      if (process.argv[2] === "--publish-disposable-copy") {
        // Explicit CLI consent applies only to the copy containing this helper,
        // from that copy's cwd. Reject inherited/mismatched declarations first.
        const helperRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
        if (!process.argv[3] || root !== helperRoot || root !== process.cwd() ||
            fs.realpathSync(root) !== root) {
          throw new Error("Publishing entry point requires its own real root and matching cwd");
        }
        if (process.env.PUBLISH_BUILD_ROOT !== undefined ||
            process.env.PUBLISH_PAYLOAD_CLEANUP !== undefined ||
            process.env.DEPLOY_PACK !== undefined) {
          throw new Error("Ambiguous inherited build authorization; workspace left unchanged");
        }
        Object.assign(process.env, {
          DEPLOY_PACK: "1", PUBLISH_PAYLOAD_CLEANUP: "1", PUBLISH_BUILD_ROOT: root,
        });
      }
      assertBuildContext(root);
      phase = "recovery";
      report("recovery-started");
      recoverDeploymentPack(root);
      report("recovery-completed");
      if (process.argv[2] === "--publish-disposable-copy") {
        phase = "cache-setup";
        const caches = createPublishingCacheEnvironment(root, process.env);
        try {
          phase = "npm-build";
          report("npm-started");
          execFileSync("npm", ["run", "build"], { cwd: root, env: caches.env, stdio: "inherit" });
          report("npm-exited", { code: 0 });
        } catch (error) {
          report("npm-failed", { code: error.status ?? null, signal: error.signal ?? null });
          throw error;
        } finally {
          phase = "cache-cleanup";
          report("cache-cleanup-started");
          // Own mkdtemp only; never delete inherited cache locations.
          removeBuildPaths([caches.directory]);
          report("cache-cleanup-completed");
        }
        phase = "complete";
        report("command-completed");
      }
    } catch (error) {
      console.error("Deployment build recovery failed:", error.message);
      process.exitCode = 1;
    }
  }
}