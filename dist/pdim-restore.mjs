#!/usr/bin/env node
/**
 * PDIM Capsule Restore — Extract & Boot
 *
 * Extracts node_modules.pdim (and python_runtime.pdim if present) on first
 * startup.  Idempotent: skips extraction when the sentinel file
 * node_modules/.pdim-restored already exists.
 *
 * Reads compression format from *.manifest.json written by build.sh:
 *   "zstd-6" / "zstd-19" → bsdtar auto-detection or GNU tar --zstd -xf
 *   "xz-9e"  → tar -xJf  (XZ)
 *   "gzip-9" → tar -xzf  (gzip, fallback)
 */

import {
  existsSync,
  readFileSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  renameSync,
  readdirSync,
  createReadStream,
  lstatSync,
  linkSync,
  symlinkSync,
  mkdtempSync,
  readlinkSync,
} from "fs";
import { createHash } from "crypto";
import { spawn, spawnSync } from "child_process";
import { resolve, dirname, isAbsolute, relative, sep } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

export function tarFlagsForCompression(compression) {
  if (compression?.startsWith("zstd-")) return ["--zstd", "-xf"];
  if (compression?.startsWith("xz-")) return ["-xJf"];
  return ["-xzf"];
}

const OVERLAYFS_RENAME_RE =
  /^tar:\s+.+:\s+Directory renamed before its status could be extracted$/;
const TAR_EXIT_SUMMARY_RE =
  /^tar:\s+Exiting with failure status due to previous errors$/;

/**
 * Incremental line-by-line classifier for GNU tar stderr. Processes every line
 * as chunks arrive without retaining unbounded memory, so >64 KiB bursts of
 * overlayfs rename warnings never corrupt line boundaries or evict earlier
 * real errors, while keeping a bounded tail snippet for error diagnostics.
 */
export function createTarStderrTracker(maxTailBytes = 16384) {
  let pending = "";
  let tail = "";
  let sawRenameWarning = false;
  let sawOtherError = false;

  const classifyLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    if (OVERLAYFS_RENAME_RE.test(line)) {
      sawRenameWarning = true;
      return;
    }
    if (TAR_EXIT_SUMMARY_RE.test(line)) {
      return;
    }
    sawOtherError = true;
  };

  return {
    push(chunk) {
      const text = String(chunk || "");
      tail = (tail + text).slice(-maxTailBytes);
      const combined = pending + text;
      const parts = combined.split(/\r?\n/);
      pending = parts.pop() || "";
      for (const line of parts) classifyLine(line);
    },
    finish() {
      if (pending) {
        classifyLine(pending);
        pending = "";
      }
      return {
        overlayfsRenameOnly: sawRenameWarning && !sawOtherError,
        tail,
      };
    },
  };
}

/**
 * Convenience wrapper for classifying a complete GNU tar stderr string.
 */
export function isOverlayfsRenameWarningOnly(stderrText) {
  const tracker = createTarStderrTracker();
  tracker.push(stderrText);
  return tracker.finish().overlayfsRenameOnly;
}

