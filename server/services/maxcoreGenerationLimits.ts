/**
 * Live generation limits for the text, image and video MaxCore routes.
 *
 * MaxCore publishes its render budgets at `GET /api/generation/capabilities`.
 * Callers must clamp before the request; otherwise a later renderer budget
 * change turns into an HTTP 422 at generation time. The constants here are
 * fail-closed fallbacks for the case where MaxCore is unreachable.
 */
import { logger } from "../logger.js";
import {
  getMaxcoreGenerationKey,
  getMaxcoreOriginOrDefault,
} from "./maxcoreConnector.js";

export interface MaxcoreGenerationLimits {
  image: {
    maxHeadlineCharacters: number;
    maxSourcePixels: number;
    minDimension: number;
    maxDimension: number;
  };
  video: {
    maxHeadlineCharacters: number;
    maxPixelFrames: number;
    minDimension: number;
    maxDimension: number;
    minDuration: number;
    maxDuration: number;
    minScenes: number;
    maxScenes: number;
    storyboardMaxDuration: number;
  };
  text: {
    contextTokens: number;
    maxCharacters: number;
  };
}

export const DEFAULT_GENERATION_LIMITS: MaxcoreGenerationLimits = {
  image: {
    maxHeadlineCharacters: 280,
    maxSourcePixels: 16_777_216,
    minDimension: 32,
    maxDimension: 4_096,
  },
  video: {
    maxHeadlineCharacters: 280,
    maxPixelFrames: 3_732_480_000,
    minDimension: 32,
    maxDimension: 1_920,
    minDuration: 0.5,
    maxDuration: 60,
    minScenes: 2,
    maxScenes: 8,
    storyboardMaxDuration: 60,
  },
  text: {
    // `serving_release.live_learning.context_tokens` is the live text budget.
    contextTokens: 2_048,
    maxCharacters: 8_192,
  },
};

const CACHE_TTL_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 5_000;

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function positiveInt(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : null;
}

function finiteNumber(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function pair(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length < 2) return null;
  const first = finiteNumber(value[0]);
  const second = finiteNumber(value[1]);
  return first !== null && second !== null && first > 0 && second > 0
    ? [first, second]
    : null;
}

/** Parse a capability payload without trusting any single field. */
export function readGenerationLimits(payload: unknown): MaxcoreGenerationLimits {
  const caps = asObject(payload);
  const renderers = asObject(caps?.renderers);
  const image = asObject(renderers?.image);
  const video = asObject(renderers?.video);
  const production = asObject(video?.production);
  const imageDimensions = pair(image?.dimensions) ?? [
    DEFAULT_GENERATION_LIMITS.image.minDimension,
    DEFAULT_GENERATION_LIMITS.image.maxDimension,
  ];
  const videoDimensions = pair(video?.dimensions) ?? [
    DEFAULT_GENERATION_LIMITS.video.minDimension,
    DEFAULT_GENERATION_LIMITS.video.maxDimension,
  ];
  const videoDuration = pair(production?.duration_seconds) ?? pair(video?.duration_seconds) ?? [
    DEFAULT_GENERATION_LIMITS.video.minDuration,
    DEFAULT_GENERATION_LIMITS.video.maxDuration,
  ];
  const storyboardScenes = pair(video?.storyboard_scenes) ?? [
    DEFAULT_GENERATION_LIMITS.video.minScenes,
    DEFAULT_GENERATION_LIMITS.video.maxScenes,
  ];
  const servingRelease = asObject(caps?.serving_release);
  const liveLearning = asObject(servingRelease?.live_learning);
  const contextTokens =
    positiveInt(liveLearning?.context_tokens) ??
    DEFAULT_GENERATION_LIMITS.text.contextTokens;

  return {
    image: {
      maxHeadlineCharacters:
        positiveInt(image?.max_headline_characters) ??
        DEFAULT_GENERATION_LIMITS.image.maxHeadlineCharacters,
      maxSourcePixels:
        positiveInt(image?.max_source_pixels) ??
        DEFAULT_GENERATION_LIMITS.image.maxSourcePixels,
      minDimension: Math.max(1, Math.floor(imageDimensions[0])),
      maxDimension: Math.max(1, Math.floor(imageDimensions[1])),
    },
    video: {
      maxHeadlineCharacters:
        positiveInt(video?.max_headline_characters) ??
        DEFAULT_GENERATION_LIMITS.video.maxHeadlineCharacters,
      maxPixelFrames:
        positiveInt(video?.max_pixel_frames) ??
        DEFAULT_GENERATION_LIMITS.video.maxPixelFrames,
      minDimension: Math.max(1, Math.floor(videoDimensions[0])),
      maxDimension: Math.max(1, Math.floor(videoDimensions[1])),
      minDuration: Math.max(0.001, videoDuration[0]),
      maxDuration: Math.max(0.001, videoDuration[1]),
      minScenes: Math.max(1, Math.floor(storyboardScenes[0])),
      maxScenes: Math.max(1, Math.floor(storyboardScenes[1])),
      storyboardMaxDuration:
        positiveInt(video?.storyboard_max_duration_seconds) ??
        DEFAULT_GENERATION_LIMITS.video.storyboardMaxDuration,
    },
    text: {
      contextTokens,
      maxCharacters: contextTokens * 4,
    },
  };
}

