/**
 * Media binary resolution
 * =======================
 * Server-side audio/video validation and beat rendering shell out to
 * `ffmpeg` and `ffprobe`. Historically every call site spawned the bare
 * command name, which only works when the *host* image happens to have those
 * binaries on PATH. That is not true of the Electron/desktop build, CI
 * containers, or a bare Node install even though `ffmpeg-static` is a
 * declared production dependency.
 *
 * This module resolves each tool once, in a documented order, and surfaces a
 * precise, actionable error when neither a system binary nor a bundled
 * fallback is available. It never silently degrades: callers either get a
 * verified path or a MediaToolUnavailableError naming the fix.
 *
 * Resolution order
 *   1. explicit env override        FFMPEG_PATH / FFPROBE_PATH
 *   2. PATH lookup                  (which-style scan of process.env.PATH)
 *   3. bundled `ffmpeg-static`      (ffmpeg only — the package ships no probe)
 *   4. well-known system prefixes   (NixOS, usr/local, Homebrew, snap)
 *   5. ffprobe sitting next to a resolved ffmpeg binary
 *
 * Audio duration fallback
 * -----------------------
 * When no ffprobe binary exists but `ffmpeg` does, audio duration is read from
 * the container metadata with `music-metadata` (already a production
 * dependency). This keeps beat preview trimming and artifact validation
 * working in environments that ship ffmpeg without the probe companion.
 */

import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { logger } from "../logger.js";

const execFileAsync = promisify(execFile);
const requireFromHere = createRequire(import.meta.url);

export type MediaTool = "ffmpeg" | "ffprobe";

export class MediaToolUnavailableError extends Error {
  readonly tool: MediaTool;

  constructor(tool: MediaTool) {
    super(
      `Media tool "${tool}" is unavailable. Install ffmpeg (which provides ` +
        `ffprobe) or set ${tool === "ffmpeg" ? "FFMPEG_PATH" : "FFPROBE_PATH"} ` +
        `to an absolute binary path.`,
    );
    this.name = "MediaToolUnavailableError";
    this.tool = tool;
  }
}

const ENV_OVERRIDES: Record<MediaTool, string> = {
  ffmpeg: "FFMPEG_PATH",
  ffprobe: "FFPROBE_PATH",
};

const SYSTEM_PREFIXES = [
  "/run/current-system/sw/bin", // NixOS / Replit nix profile
  "/usr/bin",
  "/usr/local/bin",
  "/opt/homebrew/bin",
  "/snap/bin",
];

const cached = new Map<MediaTool, string | null>();
let bundledFfmpegKnown = false;
let bundledFfmpeg: string | null = null;
let bundledFfprobeKnown = false;
let bundledFfprobe: string | null = null;

