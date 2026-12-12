/**
 * Mirrors `MAX_AUDIO_SAMPLE_FRAMES` in
 * external/maxcore/artifacts/ai-training-server/ai_model/capabilities.py.
 *
 * MaxCore rejects any request where duration × sample rate exceeds this
 * budget. Callers must clamp before they call /generate/audio; the renderer
 * returns HTTP 422 otherwise.
 */
export const MAX_AUDIO_SAMPLE_FRAMES = 44_100 * 120;
export const DEFAULT_BEAT_AUDIO_SAMPLE_RATE = 44_100;

/**
 * The original beat-money-loop target: a three-minute record, the length of
 * the chart-topper reference render. It stays the creative target; the
 * renderer budget above decides the maximum that can be produced today.
 */
export const CHART_TOPPER_TARGET_DURATION_SECONDS = 180;
/** Release-ready mastering requested for every chart-topper beat. */
export const CHART_TOPPER_MASTERING = "streaming" as const;

/** Read `renderers.audio.max_sample_frames` from a capability payload. */
export function readAudioFrameLimit(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") return null;
  const renderers = (payload as { renderers?: unknown }).renderers;
  if (!renderers || typeof renderers !== "object") return null;
  const audio = (renderers as { audio?: unknown }).audio;
  if (!audio || typeof audio !== "object") return null;
  const frames = (audio as { max_sample_frames?: unknown }).max_sample_frames;
  return typeof frames === "number" && Number.isFinite(frames) && frames > 0
    ? Math.floor(frames)
    : null;
}

/** Largest whole second that fits the budget at this sample rate. */
export function maxAudioDurationSeconds(
  sampleRate = DEFAULT_BEAT_AUDIO_SAMPLE_RATE,
  maxFrames = MAX_AUDIO_SAMPLE_FRAMES,
): number {
  if (
    !Number.isFinite(sampleRate) ||
    sampleRate <= 0 ||
    !Number.isFinite(maxFrames) ||
    maxFrames <= 0
  ) {
    return 0;
  }
  return Math.floor(maxFrames / sampleRate);
}

/** Total sample frames for a request, or Infinity for invalid input. */
export function audioSampleFrames(
  durationSec: number,
  sampleRate = DEFAULT_BEAT_AUDIO_SAMPLE_RATE,
): number {
  if (
    !Number.isFinite(durationSec) ||
    !Number.isFinite(sampleRate) ||
    durationSec <= 0 ||
    sampleRate <= 0
  ) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.ceil(durationSec * sampleRate);
}

/**
 * Keep a requested beat length inside the renderer budget. The lower bound is
 * a short musical loop; the upper bound is the hard MaxCore limit.
 */
export function clampBeatDurationSeconds(
  requested: number,
  sampleRate = DEFAULT_BEAT_AUDIO_SAMPLE_RATE,
  maxFrames = MAX_AUDIO_SAMPLE_FRAMES,
): number {
  const max = maxAudioDurationSeconds(sampleRate, maxFrames);
  const value = Number.isFinite(requested) ? requested : max;
  return Math.min(max, Math.max(10, value));
}
