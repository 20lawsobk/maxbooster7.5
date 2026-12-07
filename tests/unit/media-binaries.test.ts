import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  MediaToolUnavailableError,
  getMediaToolStatus,
  readAudioContainerMetadata,
  readAudioDurationSeconds,
  requireMediaBinary,
  resetMediaBinaryCacheForTests,
  tryResolveMediaBinary,
} from "../../server/services/mediaBinaries";

const cleanup: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

/** A real, executable stub so resolution tests never depend on host binaries. */
function stubBinary(dir: string, name: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, "#!/bin/sh\nexit 0\n");
  chmodSync(file, 0o755);
  return file;
}

function wavBuffer(samples = 800, sampleRate = 8000): Buffer {
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    bytes.writeInt16LE(
      Math.round(Math.sin((i * 2 * Math.PI * 440) / sampleRate) * 10_000),
      44 + i * 2,
    );
  }
  return bytes;
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetMediaBinaryCacheForTests();
  for (const dir of cleanup.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("media binary resolution", () => {
  it("resolves a binary from PATH", () => {
    const dir = tempDir("media-path-");
    const expected = stubBinary(dir, "ffmpeg");
    vi.stubEnv("PATH", dir);
    vi.stubEnv("FFMPEG_PATH", "");
    resetMediaBinaryCacheForTests();

    expect(tryResolveMediaBinary("ffmpeg")).toBe(expected);
    expect(requireMediaBinary("ffmpeg")).toBe(expected);
  });

  it("prefers an explicit environment override and ignores a non-executable one", () => {
    const dir = tempDir("media-override-");
    const override = stubBinary(dir, "custom-ffmpeg");
    const onPath = stubBinary(tempDir("media-path2-"), "ffmpeg");
    vi.stubEnv("PATH", path.dirname(onPath));
    vi.stubEnv("FFMPEG_PATH", override);
    resetMediaBinaryCacheForTests();
    expect(tryResolveMediaBinary("ffmpeg")).toBe(override);

    const notExecutable = path.join(tempDir("media-bad-"), "ffmpeg");
    writeFileSync(notExecutable, "not a binary");
    vi.stubEnv("FFMPEG_PATH", notExecutable);
    resetMediaBinaryCacheForTests();
    // Falls through to the validated PATH entry instead of trusting the bad value.
    expect(tryResolveMediaBinary("ffmpeg")).toBe(onPath);
  });

  it("reports a precise fix when a required tool cannot be resolved", () => {
    const error = new MediaToolUnavailableError("ffprobe");
    expect(error.name).toBe("MediaToolUnavailableError");
    expect(error.message).toContain("FFPROBE_PATH");
    expect(error.message.toLowerCase()).toContain("install ffmpeg");
  });

  it("exposes an operator snapshot without throwing", () => {
    const status = getMediaToolStatus();
    expect(Object.keys(status).sort()).toEqual(["ffmpeg", "ffprobe"]);
    for (const tool of Object.values(status)) {
      expect(typeof tool.available).toBe("boolean");
      expect(tool.path === null || typeof tool.path === "string").toBe(true);
    }
  });
});

describe("audio metadata fallback", () => {
  it("reads duration and format from the container without ffprobe", async () => {
    const file = path.join(tempDir("media-wav-"), "tone.wav");
    writeFileSync(file, wavBuffer());

    const metadata = await readAudioContainerMetadata(file);
    expect(metadata).not.toBeNull();
    expect(metadata!.duration).toBeCloseTo(0.1, 2);
    expect(metadata!.sampleRate).toBe(8000);

    await expect(readAudioDurationSeconds(file)).resolves.toBeCloseTo(0.1, 2);
  });

  it("returns null instead of throwing for a non-audio file", async () => {
    const file = path.join(tempDir("media-bad-audio-"), "not-audio.wav");
    writeFileSync(file, "definitely not audio");
    await expect(readAudioContainerMetadata(file)).resolves.toBeNull();
  });
});
