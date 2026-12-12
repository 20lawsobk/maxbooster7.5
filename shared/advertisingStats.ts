/**
 * First-party advertising statistics.
 *
 * These are the measurement primitives the ad system owns outright: no
 * third-party analytics SDK, no vendor attribution pixel, no black-box score.
 * Every function is deterministic and takes only measured counts.
 */

export type AttributionModel =
  | "first-click"
  | "last-click"
  | "linear"
  | "time-decay"
  | "position-based";

export interface VariantResult {
  key: string;
  trials: number;
  successes: number;
}

export interface ExperimentDecision {
  decision: "collecting" | "continue" | "winner" | "no_difference";
  winnerKey: string | null;
  confidence: number;
  pValue: number | null;
  lift: number | null;
  requiredSampleSize: number;
  probabilityToBeatControl: number | null;
  controlRate: number | null;
  leaderRate: number | null;
  reason: string;
}

export interface TouchpointJourney {
  visitorId: string;
  channels: string[];
  timestamps?: number[];
  conversionValue?: number;
}

const Z_95 = 1.959963984540054;
const Z_80 = 0.8416212335729143;

function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) *
      t +
      0.254829592) *
      t *
      Math.exp(-ax * ax);
  return sign * y;
}

export function normalCdf(z: number): number {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

function clampRate(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** Wilson score interval for a binomial rate. Never reports 0% or 100%. */
export function wilsonInterval(
  successes: number,
  trials: number,
  z = Z_95,
): { low: number; high: number; rate: number } {
  if (trials <= 0) return { low: 0, high: 0, rate: 0 };
  const n = Math.max(1, trials);
  const p = clampRate(successes / n);
  const denominator = 1 + (z * z) / (n || 1);
  const centre = p + (z * z) / (2 * (n || 1));
  const margin =
    z *
    Math.sqrt(
      (p * (1 - p)) / (n || 1) + (z * z) / (4 * (n || 1) * (n || 1)),
    );
  return {
    low: Math.max(0, (centre - margin) / (denominator || 1)),
    high: Math.min(1, (centre + margin) / (denominator || 1)),
    rate: p,
  };
}

/** Two-proportion z-test. `b` is the challenger, `a` the control. */
export function twoProportionZTest(
  a: { trials: number; successes: number },
  b: { trials: number; successes: number },
): { z: number; pValue: number; lift: number } {
  if (a.trials <= 0 || b.trials <= 0) {
    return { z: 0, pValue: 1, lift: 0 };
  }
  const p1 = clampRate(a.successes / a.trials);
  const p2 = clampRate(b.successes / b.trials);
  const pooled = clampRate(
    (a.successes + b.successes) / (a.trials + b.trials),
  );
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / a.trials + 1 / b.trials));
  if (!Number.isFinite(se) || se === 0) {
    return { z: 0, pValue: p2 > p1 ? 0 : 1, lift: 0 };
  }
  const z = (p2 - p1) / se;
  const pValue = Math.min(1, 2 * (1 - normalCdf(Math.abs(z))));
  const lift = p1 > 0 ? (p2 - p1) / p1 : p2 > 0 ? 1 : 0;
  return { z, pValue, lift };
}

/**
 * Probability that the challenger's true rate beats the control's, using a
 * normal approximation to the Beta posterior of each rate.
 */
export function probabilityToBeatControl(
  a: { trials: number; successes: number },
  b: { trials: number; successes: number },
): number {
  if (a.trials <= 0 || b.trials <= 0) return 0.5;
  const p1 = clampRate(a.successes / a.trials);
  const p2 = clampRate(b.successes / b.trials);
  const variance =
    (p1 * (1 - p1)) / (a.trials + 1) + (p2 * (1 - p2)) / (b.trials + 1);
  if (variance <= 0) return p2 > p1 ? 1 : 0.5;
  return normalCdf((p2 - p1) / Math.sqrt(variance));
}

/**
 * Per-variant sample size needed to detect an absolute lift of
 * `minimumDetectableEffect` at the given alpha and power.
 */
export function requiredSampleSize(
  baselineRate: number,
  minimumDetectableEffect: number,
  alpha = 0.05,
  power = 0.8,
): number {
  const p1 = clampRate(baselineRate);
  const p2 = clampRate(baselineRate + minimumDetectableEffect);
  const delta = Math.abs(p2 - p1);
  if (delta <= 0) return 0;
  const zAlpha = alpha === 0.05 ? Z_95 : Math.abs(inverseNormal(1 - alpha / 2));
  const zPower = power === 0.8 ? Z_80 : Math.abs(inverseNormal(power));
  const pooled = (p1 + p2) / 2;
  const numerator =
    (zAlpha * Math.sqrt(2 * pooled * (1 - pooled)) +
      zPower * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2))) ** 2;
  return Math.ceil(numerator / (delta * delta));
}

/**
 * Evaluate an experiment. The first variant is the control. A winner is only
 * reported after both the minimum runtime and minimum sample are met.
 */