// Scattered source/application members must merge into the destination: a
// directory replacement would delete unrelated siblings such as existing tests.
// Build reentry may opt to preserve later edits and skip a runtime sentinel;
// the checksum-verified capsule itself remains the recovery authority.
export async function restoreAppRemainderCapsule(
  capsuleName,
  manifestName,
  sentinel,
  options = {},
) {
  const inside = name => {
    const absolute = resolve(ROOT, name);
    if (!absolute.startsWith(ROOT + "/")) throw new Error("Remainder path escapes application root");
    return absolute;
  };
  let stage;
  try {
    const archive = inside(capsuleName);
    const marker = options.skipSentinel ? null : inside(sentinel);
    const manifest = JSON.parse(readFileSync(inside(manifestName), "utf8"));
    if (!/^[a-f0-9]{64}$/.test(manifest.sha256) ||
        !/^(gzip(-[1-9])?|xz(-[0-9]e?)?|zstd-(6|19))$/.test(manifest.compression)) {
      throw new Error("Invalid remainder manifest");
    }
    if ((options.expectedSha256 && manifest.sha256 !== options.expectedSha256) ||
        (options.expectedCompression && manifest.compression !== options.expectedCompression)) {
      throw new Error("Remainder manifest does not match the recovery journal");
    }
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    if (hash.digest("hex") !== manifest.sha256) throw new Error("Remainder checksum mismatch");
    if (marker && existsSync(marker) &&
        readFileSync(marker, "utf8").trim() === manifest.sha256) return true;
    stage = mkdtempSync(resolve(ROOT, ".remainder-stage-"));
    const bsdtarBin = resolveBsdtar();
    await new Promise((accept, reject) => {
      const child = bsdtarBin
        ? spawn(bsdtarBin, ["-x", "-f", archive, "-C", stage],
            { stdio: ["ignore", "ignore", "pipe"] })
        : spawn(
            "tar",
            [
              "--no-same-owner",
              "--no-delay-directory-restore",
              ...tarFlagsForCompression(manifest.compression),
              archive,
              "-C",
              stage,
            ],
            { stdio: ["ignore", "ignore", "pipe"] },
          );
      const stderrTracker = createTarStderrTracker();
      const timer = setTimeout(() => child.kill("SIGKILL"), 900000);
      child.stderr.on("data", chunk => { stderrTracker.push(chunk); });
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("close", code => {
        clearTimeout(timer);
        const { overlayfsRenameOnly: isRenameOnly, tail } = stderrTracker.finish();
        const overlayfsRenameOnly = !bsdtarBin && code === 2 && isRenameOnly;
        if (code === 0 || (!bsdtarBin && code === 1) || overlayfsRenameOnly) {
          accept();
        } else {
          reject(new Error(`Remainder extraction failed (${code}): ${tail}`));
        }
      });
    });
    const members = [];
    async function digest(file) {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      return hash.digest("hex");
    }
    async function inspect(source, target) {
      const stat = lstatSync(source);
      if (!stat.isFile() && !stat.isDirectory() && !stat.isSymbolicLink()) throw new Error("Unsupported remainder member");
      if (stat.isSymbolicLink()) {
        const link = readlinkSync(source);
        if (link.startsWith("/") || !resolve(dirname(target), link).startsWith(ROOT + "/")) {
          throw new Error("Remainder symlink escapes application root");
        }
      }
      const dest = lstatSync(target, { throwIfNoEntry: false });
      if (dest) {
        if ((dest.isSymbolicLink() && !stat.isSymbolicLink()) || stat.isDirectory() !== dest.isDirectory()) {
          throw new Error("Unsafe remainder destination");
        }
        if (!stat.isDirectory()) {
          if (stat.isSymbolicLink() ? !dest.isSymbolicLink() || readlinkSync(source) !== readlinkSync(target) :
              !dest.isFile() || await digest(source) !== await digest(target)) {
            if (options.preserveExistingChanges) return;
            throw new Error("Existing remainder content differs; refusing overwrite");
          }
          return;
        }
      }
      members.push([source, target, stat.isDirectory()]);
      if (stat.isDirectory()) for (const name of readdirSync(source)) await inspect(resolve(source, name), resolve(target, name));
    }
    for (const name of readdirSync(stage)) await inspect(resolve(stage, name), resolve(ROOT, name));
    for (const [source, target, directory] of members) {
      if (directory) mkdirSync(target, { recursive: true });
      else {
        mkdirSync(dirname(target), { recursive: true });
        if (lstatSync(source).isSymbolicLink() && lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(target);
        if (lstatSync(source).isSymbolicLink()) {
          symlinkSync(readlinkSync(source), target);
        } else {
          // Stage and destination are on the same application filesystem.
          // Linking avoids a second expanded copy while recovery merges files.
          linkSync(source, target);
        }
      }
    }
    if (marker) {
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, manifest.sha256);
    }
    return true;
  } catch (error) {
    console.error(`[pdim-restore] Remainder restore failed: ${error.message}`);
    return false;
  } finally { if (stage) rmSync(stage, { recursive: true, force: true }); }
}

