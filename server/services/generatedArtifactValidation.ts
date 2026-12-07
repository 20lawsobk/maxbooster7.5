import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  probeMediaWithFfmpeg,
  readAudioContainerMetadata,
  requireMediaBinary,
  tryResolveMediaBinary,
} from "./mediaBinaries.js";

const exec = promisify(execFile);

/**
 * Probe actual bytes, not a renderer's specification or claimed duration.
 *
 * ffprobe is preferred. Audio validation can still complete when only ffmpeg
 * is installed: duration/codec/sample rate come from the container metadata
 * and ffmpeg performs the decode-integrity pass. Video and image validation
 * still require ffprobe, and the error names that requirement explicitly.
 */
export async function validateGeneratedArtifact(bytes: Buffer, kind: string) {
  if (!["audio", "video", "image"].includes(kind) || bytes.length < 32) {
    throw new Error("Invalid generated media kind or empty artifact");
  }
  const directory = await mkdtemp(join(tmpdir(), "generated-verify-"));
  try {
    const file = join(directory, "artifact");
    await writeFile(file, bytes);

    const ffprobe = tryResolveMediaBinary("ffprobe");
    if (!ffprobe) {
      if (kind === "image") {
        // sharp decodes the actual pixels without an external binary, so a
        // valid image can be proven even on hosts that ship ffmpeg alone.
        const { default: sharp } = await import("sharp");
        const image = sharp(bytes, { failOn: "error" });
        const metadata = await image.metadata();
        if (!metadata.width || !metadata.height || !metadata.format) {
          throw new Error("Generated image artifact is not decodable");
        }
        // Force a full decode, not just a header read.
        await image.stats();
        return {
          duration: null,
          width: metadata.width,
          height: metadata.height,
          codec: metadata.format,
          sample_rate: null,
        };
      }
      if (kind === "video") {
        // Prove a decodable video stream with ffmpeg itself when ffprobe is
        // not installed. A missing stream or invalid frames fail closed.
        const probe = await probeMediaWithFfmpeg(file);
        if (!probe.hasVideo) {
          throw new Error("Generated artifact has no required media stream");
        }
        const ffmpeg = requireMediaBinary("ffmpeg");
        await exec(
          ffmpeg,
          ["-v", "error", "-xerror", "-i", file, "-map", "0:v:0", "-f", "null", "-"],
          { timeout: 90000, maxBuffer: 1024 * 1024 },
        );
        if (!probe.duration) {
          throw new Error("Generated artifact has no actual duration");
        }
        return {
          duration: probe.duration,
          width: probe.width,
          height: probe.height,
          codec: probe.codec,
          sample_rate: null,
        };
      }
      const metadata = await readAudioContainerMetadata(file);
      if (!metadata) {
        throw new Error(
          "Generated audio artifact has no readable duration (ffprobe is unavailable and the container metadata could not be parsed)",
        );
      }
      const ffmpeg = requireMediaBinary("ffmpeg");
      await exec(
        ffmpeg,
        ["-v", "error", "-xerror", "-i", file, "-map", "0:a:0", "-f", "null", "-"],
        { timeout: 90000, maxBuffer: 1024 * 1024 },
      );
      return {
        duration: metadata.duration,
        width: null,
        height: null,
        codec: metadata.codec ?? "unknown",
        sample_rate: metadata.sampleRate,
      };
    }

    const { stdout } = await exec(
      ffprobe,
      [
        "-v",
        "error",
        "-show_streams",
        "-show_format",
        "-of",
        "json",
        file,
      ],
      { timeout: 20000, maxBuffer: 1024 * 1024 },
    );
    const probe = JSON.parse(stdout);
    const stream = probe.streams?.find((s: { codec_type: string }) =>
      s.codec_type === (kind === "audio" ? "audio" : "video"),
    );
    if (!stream) throw new Error("Generated artifact has no required media stream");
    const duration = Number(stream.duration ?? probe.format?.duration);
    if (kind !== "image" && (!Number.isFinite(duration) || duration <= 0)) {
      throw new Error("Generated artifact has no actual duration");
    }
    const ffmpeg = requireMediaBinary("ffmpeg");
    await exec(
      ffmpeg,
      ["-v", "error", "-xerror", "-i", file,
        "-map", kind === "audio" ? "0:a:0" : "0:v:0", "-f", "null", "-"],
      { timeout: 90000, maxBuffer: 1024 * 1024 },
    );
    return {
      duration: Number.isFinite(duration) ? duration : null,
      width: stream.width ?? null,
      height: stream.height ?? null,
      codec: stream.codec_name,
      sample_rate: stream.sample_rate ? Number(stream.sample_rate) : null,
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