interface CachedLimits {
  limits: MaxcoreGenerationLimits;
  checkedAt: number;
}

let cached: CachedLimits | null = null;

export function resetMaxcoreGenerationLimitsCacheForTests(): void {
  cached = null;
}

/** Fetch and cache the live limits; never throw. */
export async function getMaxcoreGenerationLimits(options: {
  base?: string;
  key?: string;
} = {}): Promise<MaxcoreGenerationLimits> {
  if (cached && Date.now() - cached.checkedAt < CACHE_TTL_MS) {
    return cached.limits;
  }

  const base = options.base ?? getMaxcoreOriginOrDefault();
  const key = options.key ?? getMaxcoreGenerationKey();
  if (!base) return cached?.limits ?? DEFAULT_GENERATION_LIMITS;

  try {
    const response = await fetch(`${base}/api/generation/capabilities`, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const limits = readGenerationLimits(await response.json());
    if (!cached || JSON.stringify(cached.limits) !== JSON.stringify(limits)) {
      logger.info(
        `[MaxCoreLimits] live limits: image ${limits.image.maxHeadlineCharacters} chars/${limits.image.maxSourcePixels} px, video ${limits.video.maxDuration}s/${limits.video.maxPixelFrames} px-frames, text ${limits.text.contextTokens} tokens`,
      );
    }
    cached = { limits, checkedAt: Date.now() };
    return limits;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (cached) {
      logger.warn(`[MaxCoreLimits] capability read failed (${reason}); reusing cached limits`);
      return cached.limits;
    }
    logger.warn(
      `[MaxCoreLimits] capability read failed (${reason}); using static fallback limits`,
    );
    cached = { limits: DEFAULT_GENERATION_LIMITS, checkedAt: Date.now() };
    return DEFAULT_GENERATION_LIMITS;
  }
}

export interface ClampedGenerationBody {
  body: Record<string, unknown>;
  changes: string[];
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function truncate(value: string, maxCharacters: number): string {
  if (value.length <= maxCharacters) return value;
  return Array.from(value).slice(0, maxCharacters).join("");
}

function isTextEndpoint(path: string): boolean {
  return new Set([
    "/api/generate/text",
    "/api/generate/content",
    "/api/content/generate",
    "/api/generate/campaign",
    "/api/campaigns",
  ]).has(path);
}

function isImageEndpoint(path: string): boolean {
  return path === "/api/generate/image";
}

function isVideoEndpoint(path: string): boolean {
  return new Set([
    "/api/generate-video",
    "/api/generate/video",
    "/api/video/generate-ai",
    "/api/video/extend",
  ]).has(path);
}

export function isLimitedGenerationEndpoint(endpoint: string): boolean {
  const path = endpoint.split("?")[0];
  return isTextEndpoint(path) || isImageEndpoint(path) || isVideoEndpoint(path);
}

/**
 * Clamp a generation request to the live limits. Pure: the input object is
 * shallow-copied, and nested controls are copied before they are adjusted.
 */
export function clampGenerationBody(
  endpoint: string,
  input: Record<string, unknown>,
  limits: MaxcoreGenerationLimits,
): ClampedGenerationBody {
  const path = endpoint.split("?")[0];
  const body: Record<string, unknown> = { ...input };
  const changes: string[] = [];
  const controls = asObject(body.dedicated_controls);
  const target: JsonObject = controls ? { ...controls } : {};

  if (isImageEndpoint(path)) {
    let width = finiteNumber(target.width) ?? finiteNumber(body.width);
    let height = finiteNumber(target.height) ?? finiteNumber(body.height);
    if (width !== null && height !== null) {
      const originalWidth = width;
      const originalHeight = height;
      width = Math.floor(clampNumber(width, limits.image.minDimension, limits.image.maxDimension));
      height = Math.floor(clampNumber(height, limits.image.minDimension, limits.image.maxDimension));
      if (width * height > limits.image.maxSourcePixels) {
        const scale = Math.sqrt(limits.image.maxSourcePixels / (width * height));
        width = Math.max(limits.image.minDimension, Math.floor(width * scale));
        height = Math.max(limits.image.minDimension, Math.floor(height * scale));
        while (width * height > limits.image.maxSourcePixels) {
          if (width >= height) width -= 1;
          else height -= 1;
        }
      }
      if (width !== originalWidth || height !== originalHeight) {
        target.width = width;
        target.height = height;
        if (body.width !== undefined) body.width = width;
        if (body.height !== undefined) body.height = height;
        changes.push(`image ${originalWidth}x${originalHeight}→${width}x${height}`);
      }
    }
    const headline = typeof target.headline === "string" ? target.headline : null;
    if (headline && headline.length > limits.image.maxHeadlineCharacters) {
      target.headline = truncate(headline, limits.image.maxHeadlineCharacters);
      changes.push(`image headline ${headline.length}→${limits.image.maxHeadlineCharacters}`);
    } else if (!headline && typeof body.prompt === "string" &&
      body.prompt.length > limits.image.maxHeadlineCharacters) {
      const original = body.prompt.length;
      body.prompt = truncate(body.prompt, limits.image.maxHeadlineCharacters);
      changes.push(`image prompt ${original}→${limits.image.maxHeadlineCharacters}`);
    }
  }

  if (isVideoEndpoint(path)) {
    let width = finiteNumber(target.width) ?? finiteNumber(body.width);
    let height = finiteNumber(target.height) ?? finiteNumber(body.height);
    let fps = finiteNumber(target.fps) ?? finiteNumber(body.fps);
    let duration =
      finiteNumber(target.duration_sec) ??
      finiteNumber(body.duration_sec) ??
      finiteNumber(target.duration) ??
      finiteNumber(body.duration);

    if (width !== null && height !== null) {
      const originalWidth = width;
      const originalHeight = height;
      width = Math.floor(clampNumber(width, limits.video.minDimension, limits.video.maxDimension));
      height = Math.floor(clampNumber(height, limits.video.minDimension, limits.video.maxDimension));
      if (width !== originalWidth || height !== originalHeight) {
        target.width = width;
        target.height = height;
        if (body.width !== undefined) body.width = width;
        if (body.height !== undefined) body.height = height;
        changes.push(`video ${originalWidth}x${originalHeight}→${width}x${height}`);
      }
    }

    if (fps !== null && (fps < 1 || fps > 60)) {
      const originalFps = fps;
      fps = clampNumber(Math.round(fps), 1, 60);
      target.fps = fps;
      if (body.fps !== undefined) body.fps = fps;
      changes.push(`video fps ${originalFps}→${fps}`);
    }

    const continuity = typeof target.continuity === "string"
      ? target.continuity
      : typeof body.continuity === "string" ? body.continuity : "";
    const sceneHeadlines = Array.isArray(target.scene_headlines)
      ? target.scene_headlines
      : Array.isArray(body.scene_headlines) ? body.scene_headlines : null;
    const isStoryboard = continuity === "storyboard" || sceneHeadlines !== null;
    const maxDuration = isStoryboard
      ? Math.min(limits.video.maxDuration, limits.video.storyboardMaxDuration)
      : limits.video.maxDuration;

    if (duration !== null) {
      const originalDuration = duration;
      duration = clampNumber(duration, limits.video.minDuration, maxDuration);
      if (width !== null && height !== null && fps !== null) {
        const pixelFrames = width * height * fps * duration;
        if (pixelFrames > limits.video.maxPixelFrames) {
          const budgetDuration = limits.video.maxPixelFrames / (width * height * fps);
          duration = Math.max(
            limits.video.minDuration,
            Math.min(duration, Math.floor(budgetDuration * 1000) / 1000),
          );
        }
      }
      if (Math.abs(duration - originalDuration) > 0.0005) {
        if (controls) {
          target.duration_sec = duration;
        }
        if (body.duration_sec !== undefined) body.duration_sec = duration;
        if (body.duration !== undefined) body.duration = duration;
        changes.push(`video duration ${originalDuration}s→${duration}s`);
      }
    }

    if (sceneHeadlines) {
      let nextScenes = sceneHeadlines;
      if (nextScenes.length > limits.video.maxScenes) {
        nextScenes = nextScenes.slice(0, limits.video.maxScenes);
        changes.push(`video scenes ${sceneHeadlines.length}→${limits.video.maxScenes}`);
      }
      const truncatedScenes = nextScenes.map((value) =>
        typeof value === "string"
          ? truncate(value, limits.video.maxHeadlineCharacters)
          : value,
      );
      if (Array.isArray(target.scene_headlines)) target.scene_headlines = truncatedScenes;
      if (Array.isArray(body.scene_headlines)) body.scene_headlines = truncatedScenes;
    }

    if (typeof target.headline === "string" &&
      target.headline.length > limits.video.maxHeadlineCharacters) {
      const original = target.headline.length;
      target.headline = truncate(target.headline, limits.video.maxHeadlineCharacters);
      changes.push(`video headline ${original}→${limits.video.maxHeadlineCharacters}`);
    }
  }

  if (isTextEndpoint(path)) {
    for (const key of ["prompt", "topic", "instruction", "system"] as const) {
      const value = body[key];
      if (typeof value === "string" && value.length > limits.text.maxCharacters) {
        const original = value.length;
        body[key] = truncate(value, limits.text.maxCharacters);
        changes.push(`text ${key} ${original}→${limits.text.maxCharacters}`);
      }
    }
  }

  if (controls && Object.keys(target).length > 0) body.dedicated_controls = target;
  return { body, changes };
}

/** Clamp a request when it targets a limited route; no-op otherwise. */
export async function applyMaxcoreGenerationLimits(
  endpoint: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!isLimitedGenerationEndpoint(endpoint)) return body;
  const limits = await getMaxcoreGenerationLimits();
  const { body: clamped, changes } = clampGenerationBody(endpoint, body, limits);
  if (changes.length > 0) {
    logger.info(`[MaxCoreLimits] ${endpoint.split("?")[0]}: ${changes.join("; ")}`);
  }
  return clamped;
}