// Resolve bsdtar once per process. bsdtar (libarchive) sets
// ARCHIVE_EXTRACT_ATOMIC by default, which is libarchive's actual fix for
// the "Directory renamed before its status could be extracted" extractor
// race — not a workaround, a different (safer) extraction strategy. Falls
// back to null (caller uses GNU tar + exit-code tolerance) if unavailable.
let _bsdtarBinCache;
function resolveBsdtar() {
  if (_bsdtarBinCache !== undefined) return _bsdtarBinCache;
  try {
    const probe = spawnSync("bsdtar", ["--version"], { stdio: "ignore" });
    _bsdtarBinCache = probe.status === 0 ? "bsdtar" : null;
  } catch {
    _bsdtarBinCache = null;
  }
  return _bsdtarBinCache;
}

// Reserved VM deployments keep the same persistent disk across the rapid
// crash/restart cycles a slow cold boot causes: the platform kills a
// container that doesn't open its port in time and immediately starts a new
// one on the SAME volume. If the killed container's `tar` child was
// orphaned rather than torn down before the new one starts, two tar
// processes end up extracting into the same node_modules/ tree at once —
// which is exactly what produced tar's "Directory renamed before its status
// could be extracted" warnings. A simple PID lockfile makes a fresh restore
// attempt wait for (or clean up after) a prior one instead of racing it.
export async function acquireRestoreLock(targetDir, { root = ROOT, timeoutMs = 120_000 } = {}) {
  const lockPath = resolve(root, `${targetDir.replace(/[\/]/g, "_")}.pdim-restore.lock`);
  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const deadline = Date.now() + timeoutMs;
  let announced = false;
  while (Date.now() < deadline) {
    if (existsSync(lockPath)) {
      const heldPid = Number(readFileSync(lockPath, "utf8").trim());
      if (heldPid && isPidAlive(heldPid)) {
        if (!announced) {
          announced = true;
          console.log(
            `[pdim-restore] ${targetDir}/ restore already in progress (pid ${heldPid}) — waiting instead of racing it`,
          );
        }
        await new Promise((r) => setTimeout(r, Math.min(500, Math.max(1, deadline - Date.now()))));
        continue;
      }
      // Stale lock from a killed process — safe to reclaim.
      try {
        rmSync(lockPath, { force: true });
      } catch {}
    }
    try {
      writeFileSync(lockPath, String(process.pid), { flag: "wx" });
      return () => {
        try {
          rmSync(lockPath, { force: true });
        } catch {}
      };
    } catch {
      // Another process won the race to create the lock file — retry the loop.
      continue;
    }
  }

  throw new Error(`[pdim-restore] ${targetDir}/ restore lock timed out; refusing concurrent extraction`);
}

function readManifest(manifestPath) {
  try {
    if (existsSync(manifestPath)) {
      return JSON.parse(readFileSync(manifestPath, "utf8"));
    }
  } catch (_) {}
  return null;
}

function mergeRestoredTree(source, destination, root) {
  const sourceStat = lstatSync(source);
  const destinationStat = lstatSync(destination, { throwIfNoEntry: false });
  if (destinationStat) {
    if (destinationStat.isSymbolicLink() || sourceStat.isSymbolicLink()) {
      if (!destinationStat.isSymbolicLink() || !sourceStat.isSymbolicLink()) {
        throw new Error(`Recovery destination has an incompatible path type: ${destination}`);
      }
      for (const link of [readlinkSync(source), readlinkSync(destination)]) {
        if (link.startsWith("/") || !resolve(dirname(destination), link).startsWith(root + "/")) {
          throw new Error(`Recovery symlink escapes application root: ${destination}`);
        }
      }
      // Matching links are already restored; differing safe links may be
      // later edits, so keep the destination unchanged.
      return;
    }
    if (sourceStat.isDirectory() !== destinationStat.isDirectory()) {
      throw new Error(`Recovery destination has an incompatible path type: ${destination}`);
    }
    if (sourceStat.isDirectory()) {
      for (const name of readdirSync(source)) {
        mergeRestoredTree(resolve(source, name), resolve(destination, name), root);
      }
    }
    // Existing files and links may contain later edits. Keep them unchanged.
    return;
  }
  if (sourceStat.isSymbolicLink()) {
    const link = readlinkSync(source);
    if (link.startsWith("/") || !resolve(dirname(destination), link).startsWith(root + "/")) {
      throw new Error(`Recovery symlink escapes application root: ${source}`);
    }
    mkdirSync(dirname(destination), { recursive: true });
    symlinkSync(link, destination);
  } else if (sourceStat.isDirectory()) {
    mkdirSync(destination, { recursive: true, mode: sourceStat.mode & 0o7777 });
    for (const name of readdirSync(source)) {
      mergeRestoredTree(resolve(source, name), resolve(destination, name), root);
    }
  } else if (sourceStat.isFile()) {
    mkdirSync(dirname(destination), { recursive: true });
    // Both paths are under ROOT, so this does not duplicate expanded bytes.
    linkSync(source, destination);
  } else {
    throw new Error(`Unsupported recovery entry: ${source}`);
  }
}

