import {
  CircuitBreaker,
  circuitBreakerRegistry,
  withTimeout,
  CircuitBreakerError,
  TimeoutError,
} from "./circuitBreaker.js";
import { logger } from "../logger.js";
import { getRedisClient } from "../lib/redisConnectionFactory.js";

const CACHE_PREFIX = "circuit_breaker:cache:";
const CACHE_TTL = 300;

export const stripeCircuit = new CircuitBreaker({
  name: "stripe",
  failureThreshold: 3,
  resetTimeout: 30000,
  monitorInterval: 5000,
  timeout: 15000,
  successThreshold: 2,
});

export const sendgridCircuit = new CircuitBreaker({
  name: "sendgrid",
  failureThreshold: 5,
  resetTimeout: 60000,
  monitorInterval: 5000,
  timeout: 10000,
  successThreshold: 3,
});

export const socialApiCircuit = new CircuitBreaker({
  name: "socialApi",
  failureThreshold: 5,
  resetTimeout: 45000,
  monitorInterval: 5000,
  timeout: 45000,
  successThreshold: 3,
});

export const twitterCircuit = new CircuitBreaker({
  name: "twitter",
  failureThreshold: 5,
  resetTimeout: 60000,
  monitorInterval: 5000,
  timeout: 15000,
  successThreshold: 3,
});

export const facebookCircuit = new CircuitBreaker({
  name: "facebook",
  failureThreshold: 5,
  resetTimeout: 60000,
  monitorInterval: 5000,
  timeout: 20000,
  successThreshold: 3,
});

export const instagramCircuit = new CircuitBreaker({
  name: "instagram",
  failureThreshold: 5,
  resetTimeout: 60000,
  monitorInterval: 5000,
  timeout: 45000, // bumped from 20s — media uploads need more time
  successThreshold: 3,
});

export const linkedinCircuit = new CircuitBreaker({
  name: "linkedin",
  failureThreshold: 5,
  resetTimeout: 60000,
  monitorInterval: 5000,
  timeout: 15000,
  successThreshold: 3,
});

export const tiktokCircuit = new CircuitBreaker({
  name: "tiktok",
  failureThreshold: 5,
  resetTimeout: 60000,
  monitorInterval: 5000,
  timeout: 25000,
  successThreshold: 3,
});

export const tiktokSandboxCircuit = new CircuitBreaker({
  name: "tiktok_sandbox",
  failureThreshold: 5,
  resetTimeout: 60000,
  monitorInterval: 5000,
  timeout: 25000,
  successThreshold: 3,
});

export const youtubeCircuit = new CircuitBreaker({
  name: "youtube",
  failureThreshold: 5,
  resetTimeout: 60000,
  monitorInterval: 5000,
  timeout: 30000,
  successThreshold: 3,
});

export const threadsCircuit = new CircuitBreaker({
  name: "threads",
  failureThreshold: 5,
  resetTimeout: 60000,
  monitorInterval: 5000,
  timeout: 45000, // bumped from 20s — consistent with instagram
  successThreshold: 3,
});

export const googleBusinessCircuit = new CircuitBreaker({
  name: "googlebusiness",
  failureThreshold: 5,
  resetTimeout: 60000,
  monitorInterval: 5000,
  timeout: 20000,
  successThreshold: 3,
});

export const aiServiceCircuit = new CircuitBreaker({
  name: "aiService",
  failureThreshold: 3,
  resetTimeout: 45000,
  monitorInterval: 5000,
  timeout: 30000,
  successThreshold: 2,
});

export const labelGridCircuit = new CircuitBreaker({
  name: "labelGrid",
  failureThreshold: 5,
  resetTimeout: 60000,
  monitorInterval: 5000,
  timeout: 20000,
  successThreshold: 3,
});

export const dspCircuit = new CircuitBreaker({
  name: "dsp",
  failureThreshold: 5,
  resetTimeout: 120000,
  monitorInterval: 10000,
  timeout: 30000,
  successThreshold: 3,
});

circuitBreakerRegistry?.register(stripeCircuit);
circuitBreakerRegistry?.register(sendgridCircuit);
circuitBreakerRegistry?.register(socialApiCircuit);
circuitBreakerRegistry?.register(twitterCircuit);
circuitBreakerRegistry?.register(facebookCircuit);
circuitBreakerRegistry?.register(instagramCircuit);
circuitBreakerRegistry?.register(linkedinCircuit);
circuitBreakerRegistry?.register(tiktokCircuit);
circuitBreakerRegistry?.register(tiktokSandboxCircuit);
circuitBreakerRegistry?.register(youtubeCircuit);
circuitBreakerRegistry?.register(threadsCircuit);
circuitBreakerRegistry?.register(googleBusinessCircuit);
circuitBreakerRegistry?.register(aiServiceCircuit);
circuitBreakerRegistry?.register(labelGridCircuit);
circuitBreakerRegistry?.register(dspCircuit);

function setupCircuitBreakerLogging(): void {
  const circuits = circuitBreakerRegistry?.getAll();

  circuits?.forEach((circuit) => {
    circuit?.on("state_change", (event) => {
      logger.warn(
        `🔌 Circuit ${event?.name} state changed: ${event?.previousState} → ${event?.newState}`,
      );
    });

    circuit?.on("failure", (event) => {
      logger.warn(
        `⚠️ Circuit ${event?.name} failure: ${event?.error?.message || "Unknown error"}`,
      );
    });

    circuit?.on("timeout", (event) => {
      logger.warn(`⏱️ Circuit ${event?.name} timeout`);
    });
  });
}

setupCircuitBreakerLogging();