export function evaluateExperiment(
  variants: VariantResult[],
  options: {
    startedAt?: Date | string | number | null;
    minRuntimeHours?: number;
    minSampleSize?: number;
    minimumDetectableEffect?: number;
    alpha?: number;
    now?: number;
  } = {},
): ExperimentDecision {
  const minRuntimeHours = options.minRuntimeHours ?? 24;
  const minSampleSize = options.minSampleSize ?? 100;
  const mde = options.minimumDetectableEffect ?? 0.01;
  const alpha = options.alpha ?? 0.05;
  const now = options.now ?? Date.now();

  const usable = variants.filter(
    (variant) =>
      variant &&
      typeof variant.key === "string" &&
      Number.isFinite(variant.trials) &&
      Number.isFinite(variant.successes),
  );
  if (usable.length < 2) {
    return {
      decision: "collecting",
      winnerKey: null,
      confidence: 0,
      pValue: null,
      lift: null,
      requiredSampleSize: 0,
      probabilityToBeatControl: null,
      controlRate: null,
      leaderRate: null,
      reason: "At least two variants with measured delivery are required",
    };
  }

  const sorted = [...usable].sort((a, b) => b.trials - a.trials);
  const control = sorted[0];
  const totalTrials = usable.reduce((sum, variant) => sum + variant.trials, 0);
  const controlRate = wilsonInterval(control.successes, control.trials).rate;
  const required = requiredSampleSize(controlRate, mde, alpha);
  const leader = [...usable].sort((a, b) => {
    const ra = a.trials > 0 ? a.successes / a.trials : 0;
    const rb = b.trials > 0 ? b.successes / b.trials : 0;
    return rb - ra;
  })[0];
  const leaderRate = wilsonInterval(leader.successes, leader.trials).rate;
  const runtimeHours = options.startedAt
    ? (now - new Date(options.startedAt).getTime()) / 3_600_000
    : Number.POSITIVE_INFINITY;

  const base = {
    winnerKey: null as string | null,
    pValue: null as number | null,
    lift: null as number | null,
    requiredSampleSize: required,
    probabilityToBeatControl: null as number | null,
    controlRate,
    leaderRate,
  };

  if (!Number.isFinite(runtimeHours) || runtimeHours < minRuntimeHours) {
    return {
      ...base,
      decision: "collecting",
      confidence: 0,
      reason: `Minimum runtime not reached (${minRuntimeHours}h)`,
    };
  }
  if (totalTrials < minSampleSize) {
    return {
      ...base,
      decision: "collecting",
      confidence: 0,
      reason: `Minimum sample not reached (${totalTrials}/${minSampleSize})`,
    };
  }
  if (leader.key === control.key) {
    return {
      ...base,
      decision: "no_difference",
      confidence: 0,
      reason: "No variant has a higher measured rate than the control",
    };
  }

  const test = twoProportionZTest(control, leader);
  const probability = probabilityToBeatControl(control, leader);
  const confidence = 1 - test.pValue;
  const meetsFrequentist = test.pValue <= alpha && test.lift > 0;
  const meetsBayesian = probability >= 0.95 && test.lift > 0;

  if (meetsFrequentist || meetsBayesian) {
    return {
      decision: "winner",
      winnerKey: leader.key,
      confidence,
      pValue: test.pValue,
      lift: test.lift,
      requiredSampleSize: required,
      probabilityToBeatControl: probability,
      controlRate,
      leaderRate,
      reason: meetsFrequentist
        ? `Challenger wins at p=${test.pValue.toFixed(4)}`
        : `Challenger wins with ${(probability * 100).toFixed(1)}% probability`,
    };
  }

  return {
    decision: "continue",
    winnerKey: null,
    confidence,
    pValue: test.pValue,
    lift: test.lift,
    requiredSampleSize: required,
    probabilityToBeatControl: probability,
    controlRate,
    leaderRate,
    reason:
      totalTrials >= required * usable.length
        ? "Sample complete without a significant difference"
        : "Continue collecting measured delivery",
  };
}

/** Weights for one conversion journey, ordered from first to last touch. */
export function attributionWeights(
  touchpointCount: number,
  model: AttributionModel,
  agesHours?: number[],
  halfLifeHours = 168,
): number[] {
  const count = Math.max(0, Math.floor(touchpointCount));
  if (count === 0) return [];
  if (count === 1) return [1];

  switch (model) {
    case "first-click":
      return [1, ...Array(count - 1).fill(0)];
    case "last-click":
      return [...Array(count - 1).fill(0), 1];
    case "linear":
      return Array(count).fill(1 / (count || 1));
    case "position-based": {
      if (count === 2) return [0.5, 0.5];
      const middle = 0.2 / (count - 2);
      return [0.4, ...Array(count - 2).fill(middle), 0.4];
    }
    case "time-decay": {
      const ages =
        agesHours && agesHours.length === count
          ? agesHours
          : Array.from({ length: count }, (_, index) => count - 1 - index);
      const raw = ages.map((age) =>
        Math.pow(0.5, Math.max(0, age) / Math.max(1, halfLifeHours)),
      );
      const total = raw.reduce((sum, weight) => sum + weight, 0);
      return total > 0
        ? raw.map((weight) => weight / (total || 1))
        : Array(count).fill(1 / (count || 1));
    }
    default:
      return Array(count).fill(1 / (count || 1));
  }
}