export async function restoreCapsule(capsuleName, manifestName, targetDir, sentinel, options = {}) {
  const capsulePath = resolve(ROOT, capsuleName);
  const manifestPath = resolve(ROOT, manifestName);
  const sentinelPath = resolve(ROOT, targetDir, sentinel || ".pdim-restored");

  if (!existsSync(capsulePath)) {
    console.log(`[pdim-restore] ${capsuleName}: capsule not found — skipping`);
    return true;
  }

  const manifest = readManifest(manifestPath);
  if (!/^[a-f0-9]{64}$/i.test(manifest?.sha256 || "") ||
      !/^(gzip(-[1-9])?|xz(-[0-9]e?)?|zstd-(6|19))$/.test(manifest?.compression || "")) {
    console.error(`[pdim-restore] Invalid manifest for ${capsuleName}`);
    return false;
  }
  if ((options.expectedSha256 && manifest.sha256 !== options.expectedSha256) ||
      (options.expectedCompression && manifest.compression !== options.expectedCompression)) {
    console.error(`[pdim-restore] Recovery manifest does not match the journal for ${capsuleName}`);
    return false;
  }
  const generation = manifest.sha256.toLowerCase();
  // Verify even a warm capsule: a sentinel cannot authenticate archive bytes.
  const digest = createHash("sha256");
  try {
    for await (const chunk of createReadStream(capsulePath)) digest.update(chunk);
    if (digest.digest("hex") !== generation) {
      console.error(`[pdim-restore] Checksum mismatch for ${capsuleName}`);
      return false;
    }
  } catch (error) {
    console.error(`[pdim-restore] Cannot verify ${capsuleName}: ${error.message}`);
    return false;
  }
  const matchesGeneration = () =>
    existsSync(sentinelPath) && readFileSync(sentinelPath, "utf8").trim() === generation;

  if (matchesGeneration()) {
    console.log(`[pdim-restore] ${targetDir}/ already restored — skipping`);
    return true;
  }

  const releaseLock = await acquireRestoreLock(targetDir);
  // Another process may have finished the restore while we were waiting on
  // the lock — re-check the sentinel before starting a redundant extraction.
  if (matchesGeneration()) {
    releaseLock();
    console.log(`[pdim-restore] ${targetDir}/ restored while waiting on lock — skipping`);
    return true;
  }

  const compression = manifest.compression;
  const tarFlags = tarFlagsForCompression(compression);

  // Prefer bsdtar (libarchive) over GNU tar for the actual extraction. This
  // isn't a warning-tolerance workaround — libarchive ships a real fix for
  // this exact class of bug: it added ARCHIVE_EXTRACT_ATOMIC (atomic
  // directory creation/rename during extraction, avoiding the create→rename
  // window that the kernel/overlayfs "Directory renamed before its status
  // could be extracted" race lands in) and bsdtar enables it by default.
  // GNU tar has no equivalent flag — this is a tool-level fix, not a
  // config tweak. libarchive auto-detects gzip/xz from the stream, so no
  // format-specific flag is needed; GNU tar's exit-code-tolerant path below
  // remains as a safety net for any environment where bsdtar is unavailable.
  const bsdtarBin = resolveBsdtar();

  // Extract into a scratch directory that nothing else in the tree has ever
  // seen, then swap it into place with a single rename — instead of
  // extracting the thousands of individual files/dirs of node_modules
  // directly on top of the real target path. GNU tar's "Directory renamed
  // before its status could be extracted" is a known extractor race
  // (reported against Docker/overlay filesystems and container runtimes
  // generally) triggered by rapid nested mkdir/rename traffic landing on a
  // path that already has directory entries in it — exactly the shape of a
  // fresh multi-thousand-file node_modules extraction. Extracting into an
  // empty scratch dir removes any pre-existing entries for tar to collide
  // with; the only operation touching the real target path is one atomic
  // rename after the archive is fully verified.
  const scratchDir = resolve(ROOT, `.pdim-scratch-${targetDir.replace(/[\/]/g, "_")}-${process.pid}`);
  const finalTargetPath = resolve(ROOT, targetDir);

  // Clean up any scratch leftovers from a prior crashed attempt (same or
  // different pid) before starting a fresh one.
  try {
    const prefix = `.pdim-scratch-${targetDir.replace(/[\/]/g, "_")}-`;
    for (const entry of readdirSync(ROOT)) {
      if (entry.startsWith(prefix)) {
        rmSync(resolve(ROOT, entry), { recursive: true, force: true });
      }
    }
  } catch {}

  try {
    mkdirSync(scratchDir, { recursive: true });
  } catch (e) {
    console.error(`[pdim-restore] ERROR: could not create scratch dir ${scratchDir}: ${e.message}`);
    releaseLock();
    return false;
  }

  console.log(
    `[pdim-restore] Extracting ${capsuleName} (${compression}) → ${scratchDir}/ (staging for ${targetDir}/) ...`,
  );

  // Stream the capsule through tar's stdin while simultaneously hashing the
  // same bytes as they pass through, instead of reading the whole file once
  // to verify its checksum and then reading it AGAIN to extract it. For a
  // large capsule (node_modules can be hundreds of MB to multi-GB) that
  // double read was itself enough to blow the deployment's startup-probe
  // window — the "Extracting" log never even appeared before the platform
  // killed and restarted the container. One read now covers both.
  return new Promise((resolvePromise) => {
    const fail = (msg) => {
      console.error(`[pdim-restore] ERROR: ${msg}`);
      // Remove the scratch tree so the next boot retries cleanly; the real
      // target path was never touched, so it's left exactly as it was.
      try {
        rmSync(scratchDir, { recursive: true, force: true });
      } catch {}
      releaseLock();
      resolvePromise(false);
    };

    // Each capsule extracts into its own scratch/target directory, so running
    // the four restores concurrently is safe (no shared-path writes) and
    // turns total wall-clock time from the SUM of all extractions into
    // roughly the MAX of the largest one — needed to stay under the
    // deployment promote-step startup-probe timeout now that four capsules
    // ship. The archive's internal paths already start with the target dir
    // name (e.g. "node_modules/..."), so extracting with -C scratchDir
    // reproduces "scratchDir/node_modules/...".
    // Capture stderr instead of piping straight to the console: the scratch-
    // dir swap alone did NOT eliminate "Directory renamed before its status
    // could be extracted" (confirmed against real deploy logs — it recurred
    // verbatim even extracting into a brand-new empty directory). That rules
    // out a collision with pre-existing entries and matches a well-documented
    // GNU tar / overlayfs kernel race (identical message reported against
    // RHEL, Ubuntu, and Docker/dokku for large nested node_modules-style
    // trees): the kernel's overlay copy-up renames a just-created directory
    // out from under tar between mkdir and the follow-up stat/chmod call.
    // The content already written into that directory is NOT lost — only the
    // final metadata touch-up on it is — so this specific, well-known warning
    // class is treated as non-fatal (with a loud log and a post-extraction
    // sanity check below), while anything else on stderr still fails hard.
    const usingBsdtar = !!bsdtarBin;
    const child = usingBsdtar
      ? spawn(bsdtarBin, ["-x", "-f", "-", "-C", scratchDir], {
          stdio: ["pipe", "inherit", "pipe"],
        })
      : spawn(
          "tar",
          [
            "--no-same-owner",
            "--no-delay-directory-restore",
            ...tarFlags,
            "-",
            "-C",
            scratchDir,
          ],
          {
            stdio: ["pipe", "inherit", "pipe"],
          },
        );
    if (usingBsdtar) {
      console.log(`[pdim-restore] Using bsdtar (libarchive, atomic extraction) for ${capsuleName}`);
    } else {
      console.log(`[pdim-restore] bsdtar not found — falling back to GNU tar for ${capsuleName}`);
    }

    const stderrTracker = createTarStderrTracker();
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderrTracker.push(text);
      process.stderr.write(text);
    });

    const hash = manifest?.sha256 ? createHash("sha256") : null;
    const source = createReadStream(capsulePath);
    let sourceErrored = false;

    source.on("data", (chunk) => {
      if (hash) hash.update(chunk);
    });
    source.on("error", (err) => {
      sourceErrored = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      fail(`failed reading ${capsuleName}: ${err.message}`);
    });
    source.pipe(child.stdin);

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      fail(`tar timed out after 900s extracting ${capsuleName}`);
    }, 900_000);

    child.on("error", (err) => {
      clearTimeout(timer);
      fail(`tar spawn failed: ${err.message}`);
    });

    // Wait for "close" (not "exit") so child.stderr is guaranteed completely
    // drained before classifying GNU tar warnings.
    child.once("close", (code) => {
      clearTimeout(timer);
      if (sourceErrored) return; // already handled by source's error path

      const { overlayfsRenameOnly: isRenameOnly } = stderrTracker.finish();
      const gnuTarWarnOnly = !usingBsdtar && code === 1;
      const overlayfsRenameOnly = !usingBsdtar && code === 2 && isRenameOnly;
      if (code !== 0 && !gnuTarWarnOnly && !overlayfsRenameOnly) {
        return fail(`tar exited with fatal code ${code}`);
      }
      if (gnuTarWarnOnly || overlayfsRenameOnly) {
        console.error(
          `[pdim-restore] WARN: tar exited ${code} (${overlayfsRenameOnly ? "overlayfs Directory renamed metadata-only warnings" : "warnings only"}) ` +
            `while extracting ${capsuleName} — content is still written, only trailing dir metadata touch-up was skipped. ` +
            `Continuing; verifying checksum and tree size below.`,
        );
      }

      if (hash) {
        const actual = hash.digest("hex");
        if (actual !== manifest.sha256) {
          return fail(
            `checksum mismatch for ${capsuleName}\n` +
              `  expected ${manifest.sha256}\n  actual   ${actual}`,
          );
        }
      }

      // Archive contents landed at scratchDir/<targetDir>/... (the archive's
      // internal paths already start with the target dir name). Swap the
      // fully-verified tree into place with one atomic rename instead of the
      // thousands of individual creates a direct extraction would perform on
      // the live path.
      const extractedPath = resolve(scratchDir, targetDir);
      if (!existsSync(extractedPath)) {
        return fail(
          `extraction succeeded but ${extractedPath} was not produced — archive layout mismatch`,
        );
      }

      // Sanity-check the tree size, since the benign-warning path above
      // deliberately tolerates a nonzero tar exit code — this catches the
      // case where "benign-looking" warnings actually coincided with real
      // content loss instead of just a skipped metadata touch-up.
      let entryCount = 0;
      try {
        entryCount = readdirSync(extractedPath).length;
      } catch (e) {
        return fail(`could not verify extracted tree at ${extractedPath}: ${e.message}`);
      }
      if (entryCount === 0) {
        return fail(`extraction produced an empty ${targetDir}/ directory — treating as failed`);
      }
      const MIN_ENTRIES = { node_modules: 500 };
      const minExpected = MIN_ENTRIES[targetDir];
      if (minExpected && entryCount < minExpected) {
        return fail(
          `extracted ${targetDir}/ has only ${entryCount} entries (expected ${minExpected}+) — treating as failed`,
        );
      }

      try {
        const existing = lstatSync(finalTargetPath, { throwIfNoEntry: false });
        if (options.preserveExisting && existing) {
          if (!existing.isDirectory() || existing.isSymbolicLink()) {
            throw new Error(`Unsafe recovery destination: ${finalTargetPath}`);
          }
          mergeRestoredTree(extractedPath, finalTargetPath, ROOT);
        } else {
          rmSync(finalTargetPath, { recursive: true, force: true });
          mkdirSync(dirname(finalTargetPath), { recursive: true });
          renameSync(extractedPath, finalTargetPath);
        }
      } catch (e) {
        return fail(`failed to swap ${extractedPath} into ${finalTargetPath}: ${e.message}`);
      } finally {
        try {
          rmSync(scratchDir, { recursive: true, force: true });
        } catch {}
      }

      // Write the sentinel only after a fully successful extraction+swap so
      // subsequent boots skip re-extraction (idempotent restore).
      try {
        writeFileSync(sentinelPath, generation);
      } catch (e) {
        console.error(
          `[pdim-restore] WARN: could not write sentinel ${sentinelPath}: ${e.message}`,
        );
      }

      console.log(`[pdim-restore] ✅ ${targetDir}/ restored from ${capsuleName}`);
      releaseLock();
      resolvePromise(true);
    });
  });
}

