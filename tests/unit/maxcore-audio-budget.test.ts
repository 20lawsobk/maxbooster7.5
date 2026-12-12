import { describe, expect, it } from "vitest";
import {
  CHART_TOPPER_TARGET_DURATION_SECONDS,
  MAX_AUDIO_SAMPLE_FRAMES,
  audioSampleFrames,
  clampBeatDurationSeconds,
  maxAudioDurationSeconds,
  readAudioFrameLimit,
} from "../../shared/maxcoreAudioBudget";

describe("MaxCore audio sample budget", () => {
  it("matches the 120 second budget at 44.1 kHz", () => {
    expect(MAX_AUDIO_SAMPLE_FRAMES).toBe(5_292_000);
    expect(maxAudioDurationSeconds()).toBe(120);
    expect(audioSampleFrames(120)).toBe(MAX_AUDIO_SAMPLE_FRAMES);
  });

  it("keeps the three-minute chart-topper target and clamps its render", () => {
    expect(CHART_TOPPER_TARGET_DURATION_SECONDS).toBe(180);
    expect(clampBeatDurationSeconds(CHART_TOPPER_TARGET_DURATION_SECONDS)).toBe(120);
    expect(clampBeatDurationSeconds(300)).toBe(120);
    expect(clampBeatDurationSeconds(Number.NaN)).toBe(120);
  });

  it("keeps valid lengths and the minimum loop length", () => {
    expect(clampBeatDurationSeconds(30)).toBe(30);
    expect(clampBeatDurationSeconds(1)).toBe(10);
    expect(clampBeatDurationSeconds(-5)).toBe(10);
  });

  it("reduces the maximum at higher sample rates", () => {
    expect(maxAudioDurationSeconds(48_000)).toBe(110);
    expect(audioSampleFrames(111, 48_000)).toBeGreaterThan(
      MAX_AUDIO_SAMPLE_FRAMES,
    );
  });

  it("reads a live limit from the MaxCore capability shape", () => {
    expect(
      readAudioFrameLimit({ renderers: { audio: { max_sample_frames: 3_969_000 } } }),
    ).toBe(3_969_000);
    expect(maxAudioDurationSeconds(44_100, 3_969_000)).toBe(90);
    expect(clampBeatDurationSeconds(180, 44_100, 3_969_000)).toBe(90);
    expect(readAudioFrameLimit({ renderers: { audio: {} } })).toBeNull();
    expect(readAudioFrameLimit({ renderers: {} })).toBeNull();
    expect(readAudioFrameLimit(null)).toBeNull();
  });
});