function isExecutableFile(candidate: string | undefined | null): candidate is string {
  if (!candidate || !path.isAbsolute(candidate)) return false;
  try {
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function fromPath(tool: MediaTool): string | null {
  const searchPath = process.env.PATH ?? "";
  for (const directory of searchPath.split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, tool);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function bundledFfmpegPath(): string | null {
  if (bundledFfmpegKnown) return bundledFfmpeg;
  bundledFfmpegKnown = true;
  try {
    const resolved = requireFromHere("ffmpeg-static");
    const candidate = typeof resolved === "string" ? resolved : resolved?.default;
    bundledFfmpeg = isExecutableFile(candidate) ? candidate : null;
  } catch {
    bundledFfmpeg = null;
  }
  return bundledFfmpeg;
}

function bundledFfprobePath(): string | null {
  if (bundledFfprobeKnown) return bundledFfprobe;
  bundledFfprobeKnown = true;
  try {
    const resolved = requireFromHere("ffprobe-static");
    const candidate =
      typeof resolved === "string"
        ? resolved
        : resolved?.path ?? resolved?.default?.path;
    bundledFfprobe = isExecutableFile(candidate) ? candidate : null;
  } catch {
    bundledFfprobe = null;
  }
  return bundledFfprobe;
}

function siblingProbe(ffmpegPath: string): string | null {
  const candidate = path.join(path.dirname(ffmpegPath), "ffprobe");
  return isExecutableFile(candidate) ? candidate : null;
}

/**
 * Resolve a media binary, or return null. Prefer `requireMediaBinary` in
 * call paths that cannot continue without the tool.
 */
export function tryResolveMediaBinary(tool: MediaTool): string | null {
  if (cached.has(tool)) return cached.get(tool) ?? null;

  const override = process.env[ENV_OVERRIDES[tool]];
  if (override) {
    if (!isExecutableFile(override)) {
      logger.warn(
        `[MediaBinaries] ${ENV_OVERRIDES[tool]} points to a non-executable path: ${override}`,
      );
    } else {
      cached.set(tool, override);
      return override;
    }
  }

  const onPath = fromPath(tool);
  if (onPath) {
    cached.set(tool, onPath);
    return onPath;
  }

  if (tool === "ffmpeg") {
    const bundled = bundledFfmpegPath();
    if (bundled) {
      cached.set(tool, bundled);
      return bundled;
    }
  }

  if (tool === "ffprobe") {
    const bundled = bundledFfprobePath();
    if (bundled) {
      cached.set(tool, bundled);
      return bundled;
    }
  }

  for (const prefix of SYSTEM_PREFIXES) {
    const candidate = path.join(prefix, tool);
    if (isExecutableFile(candidate)) {
      cached.set(tool, candidate);
      return candidate;
    }
  }

  if (tool === "ffprobe") {
    // A system (or bundled) ffmpeg installation normally ships ffprobe in the
    // same directory. Resolve ffmpeg first so this stays a single lookup.
    const ffmpeg = tryResolveMediaBinary("ffmpeg");
    const probe = ffmpeg ? siblingProbe(ffmpeg) : null;
    if (probe) {
      cached.set(tool, probe);
      return probe;
    }
  }

  // Do not cache a miss. A binary can be installed (ffmpeg-static's own
  // installer, a system package, a late capsule restore) after boot; caching
  // null made the process keep reporting it unavailable until restart.
  return null;
}

/** Resolve a media binary or throw a MediaToolUnavailableError. */
export function requireMediaBinary(tool: MediaTool): string {
  const resolved = tryResolveMediaBinary(tool);
  if (!resolved) throw new MediaToolUnavailableError(tool);
  return resolved;
}

export function isMediaBinaryAvailable(tool: MediaTool): boolean {
  return tryResolveMediaBinary(tool) !== null;
}

/** Operator-facing snapshot for readiness probes. Never throws. */
export function getMediaToolStatus(): Record<
  MediaTool,
  { available: boolean; path: string | null }
> {
  return {
    ffmpeg: { available: isMediaBinaryAvailable("ffmpeg"), path: tryResolveMediaBinary("ffmpeg") },
    ffprobe: { available: isMediaBinaryAvailable("ffprobe"), path: tryResolveMediaBinary("ffprobe") },
  };
}

/** Log once at boot so a missing probe is visible before the first cycle. */
export function reportMediaToolAvailability(): void {
  const status = getMediaToolStatus();
  if (!status.ffmpeg.available) {
    logger.warn(
      "[MediaBinaries] ffmpeg is unavailable — audio rendering, preview trimming and export will fail. " +
        "Install ffmpeg or set FFMPEG_PATH.",
    );
  }
  if (!status.ffprobe.available) {
    logger.warn(
      "[MediaBinaries] ffprobe is unavailable — audio duration will fall back to container metadata; " +
        "video/image artifact validation requires ffprobe. Install ffmpeg or set FFPROBE_PATH.",
    );
  }
}

export interface AudioContainerMetadata {
  duration: number;
  codec: string | null;
  sampleRate: number | null;
}

/**
 * Read real audio metadata from the container (no external decoder needed).
 * Returns null when the file cannot be parsed as audio.
 */
export async function readAudioContainerMetadata(
  file: string,
): Promise<AudioContainerMetadata | null> {
  try {
    const { parseFile } = await import("music-metadata");
    const metadata = await parseFile(file, { duration: true });
    const duration = metadata.format?.duration;
    if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) {
      return null;
    }
    return {
      duration,
      codec: metadata.format?.codec ?? null,
      sampleRate:
        typeof metadata.format?.sampleRate === "number"
          ? metadata.format.sampleRate
          : null,
    };
  } catch (error) {
    logger.warn({ err: error, file }, "[MediaBinaries] container metadata read failed");
    return null;
  }
}

/**
 * Read an audio file's real duration in seconds.
 * ffprobe when present; otherwise the container metadata via music-metadata.
 * Returns null when neither source can produce a finite, positive duration.
 */
export async function readAudioDurationSeconds(file: string): Promise<number | null> {
  const ffprobe = tryResolveMediaBinary("ffprobe");
  if (ffprobe) {
    try {
      const { stdout } = await execFileAsync(
        ffprobe,
        ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", file],
        { timeout: 20_000, maxBuffer: 1024 * 1024 },
      );
      const duration = Number(String(stdout).trim());
      if (Number.isFinite(duration) && duration > 0) return duration;
    } catch (error) {
      logger.warn({ err: error, file }, "[MediaBinaries] ffprobe duration read failed; using container metadata");
    }
  }

  const container = await readAudioContainerMetadata(file);
  return container?.duration ?? null;
}

export interface FfmpegProbeResult {
  duration: number | null;
  width: number | null;
  height: number | null;
  codec: string | null;
  sampleRate: number | null;
  hasAudio: boolean;
  hasVideo: boolean;
}

/**
 * Fallback media probe using ffmpeg's own stream listing. Used only when
 * ffprobe is unavailable so video validation can still prove a decodable
 * stream exists. ffmpeg exits non-zero for a header-only probe; the stream
 * table is written to stderr and is the part we parse.
 */
export async function probeMediaWithFfmpeg(file: string): Promise<FfmpegProbeResult> {
  const ffmpeg = requireMediaBinary("ffmpeg");
  let stderr = "";
  try {
    const result = await execFileAsync(ffmpeg, ["-hide_banner", "-i", file], {
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    stderr = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  } catch (error) {
    const failed = error as { stderr?: string; stdout?: string };
    stderr = `${failed.stdout ?? ""}${failed.stderr ?? ""}`;
  }

  const hasVideo = /Stream #\d+:\d+.*: Video:/.test(stderr);
  const hasAudio = /Stream #\d+:\d+.*: Audio:/.test(stderr);
  const durationMatch = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  const duration = durationMatch
    ? Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3])
    : null;
  const videoLine = /Video:\s*([^,\s]+)[^\n]*?(\d{2,5})x(\d{2,5})/.exec(stderr);
  const audioLine = /Audio:\s*([^,\s]+)[^\n]*?(\d{4,6})\s*Hz/.exec(stderr);

  return {
    duration: duration !== null && Number.isFinite(duration) && duration > 0 ? duration : null,
    width: videoLine ? Number(videoLine[2]) : null,
    height: videoLine ? Number(videoLine[3]) : null,
    codec: videoLine?.[1] ?? audioLine?.[1] ?? null,
    sampleRate: audioLine ? Number(audioLine[2]) : null,
    hasAudio,
    hasVideo,
  };
}

/** Test seam: forget resolved paths so env/PATH changes are observed. */
export function resetMediaBinaryCacheForTests(): void {
  cached.clear();
  bundledFfmpegKnown = false;
  bundledFfmpeg = null;
  bundledFfprobeKnown = false;
  bundledFfprobe = null;
}

export function ffmpegBinaryExistsOnDisk(): boolean {
  const bundled = bundledFfmpegPath();
  return bundled !== null && existsSync(bundled);
}