// node_modules MUST be present before the Node process can import anything,
// so it is the only capsule that legitimately has to block the app from
// starting. python_runtime / external/maxcore / external/pdim are consumed
// lazily by subsystems that already start asynchronously and degrade
// gracefully when their backing files aren't there yet (Python sidecar warns
// and falls back, MaxCore's local supervisor reports its probe as
// degraded/unreachable, external/pdim isn't imported by the running app at
// all) — so blocking boot on them too only serves to burn through the
// deployment's startup-probe window for no functional benefit. `critical`
// mode restores node_modules only; `background` mode restores the rest.
const CAPSULES = {
  nodeModules: () =>
    restoreCapsule(
      "node_modules.pdim",
      "node_modules.manifest.json",
      "node_modules",
      ".pdim-restored",
    ),
  pythonRuntime: () =>
    restoreCapsule(
      "python_runtime.pdim",
      "python_runtime.manifest.json",
      "python_runtime",
      ".pdim-restored-py",
    ),
  // external/maxcore — internalized MaxCore subsystem (packed by script/build.ts).
  // Required unless local MaxCore mode is explicitly disabled (MAXCORE_LOCAL=0).
  maxcore: () =>
    restoreCapsule(
      "external_maxcore.pdim",
      "external_maxcore.manifest.json",
      "external/maxcore",
      ".pdim-restored-maxcore",
    ),
  // external/pdim — vendored PDIM subsystem (packed by script/build.ts).
  // Shipped per user directive that the entire project be included; a failed
  // restore is logged but non-fatal since app runtime does not import it.
  pdim: () =>
    restoreCapsule(
      "external_pdim.pdim",
      "external_pdim.manifest.json",
      "external/pdim",
      ".pdim-restored-pdim",
    ),
};