async function getCachedData<T>(key: string): Promise<T | null> {
  try {
    const redis = await getRedisClient();
    if (!redis) return null;

    const cached = await (redis as any)?.get(`${CACHE_PREFIX}${key}`);
    if (cached) {
      return JSON.parse(cached) as T;
    }
    return null;
  } catch (error) {
    logger.debug({ err: error }, `Cache read error for ${key}:`);
    return null;
  }
}

async function setCachedData<T>(
  key: string,
  data: T,
  ttl: number = CACHE_TTL,
): Promise<void> {
  try {
    const redis = await getRedisClient();
    if (!redis) return;

    await (redis as any)?.setex(`${CACHE_PREFIX}${key}`, ttl, JSON.stringify(data));
  } catch (error) {
    logger.debug({ err: error }, `Cache write error for ${key}:`);
  }
}

export interface FallbackResult<T> {
  data: T;
  source: "live" | "cache" | "fallback";
  warning?: string;
}

/**
 * Nothing is repeated here: a payment or a post whose answer was lost may have
 * happened. Email has its own durable queue (emailDelivery.ts), scheduled posts
 * have delivery receipts, and Stripe repeats its webhooks.
 */
export async function executeWithFallback<T>(
  circuit: CircuitBreaker,
  operation: () => Promise<T>,
  options: {
    cacheKey?: string;
    cacheTtl?: number;
    fallbackValue?: T;
  } = {},
): Promise<FallbackResult<T>> {
  const { cacheKey, cacheTtl, fallbackValue } = options;

  try {
    const result = await circuit?.execute(operation);

    if (cacheKey) {
      await setCachedData(cacheKey, result, cacheTtl);
    }

    return { data: result, source: "live" };
  } catch (error) {
    const errorMessage =
      error instanceof CircuitBreakerError || error instanceof TimeoutError
        ? error?.message
        : (error as Error).message;

    logger.warn(`⚠️ ${circuit?.name} operation failed: ${errorMessage}`);

    if (cacheKey) {
      const cached = await getCachedData<T>(cacheKey);
      if (cached !== null) {
        logger.info(`📦 Using cached data for ${circuit?.name}`);
        return {
          data: cached,
          source: "cache",
          warning: `Using cached data due to: ${errorMessage}`,
        };
      }
    }

    if (fallbackValue !== undefined) {
      return {
        data: fallbackValue,
        source: "fallback",
        warning: `Using fallback value due to: ${errorMessage}`,
      };
    }

    throw error;
  }
}

export async function executeStripeOperation<T>(
  operation: () => Promise<T>,
  options?: {
    cacheKey?: string;
    fallbackValue?: T;
  },
): Promise<FallbackResult<T>> {
  return executeWithFallback(stripeCircuit, operation, {
    ...options,
  });
}

export async function executeSendgridOperation<T>(
  operation: () => Promise<T>,
  options?: {
    cacheKey?: string;
    fallbackValue?: T;
  },
): Promise<FallbackResult<T>> {
  return executeWithFallback(sendgridCircuit, operation, {
    ...options,
  });
}

export async function executeSocialApiOperation<T>(
  platform:
    | "twitter"
    | "facebook"
    | "instagram"
    | "linkedin"
    | "tiktok"
    | "tiktok_sandbox"
    | "youtube"
    | "threads"
    | "googlebusiness"
    | "generic",
  operation: () => Promise<T>,
  options?: {
    cacheKey?: string;
    cacheTtl?: number;
    fallbackValue?: T;
  },
): Promise<FallbackResult<T>> {
  const circuitMap: Record<string, CircuitBreaker> = {
    twitter: twitterCircuit,
    facebook: facebookCircuit,
    instagram: instagramCircuit,
    linkedin: linkedinCircuit,
    tiktok: tiktokCircuit,
    tiktok_sandbox: tiktokSandboxCircuit,
    youtube: youtubeCircuit,
    threads: threadsCircuit,
    googlebusiness: googleBusinessCircuit,
    generic: socialApiCircuit,
  };

  const circuit = circuitMap[platform] || socialApiCircuit;

  return executeWithFallback(circuit, operation, {
    ...options,
  });
}

export async function executeAiOperation<T>(
  operation: () => Promise<T>,
  options?: {
    cacheKey?: string;
    cacheTtl?: number;
    fallbackValue?: T;
  },
): Promise<FallbackResult<T>> {
  return executeWithFallback(aiServiceCircuit, operation, {
    ...options,
  });
}

export async function executeLabelGridOperation<T>(
  operation: () => Promise<T>,
  options?: {
    cacheKey?: string;
    cacheTtl?: number;
    fallbackValue?: T;
  },
): Promise<FallbackResult<T>> {
  return executeWithFallback(labelGridCircuit, operation, {
    ...options,
  });
}

export async function executeDspOperation<T>(
  operation: () => Promise<T>,
  options?: {
    cacheKey?: string;
    cacheTtl?: number;
    fallbackValue?: T;
  },
): Promise<FallbackResult<T>> {
  return executeWithFallback(dspCircuit, operation, {
    ...options,
  });
}

export function getCircuitHealthSummary() {
  return circuitBreakerRegistry?.getHealthSummary();
}

export function getCircuitStats(name: string) {
  const circuit = circuitBreakerRegistry?.get(name);
  return circuit?.getStats() || null;
}

export function resetCircuit(name: string): boolean {
  const circuit = circuitBreakerRegistry?.get(name);
  if (circuit) {
    circuit?.reset();
    return true;
  }
  return false;
}

export function resetAllCircuits(): void {
  circuitBreakerRegistry?.resetAll();
}

export {
  CircuitBreaker,
  CircuitBreakerError,
  TimeoutError,
  withTimeout,
  circuitBreakerRegistry,
};

logger.info("🔌 External service circuit breakers initialized");