export interface AttributionCredit {
  credit: Record<string, number>;
  conversions: Record<string, number>;
  revenue: Record<string, number>;
  assists: Record<string, number>;
  totalConversions: number;
  totalRevenue: number;
}

/**
 * Attribute measured conversions to channels across five models. Journeys
 * must come from real first-party touchpoints; an empty list returns zeros.
 */
export function allocateAttributionCredit(
  journeys: TouchpointJourney[],
  model: AttributionModel,
  halfLifeHours = 168,
): AttributionCredit {
  const credit: Record<string, number> = {};
  const conversions: Record<string, number> = {};
  const revenue: Record<string, number> = {};
  const assists: Record<string, number> = {};
  let totalConversions = 0;
  let totalRevenue = 0;

  const add = (
    bucket: Record<string, number>,
    key: string,
    value: number,
  ) => {
    bucket[key] = (bucket[key] ?? 0) + value;
  };

  for (const journey of journeys) {
    const channels = (journey.channels ?? []).filter(
      (channel): channel is string =>
        typeof channel === "string" && channel.length > 0,
    );
    if (channels.length === 0) continue;
    const values = journey.conversionValue ?? 0;
    const timestamps = journey.timestamps;
    const ages = timestamps?.length === channels.length
      ? timestamps.map((timestamp) => Math.max(0, (Date.now() - timestamp) / 3_600_000))
      : undefined;
    const weights = attributionWeights(channels.length, model, ages, halfLifeHours);
    totalConversions += 1;
    totalRevenue += values;
    const seen = new Set<string>();
    channels.forEach((channel, index) => {
      add(credit, channel, weights[index] ?? 0);
      add(revenue, channel, (weights[index] ?? 0) * values);
      if (!seen.has(channel)) {
        add(assists, channel, 1);
        seen.add(channel);
      }
    });
    const closer = channels[channels.length - 1];
    add(conversions, closer, 1);
  }

  return {
    credit,
    conversions,
    revenue,
    assists,
    totalConversions,
    totalRevenue,
  };
}

export interface FatigueSignal {
  slopePerDay: number;
  decayPercent: number;
  level: "none" | "low" | "medium" | "high";
  points: number;
}

/**
 * Detect creative fatigue from a measured rate series (oldest first).
 * Returns `none` when there are fewer than three observations.
 */
export function detectFatigue(values: number[]): FatigueSignal {
  const series = values.filter((value) => Number.isFinite(value) && value >= 0);
  if (series.length < 3) {
    return { slopePerDay: 0, decayPercent: 0, level: "none", points: series.length };
  }
  const n = series.length;
  const meanX = (n - 1) / 2;
  const meanY = series.reduce((sum, value) => sum + value, 0) / n;
  let numerator = 0;
  let denominator = 0;
  series.forEach((value, index) => {
    numerator += (index - meanX) * (value - meanY);
    denominator += (index - meanX) ** 2;
  });
  const slope = denominator > 0 ? numerator / denominator : 0;
  const peak = Math.max(...series.slice(0, Math.max(1, Math.floor(n / 2))));
  const last = series[n - 1];
  const decayPercent = peak > 0 ? Math.max(0, ((peak - last) / peak) * 100) : 0;
  const level =
    decayPercent >= 50
      ? "high"
      : decayPercent >= 25
        ? "medium"
        : decayPercent >= 10
          ? "low"
          : "none";
  return { slopePerDay: slope, decayPercent, level, points: n };
}

/**
 * Short-horizon forecast from measured points. Uses an exponentially
 * weighted mean and a normal interval; never claims certainty.
 */
export function forecastSeries(
  values: number[],
  horizon = 1,
  alpha = 0.4,
): { forecast: number; low: number; high: number; samples: number } | null {
  const series = values.filter((value) => Number.isFinite(value) && value >= 0);
  if (series.length === 0) return null;
  let level = series[0];
  for (let index = 1; index < series.length; index += 1) {
    level = alpha * series[index] + (1 - alpha) * level;
  }
  const mean =
    series.reduce((sum, value) => sum + value, 0) / (series.length || 1);
  const variance =
    series.length > 1
      ? series.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
        (series.length - 1 || 1)
      : 0;
  const error = Math.sqrt(variance) * Math.sqrt(Math.max(1, horizon));
  const forecast = Math.max(0, level);
  return {
    forecast,
    low: Math.max(0, forecast - Z_95 * error),
    high: forecast + Z_95 * error,
    samples: series.length,
  };
}

/** Inverse standard normal CDF (Acklam's approximation). */
export function inverseNormal(p: number): number {
  if (p <= 0) return Number.NEGATIVE_INFINITY;
  if (p >= 1) return Number.POSITIVE_INFINITY;
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.38357751867269e2, -3.066479806614716e1, 2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783,
  ];
  const d = [
    7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996,
    3.754408661907416,
  ];
  const low = 0.02425;
  const high = 1 - low;
  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (p > high) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
  );
}