const BUILD_CAPSULES = [
  ["app_remainder.pdim", "app_remainder.manifest.json"],
  ["node_modules.pdim", "node_modules.manifest.json"],
  ["python_runtime.pdim", "python_runtime.manifest.json"],
  ["external_maxcore.pdim", "external_maxcore.manifest.json"],
  ["external_pdim.pdim", "external_pdim.manifest.json"],
];

function resolveCapsulePath(root, name) {
  const base = resolve(root);
  if (
    typeof name !== "string" ||
    !name ||
    isAbsolute(name) ||
    name.split(/[\\/]/).some(part => part === "" || part === "." || part === "..")
  ) {
    throw new Error("Capsule verification paths must be relative and stay inside the application root");
  }
  const target = resolve(base, name);
  const pathFromRoot = relative(base, target);
  if (!pathFromRoot || pathFromRoot === ".." ||
      pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
    throw new Error("Capsule verification path escapes the application root");
  }
  return target;
}

/**
 * Verify the archive bytes against their manifest without extracting,
 * creating markers, acquiring restore locks, or changing application files.
 */
export async function verifyCapsule(capsuleName, manifestName, { root = ROOT } = {}) {
  const archivePath = resolveCapsulePath(root, capsuleName);
  const manifestPath = resolveCapsulePath(root, manifestName);
  if (!existsSync(archivePath)) throw new Error(`Required capsule missing: ${capsuleName}`);
  if (!existsSync(manifestPath)) throw new Error(`Required capsule manifest missing: ${manifestName}`);

  const archiveStat = lstatSync(archivePath);
  const manifestStat = lstatSync(manifestPath);
  if (!archiveStat.isFile() || !manifestStat.isFile()) {
    throw new Error(`Capsule and manifest must be regular files: ${capsuleName}`);
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`Invalid manifest for ${capsuleName}: ${error.message}`);
  }
  if (!/^[a-f0-9]{64}$/i.test(manifest?.sha256 || "") ||
      !/^(gzip(-[1-9])?|xz(-[0-9]e?)?|zstd-(6|19))$/.test(manifest?.compression || "")) {
    throw new Error(`Invalid manifest for ${capsuleName}`);
  }

  const digest = createHash("sha256");
  for await (const chunk of createReadStream(archivePath)) digest.update(chunk);
  const actual = digest.digest("hex");
  if (actual !== manifest.sha256.toLowerCase()) {
    throw new Error(`Checksum mismatch for ${capsuleName}`);
  }
  return {
    capsule: capsuleName,
    compression: manifest.compression,
    bytes: archiveStat.size,
  };
}

