import {
  MAX_AUDIO_SAMPLE_FRAMES,
  readAudioFrameLimit,
} from "@shared/maxcoreAudioBudget";
import { logger } from "../logger.js";
import {
  getMaxcoreGenerationKey,
  getMaxcoreOriginOrDefault,
} from "./maxcoreConnector.js";

const CACHE_TTL_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 5_000;

interface CachedLimit {
  frames: number;
  checkedAt: number;
}

let cached: CachedLimit | null = null;

export function resetMaxcoreAudioCapabilitiesCacheForTests(): void {
  cached = null;
}

/**
 * MaxCore publishes its hard render budget at
 * `GET /api/generation/capabilities` under `renderers.audio.max_sample_frames`.
 * Read it instead of trusting a copied constant. The copy remains a fail-closed
 * fallback when the subsystem is unreachable.
 */
export async function getMaxcoreAudioSampleFrames(options: {
  base?: string;
  key?: string;
} = {}): Promise<number> {
  if (cached && Date.now() - cached.checkedAt < CACHE_TTL_MS) {
    return cached.frames;
  }

  const base = options.base ?? getMaxcoreOriginOrDefault();
  const key = options.key ?? getMaxcoreGenerationKey();
  try {
    const response = await fetch(`${base}/api/generation/capabilities`, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const frames = readAudioFrameLimit(await response.json());
    if (frames === null) {
      throw new Error("missing renderers.audio.max_sample_frames");
    }
    if (cached?.frames !== frames) {
      logger.info(
        `[MaxCoreAudio] live sample-frame limit: ${frames} frames (${(frames / 44_100).toFixed(1)} s at 44.1 kHz)`,
      );
    }
    cached = { frames, checkedAt: Date.now() };
    return frames;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (cached) {
      logger.warn(
        `[MaxCoreAudio] capability read failed (${reason}); reusing ${cached.frames} frames`,
      );
      return cached.frames;
    }
    logger.warn(
      `[MaxCoreAudio] capability read failed (${reason}); using ${MAX_AUDIO_SAMPLE_FRAMES} fallback frames`,
    );
    cached = { frames: MAX_AUDIO_SAMPLE_FRAMES, checkedAt: Date.now() };
    return MAX_AUDIO_SAMPLE_FRAMES;
  }
}