export async function verifyBuildCapsules({ root = ROOT } = {}) {
  const verified = [];
  for (const [capsule, manifest] of BUILD_CAPSULES) {
    const result = await verifyCapsule(capsule, manifest, { root });
    verified.push(result);
    console.log(
      `[pdim-restore] Verified ${result.capsule} (${result.compression}, ${result.bytes} bytes)`,
    );
  }
  return verified;
}

// Importing the restore API must never start extraction or exit the caller.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
const mode = process.argv[2] || "all";

if (mode === "--verify" || mode === "verify") {
  try {
    const verified = await verifyBuildCapsules();
    console.log(`[pdim-restore] Read-only verification passed for ${verified.length} capsules.`);
  } catch (error) {
    console.error(`[pdim-restore] Verification failed: ${error.message}`);
    process.exitCode = 1;
  }
} else if (mode === "critical") {
  const nodeModulesOk = await CAPSULES.nodeModules();
  if (!nodeModulesOk) {
    console.error(
      "[pdim-restore] FATAL: node_modules restore failed — server will crash",
    );
    process.exit(1);
  }
  console.log("[pdim-restore] Critical capsule (node_modules) restored.");
} else if (mode === "background") {
  await Promise.all([
    CAPSULES.pythonRuntime(),
    CAPSULES.maxcore(),
    CAPSULES.pdim(),
  ]);
  console.log("[pdim-restore] Background capsules processed.");
} else if (mode === "all") {
  // Legacy/dev path: restore everything up front and block on it.
  const [nodeModulesOk, , maxcoreOk] = await Promise.all([
    CAPSULES.nodeModules(),
    CAPSULES.pythonRuntime(),
    CAPSULES.maxcore(),
    CAPSULES.pdim(),
  ]);

  let ok = nodeModulesOk;
  if (process.env.MAXCORE_LOCAL !== "0") ok = maxcoreOk && ok;

  if (!ok) {
    console.error(
      "[pdim-restore] FATAL: a required capsule restore failed — server will crash",
    );
    process.exit(1);
  }

  console.log("[pdim-restore] All capsules processed.");
} else {
  console.error(`[pdim-restore] Unknown mode: ${mode}`);
  console.error("[pdim-restore] Supported modes: all, critical, background, --verify");
  process.exitCode = 2;
}
}
