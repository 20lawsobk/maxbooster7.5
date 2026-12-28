/**
 * PDIM HTTP Redis Adapter
 *
 * Wraps the Pocket Dimension / Redis replacement server's HTTP exec endpoint
 * with a full ioredis-compatible interface. Any code that calls getRedisClient()
 * transparently receives this adapter when PDIM_HTTP_EXEC_URL is set.
 *
 * env vars consumed:
 *   PDIM_HTTP_EXEC_URL  — https://…/api/redis/instances/{id}/exec
 *   PDIM_BEARER_TOKEN   — Bearer auth token
 */

import { EventEmitter } from "events";
import os from "os";
import { logger } from "../logger.js";
import { loopbackUrl, runtimePorts } from "../config/ports.js";
import { execLuaViaPdim } from "./luaExecutor.js";
import { cbAllowRequest, cbRecordFailure as cbRecord503, cbRecordSuccess, cbHalfOpenFailed, cbForceClose, cbGetState } from "./pdimCircuitBreaker.js";
import { retryTransientStorageOperation } from "./transientStorageRetry.js";

function assertLocalPdimEndpoint(execUrl: string): void {
  let url: URL;
  try {
    url = new URL(execUrl);
  } catch {
    throw new Error("PDIM endpoint must be a valid local loopback URL");
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "::1"].includes(hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("PDIM only supports the canonical local loopback service");
  }
}

// ── Adaptive PDIM Rate Limiter (AIMD) ────────────────────────────────────────
// "Fluid like water: easy to contain but expands freely when userbase expands."
//
// Uses AIMD — the same Additive Increase / Multiplicative Decrease algorithm
// as TCP congestion control — applied to the inter-request gap:
//
//   Success  → gap -= STEP  (additive decrease: throughput ramps up gradually)
//   HTTP 429 → gap *= MULT  (multiplicative increase: immediate hard back-off)
//   Demand   → STEP × 3    (when callers are queued, ramp-up accelerates 3×)
//
// This makes the rate limiter self-tuning:
//   • At rest (1–2 callers): gap drifts toward floor — maximum efficiency
//   • Under load (many callers queued): gap falls 3× faster — serves demand
//   • After a 429: gap jumps to 2.5× — backs off faster than a single retry cycle
//   • Sustained 429s: gap compounds (500 → 1250 → 3125 → ...) up to CEIL
//   • After recovery: gap ramps smoothly back down to floor
//
// All PDIM HTTP requests, from every code path (direct calls, LuaExecutor
// redis.call(), BZPOPMIN polling), are serialized through this single chain.
// At most ONE request is in-flight at any time, with an adaptive gap between
// completions.  There is no static global concurrency cap — the chain itself
// guarantees sequential execution.

// ── Auto multiplier ───────────────────────────────────────────────────────────
// Target scale: 120 million long-term concurrent users.
//
// Max Booster deploys to VM Reserve and connects to PDIM via Redis-compatible
// URLs.  PDIM runs its own auto-scale cluster (effectively no cluster limit),
// so Max Booster transparently benefits from PDIM's cluster capacity without
// managing any workers itself.
//
// Two dimensions determine how many concurrent callers are hitting the PDIM
// chain from this side:
//
//   1. PDIM cluster workers  — PDIM cluster nodes serving this instance
//      (set via PDIM_CLUSTER_WORKERS; defaults to 1, grows as PDIM auto-scales)
//   2. CPU cores on the VM   — more cores → more concurrent microtask paths
//      competing for the shared HTTP chain simultaneously
//
// Formula:  autoMultiplier = clusterWorkers × ceil(cpuCores / 2)
//
//   VM Reserve, 8 cores,  1 PDIM worker :  1 × ceil(8/2)  =  1 × 4 = 4
//     → AIMD init=1ms, ZPOPMIN gap = 4 ms   (~250 polls/sec)
//   VM Reserve, 8 cores,  6 PDIM workers:  6 × 4 = 24
//     → AIMD init=1ms, ZPOPMIN gap = 24 ms  (~42 polls/sec per worker)
//   VM Reserve, 16 cores, 12 PDIM workers: 12 × 8 = 96
//     → AIMD init=1ms, ZPOPMIN gap = 96 ms  (~10 polls/sec per worker)
//
// PDIM is rated 120M req/s — no artificial floor.  Under load the AIMD gap
// self-tunes via demand/backoff steps.  At rest it drifts up gently (1ms/step)
// so the system stays quiet.  The multiplier gives per-worker jitter only.
//
const clusterWorkers = Math.max(
  1,
  parseInt(process.env.PDIM_CLUSTER_WORKERS ?? "1", 10),
);
const cpuCores = Math.max(1, os?.cpus().length);
const autoMultiplier = clusterWorkers * Math.max(1, Math.ceil(cpuCores / 2));

// ── AIMD parameters ──────────────────────────────────────────────────────────
//
// Worker-count-aware floor (defined before the logger so the logger can print it).
//
// Root cause of sustained 429 floods in production:
//   In a multi-worker deployment (e.g. PDIM_CLUSTER_WORKERS=13) each Node?.js
//   cluster worker has its own AIMD state.  A floor of 1ms means each worker
//   eventually ramps back down to 1ms after backing off.  With 13 workers all
//   at 1ms simultaneously the combined rate = 13,000 req/s — far above PDIM's
//   per-instance limit (~250–500 req/s), causing relentless 429 cycling.
//
// Fix: floor = clusterWorkers × BASE_MS so that combined steady-state rate
//   ≈ 1000/BASE req/s regardless of how many workers are running.
//
// BASE was 4ms (combined 250 req/s) but production 429 storms continued: prod
// logs showed waves of `gap→102-148ms` and `gap→102-319ms` 429s where the
// pre-multiplier gap was ~50ms — i.e. workers were sitting AT the 52ms floor
// when PDIM rejected them.  Empirical evidence: PDIM's real per-instance
// limit is BELOW the 250 req/s the 4ms base produced, ESPECIALLY now that the
// script-chain split makes direct and script chains run concurrently per
// worker (shared 429 throttle via _rateLimitedUntil only engages AFTER a 429,
// not as a budget ceiling).
//
// BASE=10ms (combined ~100 req/s) overcorrected: prod chain depth grew to
// 29,000+ callers because steady-state arrival rate exceeded the throttled
// drain rate, sessions timed out, login broke.  BASE=4ms (combined ~250) had
// the opposite problem — burst 429s — but kept up with steady-state.
//
// Middle ground: BASE=6ms → ~167 combined req/s for the direct chain.
//   Dev (1 worker):     floor = 6ms  — negligible latency.
//   Prod (13 workers):  floor = 78ms each → ~167 req/s combined direct.
//   Margin: ~30% below the empirical 429 trigger, ~70% above the starved-drain
//   threshold where chain depth grew unbounded.
//
// CEIL: 2000ms — ceiling after sustained 429 cascade.
// INIT: 1ms    — still start at minimum; AIMD+jitter ramp up naturally.
//
// Scripts (BullMQ Lua redis?.call()s) use the _enqueueScriptExec fast-lane
// (10ms gap, dedicated chain) and are NOT subject to this floor.  Their
// throughput is bounded indirectly: any 429 they receive raises
// _rateLimitedUntil which BOTH chains honour on the next call.
//
// 2026-12-28: all of the above was measured against a shared storage service on
// the internet. The only storage this client accepts today is the one on this
// machine (assertLocalPdimEndpoint above), which has no rate limit. A pause after every
// call capped the whole app at about 1,000 calls a second, so there is none.
// A 429 answer still makes the gap grow, as before.
const _PDIM_GAP_FLOOR_BASE_MS = 0;
const _PDIM_GAP_FLOOR_WORKER_MIN = clusterWorkers * _PDIM_GAP_FLOOR_BASE_MS;
let _PDIM_GAP_FLOOR_MS = _PDIM_GAP_FLOOR_WORKER_MIN;
const _PDIM_GAP_CEIL_MS = 2_000;
const _PDIM_GAP_INIT_MS = 0; // no pause until the storage asks for one
// 2.5× matches the research-backed AIMD recommendation: aggressive multiplicative
// decrease so the ceiling is reached in ~9 consecutive 429s instead of ~60.
// With 1.5× the gap grows: 1ms→1.5→2.25→…→2000ms (60 steps).
// With 2.5×: 1ms→2.5→6.25→15.6→39→97→244→610→1525→ceil (9 steps).
// Recovery is still smooth: additive increase on success (1-100ms step).
const _PDIM_MULT_429 = 2.5;

logger.info(
  `[PDIM] Auto multiplier: ${autoMultiplier} ` +
    `(clusterWorkers=${clusterWorkers} × ceil(cpuCores=${cpuCores}/2)=` +
    `${Math.max(1, Math.ceil(cpuCores / 2))}) — ` +
    `gap floor=${_PDIM_GAP_FLOOR_MS}ms, ` +
    `ZPOPMIN gap=${Math.max(1, autoMultiplier)}ms`,
);

/** Permanently raise the PDIM gap floor — called by PermanentFixRegistry on startup
 *  and after each escalation.  Floor can only move upward (min = worker-count-scaled
 *  minimum, max 2 000 ms) so external callers can never accidentally lower the floor
 *  below the safe per-worker minimum derived from clusterWorkers.
 *  Applies only to direct PDIM calls; BullMQ Lua scripts use the 10ms fast-lane. */
export function setPdimGapFloor(ms: number): void {
  // Never allow floor to drop below the worker-count-aware minimum.
  _PDIM_GAP_FLOOR_MS = Math.max(
    _PDIM_GAP_FLOOR_WORKER_MIN,
    Math.min(2_000, Math.round(ms)),
  );
  // If the live gap is below the new floor, snap it up immediately so the change
  // takes effect on the very next enqueued request without waiting for AIMD.
  if (_pdimGapMs < _PDIM_GAP_FLOOR_MS) _pdimGapMs = _PDIM_GAP_FLOOR_MS;
}

export function getPdimGapFloor(): number {
  return _PDIM_GAP_FLOOR_MS;
}

// ── AIMD state (module-level, shared across all PdimRedisClient instances) ───
//
// Per-process startup desynchronization.
// Production autoscale runs 10–15 worker processes that all start at approximately
// the same time.  Without jitter every process fires PDIM requests in lockstep:
// they back off together after a 429, wait the same duration, and retry together —
// a thundering herd that repeats indefinitely regardless of the AIMD ceiling.
//
// Fix: initialise each process's gap with a random offset in [0, JITTER_INIT_MS).
// Workers drift apart within the first AIMD cycle and never re-synchronise because
// each subsequent 429 backoff also adds a random fraction (see _pdimAdapt429).
// In single-worker dev there is no thundering herd risk — jitter only matters
// when multiple workers start simultaneously.  Start dev at the minimum gap so
// the first ~40s of passive decay aren't wasted recovering from a jitter spike.
const _PDIM_JITTER_INIT_MS = clusterWorkers <= 1 ? 0 : 1_500;
let _pdimGapMs =
  _PDIM_GAP_INIT_MS + Math.floor(Math.random() * _PDIM_JITTER_INIT_MS);
let _pdimQueueDepth = 0; // callers waiting in the chain (not yet executing)

// ── Parallel direct-call lanes ───────────────────────────────────────────────
// Previously a single _pdimGlobalChain serialized every direct PDIM call in this
// process.  At RTT≈80ms + AIMD gap, single-lane throughput is ~11 ops/sec.  Under
// sustained background load (audit pump, presence, session writes, multiple
// autonomous schedulers) arrivals exceed that, the chain saturates, and the
// fast-fail boundary (417 callers at gap=6ms) becomes the steady-state depth —
// every new direct caller fast-fails to PG/in-memory fallback.
//
// PDIM handles concurrent connections; the script chain already runs in parallel
// with the direct chain (see _pdimScriptChain).  Splitting direct calls across N
// parallel lanes multiplies throughput by N while preserving AIMD correctness:
//   • _pdimGapMs, _rateLimitedUntil, _pdimAdaptSuccess/429 are all global; every
//     lane reads the same gap and honours the same rate-limit deadline.
//   • Per-lane gap still enforces spacing within a lane; N lanes × (1/(RTT+gap))
//     is the new combined throughput per worker.
//   • Combined cluster-wide rate stays within PDIM's per-instance limit because
//     the worker-count-aware floor (_PDIM_GAP_FLOOR_WORKER_MIN) already scales
//     with worker count.  Dev: 4 lanes × 1 worker × 1000/(4+80) ≈ 47 req/s.
//     Prod: 2 lanes × 13 workers × 1000/(52+80) ≈ 197 req/s combined.
//
// Dev uses 8 lanes (increased from 4) because dev background load (BullMQ workers,
// session store, audit pump, presence, HyperLearning, PlatformAutoFixer) generates
// 200-210 direct callers simultaneously at startup.  With 4 lanes and cap=48ms
// the estimate is 204/4×48=2448ms — within 52ms of the fast-fail threshold and
// occasionally over with bursts to 209.  8 lanes halves the per-lane depth:
// 209/8×48=1254ms — well clear of the 2500ms threshold with full burst headroom.
// Prod uses 2 lanes/worker to stay modest per-worker.
const _PDIM_DIRECT_LANES = 32;
/** More waiting callers than this are told at once to use their fallback. */
const _PDIM_MOST_WAITING = 5_000;
const _pdimDirectChains: Promise<unknown>[] = Array.from(
  { length: _PDIM_DIRECT_LANES },
  () => Promise.resolve(),
);
let _pdimDirectLaneRR = 0; // round-robin index into _pdimDirectChains
// Dedicated chain for LuaExecutor script redis.call()s — kept separate from the
// AIMD direct-call chain so that script Workers are NEVER blocked behind hundreds
// of direct callers waiting on the 2000ms AIMD gap.  429 protection is still
// enforced because _rateLimitedUntil is checked inside every exec() invocation
// (inside fn()) before the HTTP request is sent.  Both chains can fire one request
// concurrently, which is fine — PDIM handles concurrent connections.
let _pdimScriptChain: Promise<unknown> = Promise.resolve();

// ── Per-category queue depth tracking ────────────────────────────────────────
// Direct calls (sessions, cache, rate-limiting) and script fast-lane calls
// share the same global chain but use very different gaps (AIMD gap vs 10ms).
// Tracking them separately lets _enqueueExec estimate the real wait time for
// a new user-facing call and fast-fail when that wait would exceed the threshold.
let _directQueueDepth = 0; // non-script callers currently in the chain
let _scriptQueueDepth = 0; // LuaExecutor redis.call() callers in the chain

// Maximum estimated queue wait before a direct (user-facing) call is fast-failed.
//
// Previously set to MAX_SAFE_INTEGER (fast-fail disabled) on the theory that
// the chain never stalls.  Production proved otherwise: when PDIM throughput
// gets throttled (raised gap floor, sustained 429 backoff, or PDIM-side
// slowdown) the chain depth can grow to 29,000+ callers in minutes.  Session
// fetches that get stuck in that queue time out and login breaks — even though
// the PG fallback path would have returned in <50ms had it been allowed to run.
//
// 2500ms picked so that:
//   • Session fetches fast-fail to PG well before the 5s session probe timeout
//     and well before any user-facing request times out.
//   • Normal-load wait stays comfortably below: at floor=78ms (prod), even a
//     ~30-deep chain (typical busy moment) waits 2340ms — still allowed.
//   • Pathological backups (thousands queued) fail fast so callers with
//     fallbacks (PG-backed session store, in-memory cache) actually USE them.
const _MAX_DIRECT_WAIT_MS = 2_500;

// Log fast-fail events at most once every 5s to avoid flooding the log.
let _fastFailLoggedAt = 0;

/** On each successful PDIM response: shrink the gap proportionally to demand.
 *
 * The step is queue-depth-proportional — "fluid" expansion:
 *   idle  (0–1) : 1 ms  — gap barely moves; conserves PDIM quota at rest
 *   light (2–4) : 5 ms  — gentle ramp for background/internal traffic
 *   busy  (5–9) : 12 ms — moderate ramp for real user sessions
 *   peak  (10+) : 15 ms — conservative ramp; avoids 429-sawtooth overshoot
 *
 * Why the peak step was reduced from 100ms → 15ms:
 *   At queue depth ≥10, a 100ms/success step drops the gap from the 2000ms
 *   ceiling to the 1ms floor in only ~20 requests.  PDIM then returns 429,
 *   the gap jumps back to 2.5ms, and the same 20-request collapse repeats
 *   indefinitely — a 429/sawtooth cycle with no stable equilibrium.
 *   At 15ms/success, the descent from 2000ms takes ~133 requests (~27s at
 *   200ms PDIM RTT), giving PDIM time to signal its true ceiling through a
 *   429 before the floor is reached.
 *
 * The real operational floor is set by PDIM's own 429 responses via
 * _pdimAdapt429() — not by the constant _PDIM_GAP_FLOOR_MS.
 */
function _pdimAdaptSuccess(): void {
  const q = _pdimQueueDepth;
  const step = q >= 10 ? 15 : q >= 5 ? 12 : q >= 2 ? 5 : 1;
  _pdimGapMs = Math.max(_PDIM_GAP_FLOOR_MS, _pdimGapMs - step);
}

/** On each 429 response: multiply the gap (back off hard) and return new gap
 *  so exec() can set the static rate-limit deadline to the same value.
 *
 *  Jitter rationale: without jitter, all autoscale workers that backed off to
 *  the same ceiling (2000ms) will all retry at exactly the same wall-clock time,
 *  re-triggering a synchronized 429 storm.  Adding ±25% random noise to each
 *  backoff step ensures processes drift apart within 2–3 cycles and stay apart. */
function _pdimAdapt429(): number {
  const jitter = 0.75 + Math.random() * 0.5; // uniform [0.75, 1.25]
  _pdimGapMs = Math.min(
    _PDIM_GAP_CEIL_MS,
    Math.max(_pdimGapMs, 4) * _PDIM_MULT_429 * jitter,
  );
  _last429At = Date?.now();
  return _pdimGapMs;
}

/**
 * On a PDIM timeout (AbortSignal timeout — NOT a 429 rate-limit response):
 * apply mild backpressure by bumping the gap by 1 floor-unit, but do NOT
 * set _last429At.  Timeouts mean PDIM is busy/slow; they are NOT rate-limit
 * signals.  The old behaviour of calling _pdimAdapt429() on every timeout
 * was setting _last429At every ~5 seconds, which permanently blocked the
 * passive-decay timer (which requires 5s of 429-quiet to run).  Result: gap
 * pinned at 2000ms ceiling forever, session store unreachable, auth broken.
 */
function _pdimAdaptTimeout(): void {
  // Nudge the gap up very slightly — just enough to acknowledge backpressure
  // without permanently disabling passive decay.  The passive timer (0.8×
  // every 2s, 5s quiet guard) will pull it back to floor within ~30s as long
  // as no real 429s are arriving.
  _pdimGapMs = Math.min(_PDIM_GAP_CEIL_MS, _pdimGapMs + Math.max(1, _PDIM_GAP_FLOOR_MS));
  // _last429At is intentionally NOT updated here.
}

/** Wall-clock timestamp of the most recent 429.  Unlike
 *  PdimRedisClient?._rateLimitedUntil (a deadline that gets cleared to 0 on the
 *  next success), this is monotonic and only ever advances on a fresh 429 —
 *  so the passive decay timer can use it as an exact "no 429 in last N ms"
 *  signal.  0 means no 429 has ever been observed in this process. */
let _last429At = 0;

/** Passive geometric decay — runs on a timer, independent of traffic.
 *
 *  Without this, a single 429 burst can pin _pdimGapMs near _PDIM_GAP_CEIL_MS
 *  (2000ms) for many minutes.  Production evidence: a startup-burst 429 at
 *  17:05:39 pushed gap to ~2000ms on multiple workers; 3+ minutes later
 *  workers were still at gap≈1700ms.  Why so slow?
 *
 *  - _pdimAdaptSuccess() step depends on _pdimQueueDepth.  At depth < 2 it
 *    decays only 1ms per successful call.
 *  - When the fast-fail path is active (chain wait > 2500ms), most callers
 *    fall back to PG/in-memory and never enter the chain — so they produce
 *    no success events to drive decay.  Vicious cycle: high gap → fast-fail
 *    → no successes → gap stays high.
 *
 *  Fix: a 2s timer that geometrically pulls gap toward floor whenever no 429
 *  has been observed in the last QUIET_MS window.  PDIM is provably healthy
 *  during such a quiet window, so the elevated gap is over-conservative
 *  regardless of queue depth.
 *
 *  Earlier version gated additionally on `totalDepth < 2` — production
 *  proved that gate wrong: it conflated "load" with "PDIM pressure".  Real
 *  prod fast-fail incidents (deployment logs, May 28) showed pids 221/260/
 *  299/338 each with direct depths of 3–10 callers AND gaps stuck at
 *  500–1900ms for many minutes.  The depth gate blocked passive decay, the
 *  fast-fail prevented new chain entries from generating successes, and the
 *  additive decay (1ms/success at q<2) was effectively zero — gap stayed
 *  pinned far above the floor for the full duration of the incident.
 *
 *  The no-sawtooth invariant is preserved by the 429-recency check alone:
 *  under sustained PDIM pressure 429s keep arriving, _last429At stays
 *  recent, and passive decay defers to additive.  Without recent 429s, the
 *  gap is over-paced by definition. */
const _PASSIVE_DECAY_INTERVAL_MS = 2_000;
const _PASSIVE_DECAY_FACTOR = 0.8;
const _PASSIVE_DECAY_IDLE_QUIET_MS = 5_000;
setInterval(() => {
  if (_pdimGapMs <= _PDIM_GAP_FLOOR_MS) return;
  // Use _last429At (monotonic, only updated on actual 429) rather than
  // _rateLimitedUntil (a deadline that gets cleared to 0 on next success).
  // The latter would let a single success unmask a still-active cascade.
  // `_last429At === 0` means no 429 has ever been observed in this process —
  // treat as "infinitely quiet" so decay still drains startup-jitter init.
  if (_last429At > 0 && Date?.now() - _last429At < _PASSIVE_DECAY_IDLE_QUIET_MS)
    return;
  _pdimGapMs = Math.max(
    _PDIM_GAP_FLOOR_MS,
    Math.floor(_pdimGapMs * _PASSIVE_DECAY_FACTOR),
  );
}, _PASSIVE_DECAY_INTERVAL_MS).unref();

/** Expose live state for diagnostics (ChainFixer, health endpoints). */
export function getPdimAdaptiveGapMs(): number {
  return _pdimGapMs;
}
export function getPdimQueueDepth(): number {
  return _pdimQueueDepth;
}
export function getPdimDirectQueueDepth(): number {
  return _directQueueDepth;
}
export function getPdimScriptQueueDepth(): number {
  return _scriptQueueDepth;
}

/** Allow PlatformAutoFixer to temporarily raise the polling gap under PDIM pressure. */
export function setPdimAdaptiveGap(ms: number): void {
  _pdimGapMs = Math.max(_PDIM_GAP_FLOOR_MS, Math.min(_PDIM_GAP_CEIL_MS, ms));
}

function _enqueueExec(fn: () => Promise<unknown>): Promise<unknown> {
  // ── Fast-fail: protect user-facing callers from unbounded queue waits ────────
  // Estimate how long a new direct caller would wait behind existing queue.
  // Work parallelizes across _PDIM_DIRECT_LANES (round-robin), so a new arrival
  // joins the shortest lane — average per-lane depth is _directQueueDepth/lanes:
  //   per-lane direct wait  = (directDepth / lanes) × AIMD gap
  //   script fast-lane wait = scriptDepth × 10ms  (independent chain)
  // When the combined estimate exceeds _MAX_DIRECT_WAIT_MS, reject immediately
  // so callers with fallbacks (PG-backed sessions, in-memory caches) use them.
  //
  // Gap cap rationale: after a 429 burst, AIMD pushes _pdimGapMs to the 2000ms
  // ceiling. At that ceiling, even 3 callers across 2 lanes exceeds 2500ms
  // (3/2 × 2000 = 3000ms), causing fast-fail on virtually every new caller.
  // This is a vicious cycle: fast-fail prevents success events that drive
  // additive decay, so passive geometric decay (0.8× every 2s, ~30s to floor)
  // becomes the only recovery mechanism — but new callers are rejected the
  // whole time, making PDIM appear completely unavailable during recovery.
  //
  // Fix: cap the gap used for estimation at floor×8. Passive decay brings the
  // real gap down to floor within ~30s regardless, so floor×8 is a conservative
  // upper bound on the actual wait a queued caller will experience.  At prod
  // floor=78ms: cap=624ms, max queue before fast-fail = 8 callers across 2
  // lanes (8/2×624=2496ms < 2500ms).  At normal operation (gap≤floor) there is
  // no change — the cap has no effect.  Callers that ARE queued during recovery
  // wait less than the estimate because the gap is actively falling.
  const gapForFastFail = Math.min(_pdimGapMs, _PDIM_GAP_FLOOR_MS * 8);
  const perLaneDirectWaitMs =
    (_directQueueDepth / _PDIM_DIRECT_LANES) * gapForFastFail;
  const estimatedWaitMs = perLaneDirectWaitMs + _scriptQueueDepth * _SCRIPT_CALL_GAP_MS;
  if (estimatedWaitMs > _MAX_DIRECT_WAIT_MS || _directQueueDepth >= _PDIM_MOST_WAITING) {
    const now = Date?.now();
    if (now - _fastFailLoggedAt > 5_000) {
      _fastFailLoggedAt = now;
      logger.warn(
        `[PDIM] Direct-call fast-fail — est. queue wait ${Math.round(estimatedWaitMs)}ms ` +
          `(${_directQueueDepth} direct / ${_PDIM_DIRECT_LANES} lanes × ${gapForFastFail}ms capped [live=${_pdimGapMs}ms] + ` +
          `${_scriptQueueDepth} script × 10ms) > ${_MAX_DIRECT_WAIT_MS}ms threshold; ` +
          `caller falls back to PG/in-memory`,
      );
    }
    return Promise?.reject(
      new Error(
        `[PDIM] Chain congested — est. wait ${Math.round(estimatedWaitMs)}ms exceeds ${_MAX_DIRECT_WAIT_MS}ms; use fallback`,
      ),
    );
  }

  _directQueueDepth++;
  _pdimQueueDepth++;
  // Round-robin lane assignment — each enqueue picks the next lane.  Skewed
  // mixes of slow/fast calls (e?.g. one lane stalled on a 429 backoff) still get
  // balanced over time because the RR counter advances regardless of lane state.
  const laneIdx = _pdimDirectLaneRR++ % _PDIM_DIRECT_LANES;
  if (_pdimDirectLaneRR >= 1_000_000) _pdimDirectLaneRR = 0; // prevent integer drift
  const next = _pdimDirectChains[laneIdx]
    .then(async () => {
      _directQueueDepth = Math.max(0, _directQueueDepth - 1);
      _pdimQueueDepth = Math.max(0, _pdimQueueDepth - 1);
      const result = await fn();
      // Adaptive gap fires AFTER the request completes — next caller in THIS lane
      // must wait this long before it starts.  Gap is read at completion time so
      // it reflects any 429-driven adjustment made by the just-completed request.
      // (Other lanes' callers are paced by the same global _pdimGapMs.)
      if (_pdimGapMs > 0) await new Promise((r) => setTimeout(r, _pdimGapMs));
      return result;
    })
    .catch(async (err: unknown) => {
      _directQueueDepth = Math.max(0, _directQueueDepth - 1);
      _pdimQueueDepth = Math.max(0, _pdimQueueDepth - 1);
      // Enforce gap on error too — including 429.  _pdimGapMs has already been
      // updated by _pdimAdapt429() inside exec() before the throw reaches here,
      // so subsequent callers naturally wait the new (larger) gap.
      if (_pdimGapMs > 0) await new Promise((r) => setTimeout(r, _pdimGapMs));
      throw err;
    });
  // Suppress unhandled rejection on the lane tail — each caller handles its own.
  _pdimDirectChains[laneIdx] = next.catch(() => {});
  return next;
}

/**
 * Long-lived blocking commands must not occupy a normal direct-command lane.
 * Producers and Lua callbacks need that lane to mutate the queue and wake them.
 */
function _enqueueBlockingExec<T>(fn: () => Promise<T>): Promise<T> {
  return Promise.resolve().then(fn);
}

// ── Script fast-lane ──────────────────────────────────────────────────────────
// LuaExecutor redis.call()s are already serialized by Atomics.wait() inside the
// Worker thread — each call blocks the Worker until the main thread signals,
// guaranteeing that no two redis.call()s from the same script can overlap.
//
// Using the full AIMD gap (2000ms ceiling) for every redis.call() inside a
// BullMQ script means:
//   35 calls × 2000ms gap = 70s dead-wait — Workers time out at 60s.
//
// Root cause of "redis.call timed out after 60s — PDIM chain congested":
//   At startup, 780+ direct callers are queued in _pdimGlobalChain with the
//   PermanentFixer-restored 2000ms gap.  If scripts share that chain they must
//   wait behind all 780 callers: 780 × (200ms RTT + 2000ms) ≈ 28 minutes.
//   Workers time out at 60s, long before their turn arrives.
//
// Fix: scripts use a DEDICATED _pdimScriptChain that runs independently of the
//   direct-call chain.  Workers never queue behind session-store or cache calls.
//   429 protection is preserved because _rateLimitedUntil is checked inside
//   every exec() call (inside fn()) before the HTTP request is dispatched.
//   Both chains can fire one request concurrently — PDIM handles that fine.
//
// Throughput: 35 calls × (PDIM RTT ≈ 200ms + 10ms gap) = ~7.35s per script.
// On this machine's own storage no pause is needed; see _PDIM_GAP_FLOOR_BASE_MS.
const _SCRIPT_CALL_GAP_MS = 0;

function _enqueueScriptExec(fn: () => Promise<unknown>): Promise<unknown> {
  // Track both shared and per-category depth so:
  //   • ChainFixer saturation checks remain accurate (script calls count as load)
  //   • _enqueueExec fast-fail calculation uses accurate script count (10ms gap
  //     each, not AIMD gap) so it does not over-estimate the wait time
  _scriptQueueDepth++;
  _pdimQueueDepth++;
  const next = _pdimScriptChain
    .then(async () => {
      _scriptQueueDepth = Math.max(0, _scriptQueueDepth - 1);
      _pdimQueueDepth = Math.max(0, _pdimQueueDepth - 1);
      return await fn();
    })
    .catch(async (err: unknown) => {
      _scriptQueueDepth = Math.max(0, _scriptQueueDepth - 1);
      _pdimQueueDepth = Math.max(0, _pdimQueueDepth - 1);
      throw err;
    });
  _pdimScriptChain = next.catch(() => {});
  return next;
}

// ── Exec error log deduplication ─────────────────────────────────────────────
// When PDIM is completely down (e.g. 502 on every call), each exec() logs a
// WARN before the circuit opens.  With 5 failures required before the circuit
// opens and multiple BullMQ workers polling, this produces a burst of identical
// WARNs every time the circuit is force-closed and resets.
//
// Deduplication rules:
//   • First occurrence of a status code: always logged.
//   • Same status code as last logged: suppressed if within DEDUP_WINDOW_MS.
//   • Different status code: always logged (indicates a new condition).
//   • After DEDUP_WINDOW_MS silence, the next occurrence is logged again.
//
// 429 dedup — a burst of simultaneous 429s (e.g. diffusion gateway + main app
// both hitting PDIM at once) can produce 8+ identical warn lines within 700ms.
// Deduplicate within a 2s burst window: log the first occurrence immediately,
// suppress the rest, then flush a "+ N suppressed" summary on the next 429
// that arrives after the window has elapsed or when a non-429 is logged.
// The gap value in each 429 is slightly different (AIMD multiplies it) but the
// actionable signal is "429 received, gap is now X" — the final gap is what
// matters, not the intermediate values during a burst.
const _429_DEDUP_MS = 2_000; // burst window (ms)
let _last429LoggedAt = 0;
let _suppressed429Count = 0;

const _EXEC_DEDUP_WINDOW_MS = 30_000; // 30 s (for 5xx / 3xx errors)
let _lastExecErrorStatus = -1;
let _lastExecErrorLoggedAt = 0;
let _suppressedExecErrors = 0;

function _logExecError(cmd: unknown, status: number, msg: string): void {
  const now = Date.now();
  const withinWindow = now - _lastExecErrorLoggedAt < _EXEC_DEDUP_WINDOW_MS;
  if (withinWindow && status === _lastExecErrorStatus) {
    // Suppress — same error within window.  Periodically emit a summary.
    _suppressedExecErrors++;
    if (_suppressedExecErrors % 20 === 0) {
      logger.warn(
        `[PDIM] exec error [${String(cmd)}]: HTTP ${status} suppressed ×${_suppressedExecErrors} ` +
          `(same error within ${_EXEC_DEDUP_WINDOW_MS / 1000}s window)`,
      );
    }
    return;
  }
  if (_suppressedExecErrors > 0) {
    logger.warn(
      `[PDIM] exec error [${String(cmd)}]: ${msg} ` +
        `(+ ${_suppressedExecErrors} suppressed identical errors)`,
    );
    _suppressedExecErrors = 0;
  } else {
    logger.warn(`[PDIM] exec error [${String(cmd)}]: ${msg}`);
  }
  _lastExecErrorStatus = status;
  _lastExecErrorLoggedAt = now;
}

// ── Network/timeout error dedup (separate from HTTP-status dedup above) ───────
// Timeout and AbortErrors flood when PDIM is overwhelmed: hundreds of queued
// callers each receive a 4 s abort in rapid succession.  Log the first one,
// suppress the rest within the window, then emit a summary count.
const _NET_ERROR_DEDUP_MS = 10_000; // 10 s burst window
let _lastNetErrorMsg = "";
let _lastNetErrorLoggedAt = 0;
let _suppressedNetErrors = 0;

function _logNetworkError(cmd: unknown, msg: string): void {
  const now = Date.now();
  const sameMsg = msg === _lastNetErrorMsg;
  const withinWindow = now - _lastNetErrorLoggedAt < _NET_ERROR_DEDUP_MS;
  if (sameMsg && withinWindow) {
    _suppressedNetErrors++;
    // Emit a periodic summary so the operator knows the burst is ongoing.
    if (_suppressedNetErrors % 50 === 0) {
      logger.warn(
        `[PDIM] exec error [${String(cmd)}]: ${msg} — suppressed ×${_suppressedNetErrors} in last ${_NET_ERROR_DEDUP_MS / 1000}s`,
      );
    }
    return;
  }
  // New message or window elapsed — flush summary then log fresh.
  if (_suppressedNetErrors > 0) {
    logger.warn(
      `[PDIM] exec error [${String(cmd)}]: ${_lastNetErrorMsg} ` +
        `(+ ${_suppressedNetErrors} suppressed in last ${_NET_ERROR_DEDUP_MS / 1000}s)`,
    );
    _suppressedNetErrors = 0;
  } else {
    logger.warn(`[PDIM] exec error [${String(cmd)}]: ${msg}`);
  }
  _lastNetErrorMsg = msg;
  _lastNetErrorLoggedAt = now;
}

// ── L1 in-process read-through cache ─────────────────────────────────────────
// Serves GET / HGET results from memory when PDIM is unavailable.
// This keeps sessions alive and rate-limit state readable through brief PDIM
// outages, eliminating the per-request [SessionStore] WARN flood.
//
// Eviction: insertion-order LRU, capped at L1_MAX_ENTRIES.
// TTL:      hard per-entry cap of L1_TTL_MS (5 min) — stale data is never served
//           beyond this window regardless of PDIM outage duration.
// Writes:   SET / SETEX / SETNX update L1 on success so subsequent reads are
//           served without a PDIM round-trip while PDIM is up.
// Deletes:  DEL evicts the key on success so logouts are reflected immediately.
// HGET:     cached under a compound key (redisKey + NUL + field).
const L1_MAX_ENTRIES = 2_000;
const L1_TTL_MS = 5 * 60 * 1_000; // 5 minutes

interface _L1Entry {
  value: string | null;
  expiresAt: number;
}
const _l1: Map<string, _L1Entry> = new Map();

function _l1Read(key: string): string | null | undefined {
  const e = _l1.get(key);
  if (!e) return undefined;
  if (Date.now() > e.expiresAt) {
    _l1.delete(key);
    return undefined;
  }
  // LRU promotion — move to tail so the oldest entries are at the front.
  _l1.delete(key);
  _l1.set(key, e);
  return e.value; // may legitimately be null ("key exists but empty")
}

/**
 * Stored files keep their own index. Answering from memory during an outage
 * could show an old index, or none, and the next save would then drop files.
 * Long values would fill the memory of the app.
 */
const L1_MAX_VALUE_LENGTH = 64 * 1024;
const _l1Allowed = (key: string): boolean => !key.startsWith("pdim:");

function _l1Write(key: string, value: string | null): void {
  if (!_l1Allowed(key) || (value?.length ?? 0) > L1_MAX_VALUE_LENGTH) {
    _l1.delete(key);
    return;
  }
  if (_l1.size >= L1_MAX_ENTRIES && !_l1.has(key)) {
    // Evict the oldest (insertion-order head) entry.
    const oldest = _l1.keys().next().value;
    if (oldest !== undefined) _l1.delete(oldest);
  }
  _l1.set(key, { value, expiresAt: Date.now() + L1_TTL_MS });
}

function _l1Evict(...keys: string[]): void {
  for (const k of keys) _l1.delete(k);
}

/**
 * Normalize wasmoon Lua table results to proper JavaScript values.
 *
 * Problem: BullMQ Lua scripts return Lua tables (e.g. a list of stalled job IDs).
 * wasmoon translates Lua arrays to JS objects with 1-indexed numeric keys:
 *   Lua: {"id1", "id2"}  →  JS: { 1: "id1", 2: "id2" }
 *
 * This breaks callers like BullMQ that expect a proper JS array and call .forEach()
 * on the result (TypeError: stalled.forEach is not a function).
 *
 * Normalization rules:
 *   • null / undefined / primitives / real JS arrays → returned as-is
 *   • Empty plain object {} → converted to [] (Lua empty table ≡ empty array)
 *   • Object with all-numeric consecutive keys starting at 1 → converted to JS array
 *     (recursively normalizing each element)
 *   • Everything else (mixed/string-keyed objects) → object with recursively
 *     normalized values (preserves hashes / maps returned by Lua scripts)
 */
function _normalizeLuaResult(val: unknown): unknown {
  if (val === null || val === undefined) return val;
  if (Array.isArray(val)) return val.map(_normalizeLuaResult);
  if (typeof val !== "object") return val;

  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return [];

  const numKeys = keys.map((k) => parseInt(k, 10));
  const allNumeric = numKeys.every((n) => !isNaN(n) && n > 0);
  if (allNumeric) {
    const sorted = [...numKeys].sort((a, b) => a - b);
    const isConsecutive =
      sorted[0] === 1 && sorted[sorted.length - 1] === sorted.length;
    if (isConsecutive) {
      return sorted.map((k) => _normalizeLuaResult(obj[k] ?? obj[String(k)]));
    }
  }

  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = _normalizeLuaResult(obj[k]);
  return out;
}

/**
 * ioredis-style chainable pipeline/transaction builder.
 * pipeline() flushes commands sequentially; multi() sends one atomic owner
 * transaction and returns ioredis-compatible [error, result] tuples.
 */
interface Pipeline {
  get(k: string): Pipeline;
  set(k: string, v: string, ...a: unknown[]): Pipeline;
  setex(k: string, s: number, v: string): Pipeline;
  del(...k: string[]): Pipeline;
  expire(k: string, s: number): Pipeline;
  pexpire(k: string, ms: number): Pipeline;
  incr(k: string): Pipeline;
  incrby(k: string, n: number): Pipeline;
  decr(k: string): Pipeline;
  decrby(k: string, n: number): Pipeline;
  hset(k: string, ...a: unknown[]): Pipeline;
  hget(k: string, f: string): Pipeline;
  hdel(k: string, ...f: string[]): Pipeline;
  hgetall(k: string): Pipeline;
  sadd(k: string, ...m: unknown[]): Pipeline;
  srem(k: string, ...m: unknown[]): Pipeline;
  zadd(k: string, ...a: unknown[]): Pipeline;
  zrem(k: string, ...m: unknown[]): Pipeline;
  lpush(k: string, ...v: unknown[]): Pipeline;
  rpush(k: string, ...v: unknown[]): Pipeline;
  exec(): Promise<unknown[]>;
}

type PdimPubSubCallback = (error: Error | null, count: number) => void;

type PdimReadinessContext = {
  promise: Promise<void> | null;
  controller: AbortController | null;
  ready: boolean;
  waiters: number;
};

const PDIM_QUEUE_READY_TIMEOUT_MS = 180_000;
const PDIM_QUEUE_READY_RETRY_MS = 1_000;

function isTransientPdimReadinessError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;
  if (error instanceof TypeError && /fetch failed|failed to fetch/i.test(error.message)) {
    return true;
  }
  return /PDIM HTTP (?:3\d\d|429|5\d\d)|circuit open|ECONN(?:RESET|REFUSED)|EHOSTUNREACH|ETIMEDOUT/i
    .test(error.message);
}

async function probePdimQueueReadiness(
  execUrl: string,
  bearerToken: string,
  signal: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + PDIM_QUEUE_READY_TIMEOUT_MS;
  let attempts = 0;
  let consecutiveSuccesses = 0;
  let lastError: unknown;

  while (Date.now() < deadline) {
    attempts++;
    try {
      const response = await fetch(execUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
        },
        body: JSON.stringify({ cmd: "PING", args: [] }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
        redirect: "manual",
      });

      if (!response.ok) {
        const error = new Error(`PDIM readiness returned HTTP ${response.status}`);
        if (!isTransientPdimReadinessError(error)) throw error;
        lastError = error;
        consecutiveSuccesses = 0;
      } else {
        const result: unknown = await response.json();
        const pingResult =
          result && typeof result === "object" && "result" in result
            ? (result as { result: unknown }).result
            : result;
        if (pingResult !== "PONG") {
          throw new Error("PDIM readiness returned an invalid PING response");
        }
        consecutiveSuccesses++;
        if (consecutiveSuccesses >= 2) {
          logger.info(
            `[PDIM] Queue readiness confirmed by ${attempts} probes; BullMQ connections may start`,
          );
          return;
        }
      }
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? error;
      if (!isTransientPdimReadinessError(error)) throw error;
      lastError = error;
      consecutiveSuccesses = 0;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, Math.min(PDIM_QUEUE_READY_RETRY_MS, remainingMs));
      timer.unref?.();
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason ?? new Error("PDIM readiness probe was cancelled"));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  if (signal.aborted) {
    throw signal.reason ?? new Error("PDIM readiness probe was cancelled");
  }
  throw new Error(
    `PDIM did not become ready for BullMQ within ${PDIM_QUEUE_READY_TIMEOUT_MS / 1000}s`,
    { cause: lastError },
  );
}

function waitForPdimQueueReadiness(
  context: PdimReadinessContext,
  execUrl: string,
  bearerToken: string,
): Promise<void> {
  if (context.ready) return Promise.resolve();
  if (!context.promise) {
    context.controller = new AbortController();
    const probe = probePdimQueueReadiness(
      execUrl,
      bearerToken,
      context.controller.signal,
    ).then(() => {
      context.ready = true;
    }).finally(() => {
      if (context.promise === probe) {
        context.promise = null;
        context.controller = null;
      }
    });
    context.promise = probe;
  }
  return context.promise;
}

export class PdimRedisClient extends EventEmitter {
  public status: string = "connecting";
  private execUrl: string;
  private bearerToken: string;
  private readonly readinessContext: PdimReadinessContext;
  private disconnected = false;
  private lifecycleController = new AbortController();
  private disconnectedError = Object.assign(
    new Error("[PDIM] Redis client disconnected"),
    { name: "ConnectionError", disconnectSource: "" },
  );
  private readonly pubSubChannels = new Set<string>();
  private readonly pubSubPatterns = new Set<string>();
  private pubSubController: AbortController | null = null;
  private pubSubTask: Promise<void> | null = null;
  private pubSubGeneration = 0;
  private pubSubRefreshChain: Promise<void> = Promise.resolve();

  private assertConnected(): void {
    if (this.isDisconnected()) throw this.disconnectedError;
  }

  private isDisconnected(): boolean {
    return this.disconnected || this.status === "end";
  }

  private requestSignal(
    timeoutMs: number | null = PDIM_EXEC_TIMEOUT_MS,
    lifecycleController = this.lifecycleController,
  ): AbortSignal {
    if (timeoutMs === null) return lifecycleController.signal;
    return AbortSignal.any([
      lifecycleController.signal,
      AbortSignal.timeout(timeoutMs),
    ]);
  }

  private awaitOrDisconnect<T>(operation: Promise<T>): Promise<T> {
    if (this.isDisconnected()) return Promise.reject(this.disconnectedError);
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        this.lifecycleController.signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(this.disconnectedError);
      };
      this.lifecycleController.signal.addEventListener("abort", onAbort, { once: true });
      operation.then(
        (value) => {
          cleanup();
          resolve(value);
        },
        (error) => {
          cleanup();
          reject(error);
        },
      );
    });
  }

  private delay(ms: number): Promise<void> {
    if (this.isDisconnected()) return Promise.reject(this.disconnectedError);
    if (ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.lifecycleController.signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(this.disconnectedError);
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, ms);
      this.lifecycleController.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private refreshPubSubStream(): Promise<void> {
    const next = this.pubSubRefreshChain.then(() => this.restartPubSubStream());
    this.pubSubRefreshChain = next.catch(() => {});
    return next;
  }

  private async restartPubSubStream(): Promise<void> {
    this.assertConnected();
    const generation = ++this.pubSubGeneration;
    const previousController = this.pubSubController;
    const previousTask = this.pubSubTask;
    previousController?.abort();
    if (previousTask) await previousTask;
    this.pubSubController = null;
    this.pubSubTask = null;

    if (this.pubSubChannels.size + this.pubSubPatterns.size === 0) return;

    const controller = new AbortController();
    this.pubSubController = controller;
    let resolveReady!: () => void;
    let rejectReady!: (error: unknown) => void;
    let settled = false;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const markReady = () => {
      if (settled) return;
      settled = true;
      resolveReady();
    };
    const rejectBeforeReady = (error: unknown) => {
      if (settled) return;
      settled = true;
      rejectReady(error);
    };
    this.pubSubTask = this.runPubSubLoop(
      controller,
      generation,
      markReady,
      rejectBeforeReady,
    );
    await ready;
  }

  private async runPubSubLoop(
    controller: AbortController,
    generation: number,
    markReady: () => void,
    rejectBeforeReady: (error: unknown) => void,
  ): Promise<void> {
    let retryMs = 200;
    let initialReady = false;
    const isCurrent = () =>
      !this.isDisconnected() &&
      !controller.signal.aborted &&
      !this.lifecycleController.signal.aborted &&
      generation === this.pubSubGeneration;

    while (isCurrent()) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const openTimeout = new AbortController();
        const timer = setTimeout(
          () => openTimeout.abort(new Error("PDIM Pub/Sub connection timed out")),
          PDIM_EXEC_TIMEOUT_MS,
        );
        let response: Response;
        try {
          response = await fetch(this.execUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${this.bearerToken}`,
            },
            body: JSON.stringify({
              cmd: "SUBSCRIBE",
              args: [...this.pubSubChannels],
              patterns: [...this.pubSubPatterns],
              stream: true,
            }),
            signal: AbortSignal.any([
              this.lifecycleController.signal,
              controller.signal,
              openTimeout.signal,
            ]),
            redirect: "manual",
          });
        } finally {
          clearTimeout(timer);
        }
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          throw new Error(`PDIM Pub/Sub HTTP ${response.status}: ${text.slice(0, 200)}`);
        }
        if (!response.body) throw new Error("PDIM Pub/Sub response has no stream body");
        reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffered = "";

        while (isCurrent()) {
          const { done, value } = await reader.read();
          if (done) throw new Error("PDIM Pub/Sub stream ended unexpectedly");
          buffered += decoder.decode(value, { stream: true });
          if (buffered.length > 1_048_576) {
            throw new Error("PDIM Pub/Sub stream exceeded the client buffer limit");
          }
          let newline = buffered.indexOf("\n");
          while (newline >= 0) {
            const line = buffered.slice(0, newline);
            buffered = buffered.slice(newline + 1);
            newline = buffered.indexOf("\n");
            if (!line) continue;
            const event = JSON.parse(line) as Record<string, unknown>;
            if (event.type === "ready") {
              initialReady = true;
              retryMs = 200;
              markReady();
              this.emit("pubsub-ready");
            } else if (
              event.type === "message" &&
              typeof event.channel === "string" &&
              typeof event.message === "string"
            ) {
              this.emit("message", event.channel, event.message);
            } else if (
              event.type === "pmessage" &&
              typeof event.pattern === "string" &&
              typeof event.channel === "string" &&
              typeof event.message === "string"
            ) {
              this.emit("pmessage", event.pattern, event.channel, event.message);
            } else if (event.type === "heartbeat") {
              continue;
            } else {
              throw new Error("PDIM Pub/Sub stream returned an invalid event");
            }
          }
        }
      } catch (error) {
        if (!isCurrent()) {
          if (!initialReady) rejectBeforeReady(this.disconnectedError);
          await reader?.cancel().catch(() => {});
          return;
        }
        await reader?.cancel().catch(() => {});
        if (!initialReady) rejectBeforeReady(error);
        this.emit("pubsub-error", error);
        logger.warn(
          `[PDIM] Pub/Sub stream disconnected; retrying in ${retryMs}ms: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            controller.signal.removeEventListener("abort", finish);
            this.lifecycleController.signal.removeEventListener("abort", finish);
            resolve();
          };
          const timer = setTimeout(finish, retryMs);
          controller.signal.addEventListener("abort", finish, { once: true });
          this.lifecycleController.signal.addEventListener("abort", finish, { once: true });
        });
        retryMs = Math.min(retryMs * 2, 30_000);
      }
    }
  }

  /**
   * BullMQ reads this._client.options.keyPrefix to validate no prefix is set,
   * and uses this._client.options as its opts. Supply safe defaults.
   */
  public readonly options: {
    keyPrefix?: string;
    maxRetriesPerRequest: null;
    enableReadyCheck: boolean;
    enableOfflineQueue: boolean;
  } = {
    keyPrefix: undefined,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    enableOfflineQueue: false,
  };

  constructor(
    execUrl?: string,
    bearerToken?: string,
    readinessContext?: PdimReadinessContext,
  ) {
    super();
    // PDIM_EXEC_URL / PDIM_EXEC_TOKEN are non-secret env vars that take
    // precedence over the legacy PDIM_HTTP_EXEC_URL / PDIM_BEARER_TOKEN
    // secrets (which may point to a transient Replit dev workspace URL).
    this.execUrl =
      execUrl ||
      process.env.PDIM_EXEC_URL ||
      process.env.PDIM_HTTP_EXEC_URL ||
      "";
    this.bearerToken =
      bearerToken ||
      process.env.PDIM_EXEC_TOKEN ||
      process.env.PDIM_BEARER_TOKEN ||
      "";
    this.readinessContext = readinessContext ?? {
      promise: null,
      controller: null,
      ready: false,
      waiters: 0,
    };

    if (!this.execUrl) {
      throw new Error("PDIM_HTTP_EXEC_URL is required for PdimRedisClient");
    }
    assertLocalPdimEndpoint(this.execUrl);
  }

  // Static rate-limit deadline — shared across ALL PdimRedisClient instances.
  // Updated by exec() on each 429 to mirror the current AIMD gap, providing a
  // secondary hold that keeps any caller from firing during the backoff window.
  //
  // Cleared opportunistically by successful responses, BUT only when the deadline
  // has already expired (Date.now() >= deadline).  Race-safety under parallel
  // direct lanes: with _PDIM_DIRECT_LANES > 1, an in-flight request that started
  // before a sibling lane's 429 can complete successfully *after* the 429 has
  // set a new future deadline.  Naively clearing to 0 on that success would
  // wipe out the active backoff and release the next caller immediately.  The
  // "only clear if already expired" rule makes the assignment a no-op cleanup
  // for live holds and a tidy reset once the hold has naturally elapsed.
  private static _rateLimitedUntil = 0;
  private static _clearRateLimitIfExpired(): void {
    if (Date?.now() >= PdimRedisClient?._rateLimitedUntil) {
      PdimRedisClient._rateLimitedUntil = 0;
    }
  }
  // 429 setter — monotonic: never lowers an existing future deadline.  Without
  // this guard, two lanes racing on 429s with jittered holds could let the
  // shorter jitter overwrite the longer one and release callers early.
  private static _set429Deadline(deadlineMs: number): void {
    if (deadlineMs > PdimRedisClient?._rateLimitedUntil) {
      PdimRedisClient._rateLimitedUntil = deadlineMs;
    }
  }

  private exec<T = unknown>(
    command: unknown[],
    options: { blocking?: boolean; requestTimeoutMs?: number | null } = {},
  ): Promise<T> {
    if (this.isDisconnected()) return Promise.reject(this.disconnectedError);
    const requestLifecycle = this.lifecycleController;
    const [cmd, ...rawArgs] = command as (string | number | null | undefined)[];
    if (typeof cmd !== "string" || !cmd.trim()) {
      throw new TypeError("[PDIM] command must be a non-empty string");
    }
    // PDIM's HTTP contract accepts only string arguments. An absent Redis value
    // is a result (`{ result: null }`), not a valid command argument. Rejecting
    // nullish inputs prevents silently persisting an empty string in its place.
    if (rawArgs.some((arg) => arg === null || arg === undefined)) {
      throw new TypeError(`[PDIM] ${String(cmd)} received a nullish command argument`);
    }
    const args = rawArgs.map((arg) => String(arg));

    // Circuit breaker: fail-fast BEFORE joining the global queue so we don't
    // waste a queue slot on a request we know will fail.
    if (!cbAllowRequest()) {
      throw new Error(
        `[PDIM] Circuit OPEN — ${cmd} rejected (backing off until PDIM recovers)`,
      );
    }

    // Enqueue through the global serializer.  All PDIM HTTP requests from ALL
    // code paths (direct calls, LuaExecutor redis.call, bzpopmin) pass through
    // this single chain, executed one at a time with a 150ms gap between them.
    const run = async () => {
      if (requestLifecycle.signal.aborted) {
        throw requestLifecycle.signal.reason ?? this.disconnectedError;
      }
      this.assertConnected();
      // Rate-limit backoff is evaluated INSIDE the chain (at execution time, not
      // enqueue time).  This is critical: if all callers evaluated it at enqueue
      // time, they'd all clear the check simultaneously and still burst PDIM.
      // Inside the chain they are serialized — only ONE caller wakes from the
      // backoff wait at a time, preventing the burst.
      const rlWait = PdimRedisClient?._rateLimitedUntil - Date?.now();
      if (rlWait > 0) {
        await this.delay(rlWait);
      }
      if (requestLifecycle.signal.aborted) {
        throw requestLifecycle.signal.reason ?? this.disconnectedError;
      }
      this.assertConnected();

      let counted = false; // prevent double-counting in the catch block
      try {
        const request = () => fetch(this.execUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.bearerToken}`,
          },
          body: JSON.stringify({ cmd, args }),
          signal: this.requestSignal(options.requestTimeoutMs, requestLifecycle),
          // Do not follow redirects automatically — if PDIM's proxy returns 302
          // (Replit redirecting to an error/login page when the service is down)
          // we need to see the raw 302 status so our 3xx handler can trip the
          // circuit breaker rather than silently following into an HTML page.
          redirect: "manual",
        });
        // GET is read-only; HSET replaces the same field values on replay.
        // A single transport-only retry is safe for both if the connection
        // resets before the response reaches this process. Other commands,
        // including INCR and queue mutations, are never replayed after an
        // uncertain write.
        const normalizedCommand = cmd.toUpperCase();
        const res = normalizedCommand === "GET" || normalizedCommand === "HSET"
          ? await retryTransientStorageOperation(request, { delaysMs: [100] })
          : await request();

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          if (res.status === 429) {
            // AIMD multiplicative increase: gap jumps to gap × 2.5 (aggressive,
            // reaching the 2000ms ceiling in ~9 consecutive hits rather than ~60).
            // _enqueueExec reads _pdimGapMs AFTER the throw, so the next caller
            // in the chain automatically waits the new (larger) gap before firing.
            // The static _rateLimitedUntil mirrors the new gap so that even if a
            // caller somehow got through, the per-fn() rate-limit check holds it.
            const newGap = _pdimAdapt429();
            // Respect the Retry-After header if PDIM sends one.
            // PDIM knows its own rate limit and can tell us exactly how long to
            // wait — more accurate than our AIMD estimate alone.  Honour whichever
            // is larger so we never under-wait relative to PDIM's own signal.
            let retryAfterMs = 0;
            const retryAfterHdr = res.headers.get("retry-after");
            if (retryAfterHdr) {
              const secs = parseFloat(retryAfterHdr);
              if (!isNaN(secs) && secs > 0)
                retryAfterMs = Math.ceil(secs * 1000);
            }
            const holdMs = Math.max(newGap, retryAfterMs);
            // Add per-call random jitter to _rateLimitedUntil so that processes
            // which got 429 at the same wall-clock time don't all release their
            // hold at the exact same moment — they'll be spread 0–500ms apart.
            PdimRedisClient?._set429Deadline(
              Date?.now() + holdMs + Math.floor(Math.random() * 500),
            );
            const errMsg = `PDIM HTTP 429: Too many requests (gap→${newGap}ms${retryAfterMs > 0 ? `, retry-after=${retryAfterMs}ms` : ""})`;
            counted = true;

            // Burst dedup: a simultaneous 429 storm (multiple commands within
            // 2 s) produces near-identical warn lines.  Log the first occurrence
            // immediately; accumulate subsequent ones and flush a summary on the
            // next 429 after the window expires.
            const now429 = Date?.now();
            if (now429 - _last429LoggedAt < _429_DEDUP_MS) {
              _suppressed429Count++;
            } else {
              if (_suppressed429Count > 0) {
                logger.warn(
                  `[PDIM] exec error [${cmd}]: PDIM HTTP 429 — gap→${newGap}ms ` +
                    `(+ ${_suppressed429Count} suppressed in last ${_429_DEDUP_MS}ms burst)`,
                );
                _suppressed429Count = 0;
              } else {
                logger.warn(
                  `[PDIM] exec error [${cmd}]: PDIM HTTP 429 — gap→${newGap}ms`,
                );
              }
              _last429LoggedAt = now429;
            }
            throw new Error(errMsg);
          }
          // Only trip the circuit breaker on 5xx server errors or when PDIM is
          // completely unreachable.  4xx errors are client-side mistakes (bad
          // arguments, unsupported command, etc.) — they don't indicate an outage.
          // 3xx redirects mean PDIM's HTTP exec endpoint is not reachable —
          // Replit's proxy redirects to an error/login page when the service is
          // down or restarting.  Treat exactly like a 5xx: trip the circuit
          // breaker so callers fail-fast instead of following the redirect chain
          // and surfacing confusing HTML "deployment could not be reached" errors.
          if (res.status >= 300 && res.status < 400) {
            cbRecord503();
            counted = true;
            const errMsg = `PDIM HTTP ${res.status}: service temporarily unreachable`;
            _logExecError(cmd, res.status, errMsg);
            throw new Error(errMsg);
          }
          if (res.status >= 500) {
            cbRecord503();
            counted = true;
            const errMsg = `PDIM HTTP ${res.status}: ${text.slice(0, 120)}`;
            _logExecError(cmd, res.status, errMsg);
            throw new Error(errMsg);
          }
          // 4xx means the server is responsive, but this operation failed. Keep
          // the circuit healthy while surfacing the command error to its caller.
          counted = true;
          PdimRedisClient._clearRateLimitIfExpired();
          _pdimAdaptSuccess();
          cbRecordSuccess();
          throw new Error(
            `PDIM HTTP ${res.status} (${String(cmd)}): ${text.slice(0, 200)}`,
          );
        }

        // Successful response — opportunistically clear the rate-limit deadline
        // (only if already expired, to avoid wiping out a concurrent 429-set
        // hold under parallel lanes — see _clearRateLimitIfExpired comment),
        // and let the AIMD gap shrink additively toward the floor.
        PdimRedisClient._clearRateLimitIfExpired();
        _pdimAdaptSuccess();

        // Detect when PDIM returns non-JSON (e.g. Replit's "app not running" HTML page).
        // Treat this as a 503-equivalent — trip the circuit breaker.
        const contentType = res.headers.get("content-type") ?? "";
        if (!contentType?.includes("application/json")) {
          const body = await res.text().catch(() => "(unreadable)");
          cbRecord503();
          counted = true;
          const errMsg = `PDIM returned non-JSON (${contentType?.split(";")[0].trim() || "unknown type"}): ${body?.slice(0, 80)}`;
          _logExecError(cmd, 200, errMsg);
          throw new Error(errMsg);
        }

        const data = await res.json();
        counted = true;
        cbRecordSuccess(); // a successful response resets the counter + closes circuit

        if (data !== null && typeof data === "object") {
          if ("result" in data) return data?.result;
          if ("error" in data) {
            const errMsg = String(data?.error);
            if (errMsg?.startsWith("ERR unknown command")) {
              throw new Error(errMsg);
            }
            throw new Error(errMsg);
          }
        }
        return data;
      } catch (err) {
        if (requestLifecycle.signal.aborted) {
          throw requestLifecycle.signal.reason ?? this.disconnectedError;
        }
        if (this.isDisconnected()) throw this.disconnectedError;
        // AbortSignal.timeout() throws a TimeoutError (DOMException name='TimeoutError').
        // AbortController.abort() throws an AbortError (DOMException name='AbortError').
        // Neither should trip the circuit breaker — they indicate PDIM is slow/busy,
        // not that PDIM is down. Instead apply AIMD backpressure (increase gap) so the
        // caller rate drops and PDIM can catch up. Only genuine 5xx/network errors
        // (ECONNREFUSED, etc.) trip the circuit breaker.
        const isTimeout =
          !counted &&
          ((err as any)?.name === "TimeoutError" || (err as any)?.name === "AbortError");
        const isCircuitMsg =
          !counted && (err as any)?.message.startsWith("[PDIM] Circuit");
        if (!counted && !isTimeout && !isCircuitMsg) {
          cbRecord503();
        } else if (isTimeout) {
          // Slow PDIM response — apply mild backpressure WITHOUT setting _last429At.
          // Using _pdimAdapt429() here was the root cause of permanent gap-pinning:
          // it set _last429At on every timeout, blocking the passive-decay timer that
          // needs 5s of 429-quiet to run. Gap stayed at 2000ms forever → session store
          // unreachable → auth broken. _pdimAdaptTimeout() nudges the gap but does NOT
          // update _last429At so passive decay can still pull the gap back to floor.
          _pdimAdaptTimeout();
        }
        if (!counted) {
          // Only log errors we haven't already logged inline.
          // These are connectivity failures (ECONNREFUSED, timeouts, network errors)
          // — expected transient conditions, not bugs in our code.
          //
          // Timeout/AbortErrors flood when PDIM is overwhelmed (many callers each
          // get a 4 s abort): use the same dedup suppression as HTTP status errors.
          _logNetworkError(cmd, (err as Error).message.slice(0, 200));
        }
        cbHalfOpenFailed(); // release HALF_OPEN probe slot so next interval can retry
        throw err;
      }
      // Note: no finally/_freePdimSlot needed — _enqueueExec handles the chain gap
    };
    const operation = options.blocking
      ? _enqueueBlockingExec(run)
      : _enqueueExec(run);
    return this.awaitOrDisconnect(operation as Promise<T>);
  }

  pipeline(): Pipeline {
    return this.createPipeline(false);
  }

  private createPipeline(transactional: boolean): Pipeline {
    const cmds: unknown[][] = [];
    const self = this;
    const pipe: Pipeline = {
      get: (k: string) => {
        cmds.push(["GET", k]);
        return pipe;
      },
      set: (k: string, v: string, ...a: unknown[]) => {
        cmds.push(["SET", k, v, ...a]);
        return pipe;
      },
      setex: (k: string, s: number, v: string) => {
        cmds.push(["SETEX", k, s, v]);
        return pipe;
      },
      del: (...k: string[]) => {
        cmds.push(["DEL", ...k]);
        return pipe;
      },
      expire: (k: string, s: number) => {
        cmds.push(["EXPIRE", k, s]);
        return pipe;
      },
      pexpire: (k: string, ms: number) => {
        cmds.push(["PEXPIRE", k, ms]);
        return pipe;
      },
      incr: (k: string) => {
        cmds.push(["INCR", k]);
        return pipe;
      },
      incrby: (k: string, n: number) => {
        cmds.push(["INCRBY", k, n]);
        return pipe;
      },
      decr: (k: string) => {
        cmds.push(["DECR", k]);
        return pipe;
      },
      decrby: (k: string, n: number) => {
        cmds.push(["DECRBY", k, n]);
        return pipe;
      },
      hset: (k: string, ...a: unknown[]) => {
        cmds.push(["HSET", k, ...a]);
        return pipe;
      },
      hget: (k: string, f: string) => {
        cmds.push(["HGET", k, f]);
        return pipe;
      },
      hdel: (k: string, ...f: string[]) => {
        cmds.push(["HDEL", k, ...f]);
        return pipe;
      },
      hgetall: (k: string) => {
        cmds.push(["HGETALL", k]);
        return pipe;
      },
      sadd: (k: string, ...m: unknown[]) => {
        cmds.push(["SADD", k, ...m]);
        return pipe;
      },
      srem: (k: string, ...m: unknown[]) => {
        cmds.push(["SREM", k, ...m]);
        return pipe;
      },
      zadd: (k: string, ...a: unknown[]) => {
        cmds.push(["ZADD", k, ...a]);
        return pipe;
      },
      zrem: (k: string, ...m: unknown[]) => {
        cmds.push(["ZREM", k, ...m]);
        return pipe;
      },
      lpush: (k: string, ...v: unknown[]) => {
        cmds.push(["LPUSH", k, ...v]);
        return pipe;
      },
      rpush: (k: string, ...v: unknown[]) => {
        cmds.push(["RPUSH", k, ...v]);
        return pipe;
      },
      // Sequential execution preserves per-pipeline ordering.  Under parallel
      // direct lanes (_PDIM_DIRECT_LANES > 1), Promise.all would let commands
      // in one pipeline fan out across lanes and race (e.g. a pipeline's SET
      // then GET could complete out of order if assigned to different lanes
      // with different in-flight RTTs).  Awaiting sequentially keeps each
      // command's enqueue-then-complete strictly before the next command's
      // enqueue, which gives ioredis-compatible pipeline semantics.  Cost:
      // pipelines lose intra-pipeline parallelism — acceptable because real
      // throughput parallelism still comes from concurrent *different* pipelines
      // landing in different lanes.
      exec: async () => {
        if (transactional) {
          const commands = cmds.map((command) => {
            if (command.some((arg) => arg === null || arg === undefined)) {
              throw new TypeError(
                "[PDIM] transaction received a nullish command argument",
              );
            }
            return command.map((arg) => String(arg));
          });
          const reply = await self.exec([
            "__PDIM_MULTI_EXEC",
            JSON.stringify(commands),
          ]);
          if (!Array.isArray(reply) || reply.length !== commands.length) {
            throw new Error("[PDIM] invalid transaction response");
          }
          return reply.map((item) => {
            if (!Array.isArray(item) || item.length !== 2) {
              throw new Error("[PDIM] invalid transaction result tuple");
            }
            const [rawError, value] = item;
            if (rawError === null || rawError === undefined) {
              return [null, value];
            }
            const errorValue: {
              message?: unknown;
              code?: unknown;
              name?: unknown;
            } = typeof rawError === "object" && rawError !== null
              ? rawError as { message?: unknown; code?: unknown; name?: unknown }
              : { message: rawError };
            const error = new Error(String(errorValue.message ?? rawError));
            if (typeof errorValue.name === "string") error.name = errorValue.name;
            if (typeof errorValue.code === "string") {
              Object.assign(error, { code: errorValue.code });
            }
            return [error, null];
          });
        }

        const results: unknown[] = [];
        for (const c of cmds) {
          try {
            // exec coerces every arg to a string internally; the pipeline
            // builder collects heterogeneous args as unknown[].
            results?.push(await self?.exec(c as (string | number | null)[]));
          } catch (e) {
            results?.push(e);
          }
        }
        return results;
      },
    };
    return pipe;
  }

  multi() {
    return this.createPipeline(true);
  }

  duplicate() {
    const connection = new PdimRedisClient(
      this.execUrl,
      this.bearerToken,
      this.readinessContext,
    );

    // Match ioredis semantics: duplicated BullMQ clients connect on creation,
    // and BullMQ waits for the client's `ready` event before initializing.
    queueMicrotask(() => {
      void connection.connect().catch(async (error: unknown) => {
        if (connection.status === "end") return;
        logger.warn(
          {
            errorType: error instanceof Error ? error.name : typeof error,
          },
          "[PDIM] Duplicated Redis connection failed its readiness probe",
        );
        if (connection.listenerCount("error") > 0) {
          connection.emit("error", error);
        }
        await connection.quit();
      });
    });

    return connection;
  }

  // Required by BullMQ's isRedisInstance() check: ['connect', 'disconnect', 'duplicate']
  async connect(): Promise<void> {
    if (this.disconnected) throw this.disconnectedError;
    if (this.status === "end") {
      this.lifecycleController = new AbortController();
      this.disconnectedError = Object.assign(
        new Error("[PDIM] Redis client disconnected"),
        { name: "ConnectionError", disconnectSource: "" },
      );
      this.status = "connecting";
    }
    const context = this.readinessContext;
    if (context.ready) {
      if (this.status !== "ready") {
        this.status = "ready";
        this.emit("connect");
        this.emit("ready");
      }
      return;
    }
    context.waiters++;
    try {
      await this.awaitOrDisconnect(
        waitForPdimQueueReadiness(context, this.execUrl, this.bearerToken),
      );
      this.assertConnected();
      if (this.status !== "ready") {
        this.status = "ready";
        this.emit("connect");
        this.emit("ready");
      }
    } finally {
      context.waiters--;
      if (!context.ready && context.waiters === 0) {
        context.controller?.abort(this.disconnectedError);
      }
    }
  }

  async quit(): Promise<"OK"> {
    if (this.status !== "end") await this.disconnect();
    this.disconnected = true;
    this.disconnectedError = Object.assign(
      new Error("[PDIM] Redis client disconnected"),
      { name: "ConnectionError", disconnectSource: "" },
    );
    return "OK";
  }
  async disconnect(_reconnect = false): Promise<void> {
    if (this.disconnected || this.status === "end") return;
    this.status = "end";
    const disconnectSource =
      new Error("PDIM client disconnect origin").stack?.split("\n").slice(2, 8).join("\n") ??
      "unavailable";
    this.disconnectedError = Object.assign(
      new Error("Connection is closed."),
      {
        name: "ConnectionClosedError",
        disconnectSource,
      },
    );
    this.pubSubGeneration++;
    this.pubSubController?.abort(this.disconnectedError);
    this.lifecycleController.abort(this.disconnectedError);
    this.emit("close");
    this.emit("end");
    await this.pubSubTask?.catch(() => {});
    this.pubSubTask = null;
    this.pubSubController = null;
  }

  /**
   * BullMQ calls defineCommand() to register Lua scripts as named commands.
   *
   * Calling convention: BullMQ invokes the created method as
   *   client[name](argsArray)  — a SINGLE array argument (ioredis flattens it internally).
   *
   * Implementation: All Lua scripts run locally in a Worker thread via wasmoon
   * (WebAssembly Lua 5.4). redis.call() inside Lua uses synchronous SharedArrayBuffer
   * IPC to call back into the main thread, which forwards to PDIM over HTTP.
   *
   * This completely sidesteps PDIM's broken async Lua runtime where redis?.call()
   * returns Promises that Lua cannot await, causing .then(null) crashes on nil.
   */
  defineCommand(
    name: string,
    opts: { numberOfKeys: number; lua: string },
  ): void {
    const self = this;
    const numKeys = opts?.numberOfKeys;
    const lua = opts?.lua;

    (this as Record<string, unknown>)[name] = async function () {
      let flatArgs: unknown[];
      if (arguments?.length === 1 && Array.isArray(arguments[0])) {
        flatArgs = arguments[0];
      } else {
        flatArgs = Array.from(arguments);
      }

      const result = await execLuaViaPdim(
        (args: string[]) => self?.scriptExec(args),
        lua,
        numKeys,
        flatArgs,
      );
      return _normalizeLuaResult(result);
    };
  }

  async sendCommand(args: string[]): Promise<unknown> {
    const cmd = (args[0] ?? "").toUpperCase();
    if (cmd === "PUBLISH") {
      if (args.length !== 3) throw new Error("ERR wrong number of arguments for PUBLISH");
      return this.publish(args[1]!, args[2]!);
    }
    if (cmd === "SUBSCRIBE") return this.subscribe(...args.slice(1));
    if (cmd === "UNSUBSCRIBE") return this.unsubscribe(...args.slice(1));
    if (cmd === "PSUBSCRIBE") return this.psubscribe(...args.slice(1));
    if (cmd === "PUNSUBSCRIBE") return this.punsubscribe(...args.slice(1));
    return this.exec(args);
  }

  /**
   * Fast-lane variant of sendCommand for LuaExecutor redis?.call() IPC.
   *
   * Uses _enqueueScriptExec (50ms gap) instead of _enqueueExec (full AIMD gap).
   * The Worker's Atomics.wait() guarantees sequential calls from the same script,
   * so the AIMD rate-limit gap is unnecessary overhead — the 50ms gap is enough
   * to yield the event loop between redis.call()s without stalling the script.
   *
   * The circuit breaker is still checked so a downed PDIM trips correctly.
   * The 429 AIMD backoff is still applied: if a 429 is received during a script
   * call, _pdimAdapt429 raises _pdimGapMs; subsequent MAIN-CHAIN callers see the
   * raised gap.  Script callers use the fixed 50ms lane so they don't compound
   * the slowdown — but the rate-limit deadline (_rateLimitedUntil) IS checked
   * inside exec() so script calls still honour the mandatory hold-off.
   */
  async scriptExec(args: string[]): Promise<unknown> {
    this.assertConnected();
    const [cmd, ...rawArgs] = args;
    // Same contract as exec(): PDIM accepts only string arguments, and an
    // absent Redis value is a result, never a valid argument. Rejecting here
    // keeps Lua/BullMQ script calls from silently persisting empty strings.
    if (rawArgs.some((a) => a === null || a === undefined)) {
      throw new TypeError(
        `[PDIM] ${String(cmd)} (script) received a nullish command argument`,
      );
    }
    const strArgs = rawArgs.map((a) => String(a));

    if (!cbAllowRequest()) {
      throw new Error(`[PDIM] Circuit OPEN — ${cmd} (script) rejected`);
    }

    return this.awaitOrDisconnect(_enqueueScriptExec(async () => {
      this.assertConnected();
      const rlWait = PdimRedisClient?._rateLimitedUntil - Date?.now();
      if (rlWait > 0) await this.delay(rlWait);
      this.assertConnected();

      let counted = false;
      try {
        const res = await fetch(this.execUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.bearerToken}`,
          },
          body: JSON.stringify({ cmd, args: strArgs }),
          signal: this.requestSignal(),
          // Do not follow redirects — a 3xx from Replit's proxy (PDIM sleeping)
          // must be seen as a failure here, not silently followed to an HTML page.
          // Same reasoning as the main exec() path.
          redirect: "manual",
        });

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          if (res.status === 429) {
            const newGap = _pdimAdapt429();
            PdimRedisClient?._set429Deadline(Date?.now() + newGap);
            throw new Error(`PDIM HTTP 429 (script ${cmd}): gap→${newGap}ms`);
          }
          // 3xx = Replit proxy redirect (PDIM sleeping); 5xx = PDIM server error.
          // Both are counted as circuit-breaker failures in the catch block.
          if (res.status >= 300 && res.status < 400) {
            cbRecord503();
            counted = true;
            throw new Error(`PDIM HTTP ${res.status} (script ${cmd}): service temporarily unreachable`);
          }
          if (res.status >= 500) {
            cbRecord503();
            counted = true;
            throw new Error(`PDIM HTTP ${res.status} (script ${cmd}): ${text?.slice(0, 200)}`);
          }
          // The server is alive, but the script operation failed. Do not turn a
          // command failure into Lua nil: BullMQ must see the explicit error.
          counted = true;
          PdimRedisClient._clearRateLimitIfExpired();
          _pdimAdaptSuccess();
          cbRecordSuccess();
          throw new Error(
            `PDIM HTTP ${res.status} (script ${String(cmd)}): ${text.slice(0, 200)}`,
          );
        }

        PdimRedisClient?._clearRateLimitIfExpired();
        _pdimAdaptSuccess();

        const contentType = res.headers.get("content-type") ?? "";
        if (!contentType?.includes("application/json")) {
          const body = await res.text().catch(() => "(unreadable)");
          cbRecord503();
          counted = true;
          throw new Error(
            `PDIM non-JSON (script ${cmd}): ${body?.slice(0, 80)}`,
          );
        }

        const data = await res.json();
        counted = true;
        cbRecordSuccess();

        if (data !== null && typeof data === "object") {
          if ("result" in data) return data?.result;
          if ("error" in data) {
            const errMsg = String(data?.error);
            if (errMsg?.startsWith("ERR unknown command")) {
              throw new Error(errMsg);
            }
            throw new Error(errMsg);
          }
        }
        return data;
      } catch (err) {
        if (this.isDisconnected()) throw this.disconnectedError;
        // Same TimeoutError/AbortError exclusion as the main exec catch block —
        // slow PDIM responses should not trip the circuit breaker.
        const isTimeout =
          !counted &&
          ((err as any)?.name === "TimeoutError" || (err as any)?.name === "AbortError");
        const isCircuitMsg =
          !counted && (err as any)?.message?.startsWith("[PDIM] Circuit");
        if (!counted && !isTimeout && !isCircuitMsg) {
          cbRecord503();
        } else if (isTimeout) {
          _pdimAdaptTimeout(); // backpressure: slow timeout, NOT a 429 — don't set _last429At
        }
        cbHalfOpenFailed();
        throw err;
      }
    }));
  }

  // ── String commands ───────────────────────────────────────────────────────
  async get(key: string): Promise<string | null> {
    this.assertConnected();
    const stale = _l1Read(key);
    try {
      const fresh = await this.exec<string | null>(["GET", key]);
      _l1Write(key, fresh);
      return fresh;
    } catch (err) {
      // PDIM unavailable — serve the L1 value (even if null/"key not found")
      // so callers (session store, rate limiter) keep working through the outage.
      this.assertConnected();
      if (stale !== undefined) return stale;
      throw err;
    }
  }
  async set(key: string, value: string, ...args: unknown[]): Promise<"OK"> {
    const result = await this.exec<"OK">(["SET", key, value, ...args]);
    _l1Write(key, value);
    return result;
  }
  async setex(key: string, secs: number, value: string): Promise<"OK"> {
    const result = await this.exec<"OK">(["SETEX", key, secs, value]);
    _l1Write(key, value);
    return result;
  }
  async setnx(key: string, value: string): Promise<0 | 1> {
    const result = await this.exec<0 | 1>(["SETNX", key, value]);
    if (result === 1) _l1Write(key, value);
    return result;
  }
  async getset(key: string, value: string): Promise<string | null> {
    const result = await this.exec<string | null>(["GETSET", key, value]);
    _l1Write(key, value);
    return result;
  }
  async mget(...keys: string[]): Promise<(string | null)[]> {
    return this.exec<(string | null)[]>(["MGET", ...keys]);
  }
  async mset(...args: string[]): Promise<"OK"> {
    return this.exec<"OK">(["MSET", ...args]);
  }
  async append(key: string, value: string): Promise<number> {
    return this.exec<number>(["APPEND", key, value]);
  }
  async incr(key: string): Promise<number> {
    return this.exec<number>(["INCR", key]);
  }
  async decr(key: string): Promise<number> {
    return this.exec<number>(["DECR", key]);
  }
  async incrby(key: string, n: number): Promise<number> {
    return this.exec<number>(["INCRBY", key, n]);
  }
  async decrby(key: string, n: number): Promise<number> {
    return this.exec<number>(["DECRBY", key, n]);
  }
  async incrbyfloat(key: string, n: number): Promise<string> {
    return this.exec<string>(["INCRBYFLOAT", key, n]);
  }

  // ── Key commands ──────────────────────────────────────────────────────────
  async del(...keys: string[]): Promise<number> {
    const result = await this.exec<number>(["DEL", ...keys]);
    _l1Evict(...keys);
    return result;
  }
  async exists(...keys: string[]): Promise<number> {
    return this.exec<number>(["EXISTS", ...keys]);
  }
  async expire(key: string, secs: number): Promise<0 | 1> {
    return this.exec<0 | 1>(["EXPIRE", key, secs]);
  }
  async pexpire(key: string, ms: number): Promise<0 | 1> {
    return this.exec<0 | 1>(["PEXPIRE", key, ms]);
  }
  async expireat(key: string, ts: number): Promise<0 | 1> {
    return this.exec<0 | 1>(["EXPIREAT", key, ts]);
  }
  async persist(key: string): Promise<0 | 1> {
    return this.exec<0 | 1>(["PERSIST", key]);
  }
  async ttl(key: string): Promise<number> {
    return this.exec<number>(["TTL", key]);
  }
  async pttl(key: string): Promise<number> {
    return this.exec<number>(["PTTL", key]);
  }
  async type(key: string): Promise<string> {
    return this.exec<string>(["TYPE", key]);
  }
  async rename(key: string, newKey: string): Promise<"OK"> {
    return this.exec<"OK">(["RENAME", key, newKey]);
  }
  async keys(pattern: string): Promise<string[]> {
    return this.exec<string[]>(["KEYS", pattern]);
  }
  async scan(
    cursor: string | number,
    ...args: unknown[]
  ): Promise<[string, string[]]> {
    return this.exec<[string, string[]]>(["SCAN", cursor, ...args]);
  }
  async dbsize(): Promise<number> {
    return this.exec<number>(["DBSIZE"]);
  }
  async randomkey(): Promise<string | null> {
    return this.exec<string | null>(["RANDOMKEY"]);
  }

  // ── Hash commands ─────────────────────────────────────────────────────────
  async hget(key: string, field: string): Promise<string | null> {
    this.assertConnected();
    const l1Key = `${key}\x00${field}`;
    const stale = _l1Read(l1Key);
    try {
      const fresh = await this.exec<string | null>(["HGET", key, field]);
      _l1Write(l1Key, fresh);
      return fresh;
    } catch (err) {
      this.assertConnected();
      if (stale !== undefined) return stale;
      throw err;
    }
  }
  async hset(key: string, ...args: unknown[]): Promise<number> {
    return this.exec<number>(["HSET", key, ...args]);
  }
  async hsetnx(key: string, field: string, value: string): Promise<0 | 1> {
    return this.exec<0 | 1>(["HSETNX", key, field, value]);
  }
  async hdel(key: string, ...fields: string[]): Promise<number> {
    return this.exec<number>(["HDEL", key, ...fields]);
  }
  async hmget(key: string, ...fields: string[]): Promise<(string | null)[]> {
    return this.exec<(string | null)[]>(["HMGET", key, ...fields]);
  }
  async hmset(key: string, ...args: unknown[]): Promise<"OK"> {
    // PDIM only accepts HSET with a single field-value pair.  Split HMSET
    // (which can carry N pairs) into sequential HSET calls.
    for (let i = 0; i < args.length - 1; i += 2) {
      await this.exec<"OK">(["HSET", key, args[i], args[i + 1]]);
    }
    return "OK";
  }
  async hgetall(key: string): Promise<Record<string, string>> {
    const result = await this.exec<Record<string, string>>(["HGETALL", key]);
    return result ?? {};
  }
  async hkeys(key: string): Promise<string[]> {
    return this.exec<string[]>(["HKEYS", key]);
  }
  async hvals(key: string): Promise<string[]> {
    return this.exec<string[]>(["HVALS", key]);
  }
  async hlen(key: string): Promise<number> {
    return this.exec<number>(["HLEN", key]);
  }
  async hexists(key: string, field: string): Promise<0 | 1> {
    return this.exec<0 | 1>(["HEXISTS", key, field]);
  }
  async hincrby(key: string, field: string, n: number): Promise<number> {
    return this.exec<number>(["HINCRBY", key, field, n]);
  }
  async hincrbyfloat(key: string, field: string, n: number): Promise<string> {
    return this.exec<string>(["HINCRBYFLOAT", key, field, n]);
  }

  // ── List commands ─────────────────────────────────────────────────────────
  async lpush(key: string, ...values: unknown[]): Promise<number> {
    return this.exec<number>(["LPUSH", key, ...values]);
  }
  async rpush(key: string, ...values: unknown[]): Promise<number> {
    return this.exec<number>(["RPUSH", key, ...values]);
  }
  async lpop(key: string): Promise<string | null> {
    return this.exec<string | null>(["LPOP", key]);
  }
  async rpop(key: string): Promise<string | null> {
    return this.exec<string | null>(["RPOP", key]);
  }
  async llen(key: string): Promise<number> {
    return this.exec<number>(["LLEN", key]);
  }
  async lrange(key: string, start: number, stop: number): Promise<string[]> {
    return this.exec<string[]>(["LRANGE", key, start, stop]);
  }
  async lindex(key: string, index: number): Promise<string | null> {
    return this.exec<string | null>(["LINDEX", key, index]);
  }
  async lset(key: string, index: number, value: string): Promise<"OK"> {
    return this.exec<"OK">(["LSET", key, index, value]);
  }
  async lrem(key: string, count: number, value: string): Promise<number> {
    return this.exec<number>(["LREM", key, count, value]);
  }
  async ltrim(key: string, start: number, stop: number): Promise<"OK"> {
    return this.exec<"OK">(["LTRIM", key, start, stop]);
  }

  // ── Set commands ──────────────────────────────────────────────────────────
  async sadd(key: string, ...members: unknown[]): Promise<number> {
    return this.exec<number>(["SADD", key, ...members]);
  }
  async srem(key: string, ...members: unknown[]): Promise<number> {
    return this.exec<number>(["SREM", key, ...members]);
  }
  async smembers(key: string): Promise<string[]> {
    return this.exec<string[]>(["SMEMBERS", key]);
  }
  async scard(key: string): Promise<number> {
    return this.exec<number>(["SCARD", key]);
  }
  async sismember(key: string, member: string): Promise<0 | 1> {
    return this.exec<0 | 1>(["SISMEMBER", key, member]);
  }
  async sunion(...keys: string[]): Promise<string[]> {
    return this.exec<string[]>(["SUNION", ...keys]);
  }
  async sinter(...keys: string[]): Promise<string[]> {
    return this.exec<string[]>(["SINTER", ...keys]);
  }
  async sdiff(...keys: string[]): Promise<string[]> {
    return this.exec<string[]>(["SDIFF", ...keys]);
  }

  // ── Sorted set commands ───────────────────────────────────────────────────
  async zadd(key: string, ...args: unknown[]): Promise<number> {
    return this.exec<number>(["ZADD", key, ...args]);
  }
  async zrem(key: string, ...members: unknown[]): Promise<number> {
    return this.exec<number>(["ZREM", key, ...members]);
  }
  async zscore(key: string, member: string): Promise<string | null> {
    return this.exec<string | null>(["ZSCORE", key, member]);
  }
  async zrank(key: string, member: string): Promise<number | null> {
    return this.exec<number | null>(["ZRANK", key, member]);
  }
  async zrevrank(key: string, member: string): Promise<number | null> {
    return this.exec<number | null>(["ZREVRANK", key, member]);
  }
  async zrange(
    key: string,
    start: number,
    stop: number,
    ...args: unknown[]
  ): Promise<string[]> {
    return this.exec<string[]>(["ZRANGE", key, start, stop, ...args]);
  }
  async zrevrange(
    key: string,
    start: number,
    stop: number,
    ...args: unknown[]
  ): Promise<string[]> {
    return this.exec<string[]>(["ZREVRANGE", key, start, stop, ...args]);
  }
  async zrangebyscore(
    key: string,
    min: string | number,
    max: string | number,
    ...args: unknown[]
  ): Promise<string[]> {
    return this.exec<string[]>(["ZRANGEBYSCORE", key, min, max, ...args]);
  }
  async zrevrangebyscore(
    key: string,
    max: string | number,
    min: string | number,
    ...args: unknown[]
  ): Promise<string[]> {
    return this.exec<string[]>(["ZREVRANGEBYSCORE", key, max, min, ...args]);
  }
  async zcard(key: string): Promise<number> {
    return this.exec<number>(["ZCARD", key]);
  }
  async zcount(
    key: string,
    min: string | number,
    max: string | number,
  ): Promise<number> {
    return this.exec<number>(["ZCOUNT", key, min, max]);
  }
  async zincrby(
    key: string,
    increment: number,
    member: string,
  ): Promise<string> {
    return this.exec<string>(["ZINCRBY", key, increment, member]);
  }
  async zremrangebyscore(
    key: string,
    min: string | number,
    max: string | number,
  ): Promise<number> {
    return this.exec<number>(["ZREMRANGEBYSCORE", key, min, max]);
  }
  async zremrangebyrank(
    key: string,
    start: number,
    stop: number,
  ): Promise<number> {
    return this.exec<number>(["ZREMRANGEBYRANK", key, start, stop]);
  }

  // ── Sorted-set blocking commands ───────────────────────────────────────────
  /** Waits on the canonical owner's mutation event instead of polling ZPOPMIN. */
  async bzpopmin(
    key: string,
    timeout: number,
  ): Promise<[string, string, string] | null> {
    if (!Number.isFinite(timeout) || timeout < 0) {
      throw new TypeError("BZPOPMIN timeout must be a finite non-negative number");
    }
    // Undici's fetch response-header deadline is five minutes even when the
    // AbortSignal is unbounded. A Redis timeout=0 over HTTP therefore failed
    // every five minutes with UND_ERR_HEADERS_TIMEOUT. Keep Redis's indefinite
    // blocking semantics by issuing bounded 240-second server waits and
    // transparently renewing them before that transport deadline.
    const deadline = timeout === 0 ? null : performance.now() + timeout * 1000;
    while (true) {
      const remainingSeconds = deadline === null
        ? MAX_HTTP_BZPOP_WAIT_SECONDS
        : Math.max(0, (deadline - performance.now()) / 1000);
      if (remainingSeconds <= 0) return null;
      const serverWaitSeconds = Math.min(MAX_HTTP_BZPOP_WAIT_SECONDS, remainingSeconds);
      const startedAt = performance.now();
      const result = await this.exec<unknown>(
        ["BZPOPMIN", key, String(serverWaitSeconds)],
        {
          blocking: true,
          requestTimeoutMs: Math.ceil(serverWaitSeconds * 1000) + PDIM_EXEC_TIMEOUT_MS,
        },
      );
      if (result !== null) {
        if (!Array.isArray(result) || result.length !== 3) {
          throw new Error("PDIM BZPOPMIN returned an invalid Redis response");
        }
        return [String(result[0]), String(result[1]), String(result[2])];
      }
      if (deadline !== null && performance.now() >= deadline) return null;
      // A conforming server returns null only after the requested wait. If it
      // returns early, avoid a hot retry loop while preserving prompt wakeup.
      if (performance.now() - startedAt < serverWaitSeconds * 1000 - 1_000) {
        await this.delay(50);
      }
    }
  }

  // ── List atomic move ───────────────────────────────────────────────────────
  async rpoplpush(src: string, dst: string): Promise<string | null> {
    return this.exec<string | null>(["RPOPLPUSH", src, dst]);
  }
  lmove = (src: string, dst: string, srcDir: string, dstDir: string) =>
    this.exec<string | null>(["LMOVE", src, dst, srcDir, dstDir]);

  // ── Stream commands (full Redis Streams support) ──────────────────────────
  /** XADD key [MAXLEN [~] count] [MINID [~] id] [NOMKSTREAM] id field value [field value ...] */
  async xadd(key: string, ...args: unknown[]): Promise<string | null> {
    return this.exec<string | null>(["XADD", key, ...args]);
  }
  /** XTRIM key MAXLEN|MINID [~] threshold */
  async xtrim(
    key: string,
    strategy: string,
    ...args: unknown[]
  ): Promise<number> {
    return this.exec<number>(["XTRIM", key, strategy, ...args]);
  }
  /** XLEN key */
  async xlen(key: string): Promise<number> {
    return this.exec<number>(["XLEN", key]);
  }
  /** XRANGE key start end [COUNT count] */
  async xrange(
    key: string,
    start: string,
    end: string,
    ...args: unknown[]
  ): Promise<any[]> {
    return this.exec<any[]>(["XRANGE", key, start, end, ...args]);
  }
  /** XREVRANGE key end start [COUNT count] */
  async xrevrange(
    key: string,
    end: string,
    start: string,
    ...args: unknown[]
  ): Promise<any[]> {
    return this.exec<any[]>(["XREVRANGE", key, end, start, ...args]);
  }
  /** XREAD [COUNT count] [BLOCK milliseconds] STREAMS key [key ...] id [id ...] */
  async xread(...args: unknown[]): Promise<any[] | null> {
    return this.exec<any[] | null>(["XREAD", ...args]);
  }
  /** XDEL key id [id ...] */
  async xdel(key: string, ...ids: string[]): Promise<number> {
    return this.exec<number>(["XDEL", key, ...ids]);
  }
  /** XACK key group id [id ...] */
  async xack(key: string, group: string, ...ids: string[]): Promise<number> {
    return this.exec<number>(["XACK", key, group, ...ids]);
  }
  /** XGROUP CREATE|SETID|DESTROY|CREATECONSUMER|DELCONSUMER key group id */
  async xgroup(
    subCmd: string,
    key: string,
    group: string,
    ...args: unknown[]
  ): Promise<unknown> {
    return this.exec(["XGROUP", subCmd, key, group, ...args]);
  }
  /** XCLAIM key group consumer min-idle-time id [id ...] */
  async xclaim(
    key: string,
    group: string,
    consumer: string,
    minIdleTime: number,
    ...args: unknown[]
  ): Promise<any[]> {
    return this.exec<any[]>(["XCLAIM", key, group, consumer, minIdleTime, ...args]);
  }
  /** XAUTOCLAIM key group consumer min-idle-time start [COUNT count] */
  async xautoclaim(
    key: string,
    group: string,
    consumer: string,
    minIdleTime: number,
    start: string,
    ...args: unknown[]
  ): Promise<unknown> {
    return this.exec([
      "XAUTOCLAIM",
      key,
      group,
      consumer,
      minIdleTime,
      start,
      ...args,
    ]);
  }
  /** XPENDING key group [[IDLE min-idle-time] start end count [consumer]] */
  async xpending(
    key: string,
    group: string,
    ...args: unknown[]
  ): Promise<any[]> {
    return this.exec<any[]>(["XPENDING", key, group, ...args]);
  }
  /** XINFO STREAM|GROUPS|CONSUMERS|FULL key */
  async xinfo(
    subCmd: string,
    key: string,
    ...args: unknown[]
  ): Promise<unknown> {
    return this.exec(["XINFO", subCmd, key, ...args]);
  }
  /**
   * XREADGROUP GROUP group consumer [COUNT count] [BLOCK milliseconds] [NOACK] STREAMS key [key ...] id [id ...]
   * Forwards to the PDIM exec endpoint. exec() itself already returns null for a
   * genuinely unsupported command (HTTP 4xx / "ERR unknown command") and throws
   * for everything else (timeouts, 5xx, network failures, circuit-open). Do not
   * re-catch here — that would mask a real PDIM outage as an empty read instead
   * of surfacing it to the caller.
   */
  async xreadgroup(...args: unknown[]): Promise<any[] | null> {
    return this.exec<any[] | null>(["XREADGROUP", ...args]);
  }

  // ── camelCase stream aliases (node-redis v4 compat) ───────────────────────
  xAdd = (key: string, ...args: unknown[]) => this.xadd(key, ...args);
  xTrim = (key: string, s: string, ...a: unknown[]) => this.xtrim(key, s, ...a);
  xLen = (key: string) => this.xlen(key);
  xRange = (key: string, s: string, e: string, ...a: unknown[]) =>
    this.xrange(key, s, e, ...a);
  xRevRange = (key: string, e: string, s: string, ...a: unknown[]) =>
    this.xrevrange(key, e, s, ...a);
  xRead = (...args: unknown[]) => this.xread(...args);
  xReadGroup = (...args: unknown[]) => this.xreadgroup(...args);
  xDel = (key: string, ...ids: string[]) => this.xdel(key, ...ids);
  xAck = (key: string, g: string, ...ids: string[]) =>
    this.xack(key, g, ...ids);
  xGroup = (sub: string, key: string, g: string, ...a: unknown[]) =>
    this.xgroup(sub, key, g, ...a);
  xClaim = (key: string, g: string, c: string, t: number, ...a: unknown[]) =>
    this.xclaim(key, g, c, t, ...a);
  xAutoClaim = (
    key: string,
    g: string,
    c: string,
    t: number,
    s: string,
    ...a: unknown[]
  ) => this.xautoclaim(key, g, c, t, s, ...a);
  xPending = (key: string, g: string, ...a: unknown[]) =>
    this.xpending(key, g, ...a);
  xInfo = (sub: string, key: string, ...a: unknown[]) =>
    this.xinfo(sub, key, ...a);

  // ── Lua eval ──────────────────────────────────────────────────────────────
  /**
   * eval() — PDIM supports EVAL via its HTTP exec endpoint.
   * Signature matches ioredis: eval(script, numkeys, ...keys_and_args)
   */
  async eval(
    script: string,
    numkeys: number | string,
    ...args: unknown[]
  ): Promise<unknown> {
    return this.exec(["EVAL", script, numkeys, ...args]);
  }

  // ── Pub/Sub ────────────────────────────────────────────────────────────────
  private splitSubscriptionArgs(
    values: Array<string | PdimPubSubCallback>,
  ): { names: string[]; callback?: PdimPubSubCallback } {
    const last = values[values.length - 1];
    const callback = typeof last === "function" ? last : undefined;
    return {
      names: values.filter((value): value is string => typeof value === "string"),
      callback,
    };
  }

  private async updatePubSubSubscriptions(
    kind: "channel" | "pattern",
    add: boolean,
    requestedNames: string[],
    callback?: PdimPubSubCallback,
  ): Promise<number> {
    this.assertConnected();
    const subscriptions = kind === "channel" ? this.pubSubChannels : this.pubSubPatterns;
    const names = [...new Set(requestedNames)];
    if (add && names.length === 0) {
      throw new TypeError(`${kind === "channel" ? "SUBSCRIBE" : "PSUBSCRIBE"} requires a name`);
    }

    const changedNames = add
      ? names.filter((name) => !subscriptions.has(name))
      : names.length === 0
        ? [...subscriptions]
        : names.filter((name) => subscriptions.has(name));

    if (add) {
      for (const name of changedNames) subscriptions.add(name);
    } else if (names.length === 0) {
      subscriptions.clear();
    } else {
      for (const name of changedNames) subscriptions.delete(name);
    }

    const count = () => this.pubSubChannels.size + this.pubSubPatterns.size;
    try {
      if (changedNames.length > 0) await this.refreshPubSubStream();
    } catch (error) {
      callback?.(error instanceof Error ? error : new Error(String(error)), count());
      throw error;
    }

    const total = count();
    const eventName = add
      ? kind === "channel" ? "subscribe" : "psubscribe"
      : kind === "channel" ? "unsubscribe" : "punsubscribe";
    for (let index = 0; index < changedNames.length; index++) {
      const acknowledgedCount = add
        ? total - changedNames.length + index + 1
        : total + changedNames.length - index - 1;
      this.emit(eventName, changedNames[index], acknowledgedCount);
    }
    callback?.(null, total);
    return total;
  }

  async publish(channel: string, message: string): Promise<number> {
    return this.exec<number>(["PUBLISH", channel, message]);
  }

  async subscribe(...values: Array<string | PdimPubSubCallback>): Promise<number> {
    const { names, callback } = this.splitSubscriptionArgs(values);
    return this.updatePubSubSubscriptions("channel", true, names, callback);
  }

  async psubscribe(...values: Array<string | PdimPubSubCallback>): Promise<number> {
    const { names, callback } = this.splitSubscriptionArgs(values);
    return this.updatePubSubSubscriptions("pattern", true, names, callback);
  }

  async unsubscribe(...values: Array<string | PdimPubSubCallback>): Promise<number> {
    const { names, callback } = this.splitSubscriptionArgs(values);
    return this.updatePubSubSubscriptions("channel", false, names, callback);
  }

  async punsubscribe(...values: Array<string | PdimPubSubCallback>): Promise<number> {
    const { names, callback } = this.splitSubscriptionArgs(values);
    return this.updatePubSubSubscriptions("pattern", false, names, callback);
  }

  // ── Server commands ───────────────────────────────────────────────────────
  async ping(): Promise<"PONG"> {
    this.assertConnected();
    try {
      const result = await this.exec<"PONG">(["PING"]);
      this.assertConnected();
      if (result !== "PONG") {
        throw new Error("[PDIM] Health probe returned an invalid PING response");
      }
      if (this.status !== "ready") {
        this.status = "ready";
        this.emit("connect");
        this.emit("ready");
        logger.info("✅ [PDIM] Connected after a successful HTTP PING");
      }
      return result;
    } catch (error) {
      if (!this.isDisconnected()) this.status = "reconnecting";
      throw error;
    }
  }
  async info(_section?: string): Promise<string> {
    return [
      "# Server",
      "redis_version:7.0.0",
      "redis_mode:standalone",
      "os:Linux",
      "maxmemory_policy:noeviction",
      "",
    ].join("\r\n");
  }
  async flushdb(): Promise<"OK"> {
    return this.exec<"OK">(["FLUSHDB"]);
  }
  async flushall(): Promise<"OK"> {
    return this.exec<"OK">(["FLUSHALL"]);
  }

  // ── camelCase aliases (node-redis v4 compat) ──────────────────────────────
  setEx = (k: string, s: number, v: string) => this.setex(k, s, v);
  hGetAll = (k: string) => this.hgetall(k);
  hSet = (k: string, ...a: unknown[]) => this.hset(k, ...a);
  hGet = (k: string, f: string) => this.hget(k, f);
  hDel = (k: string, ...f: string[]) => this.hdel(k, ...f);
  hExists = (k: string, f: string) => this.hexists(k, f);
  hIncrBy = (k: string, f: string, n: number) => this.hincrby(k, f, n);
  hKeys = (k: string) => this.hkeys(k);
  hVals = (k: string) => this.hvals(k);
  hLen = (k: string) => this.hlen(k);
  sAdd = (k: string, ...m: unknown[]) => this.sadd(k, ...m);
  sRem = (k: string, ...m: unknown[]) => this.srem(k, ...m);
  sMembers = (k: string) => this.smembers(k);
  sIsMember = (k: string, m: string) => this.sismember(k, m);
  sCard = (k: string) => this.scard(k);
  lPush = (k: string, ...v: unknown[]) => this.lpush(k, ...v);
  rPush = (k: string, ...v: unknown[]) => this.rpush(k, ...v);
  lRange = (k: string, s: number, e: number) => this.lrange(k, s, e);
  lLen = (k: string) => this.llen(k);
  lPop = (k: string) => this.lpop(k);
  rPop = (k: string) => this.rpop(k);
  zAdd = (k: string, ...a: unknown[]) => this.zadd(k, ...a);
  zCard = (k: string) => this.zcard(k);
  zRange = (k: string, s: number, e: number, ...a: unknown[]) =>
    this.zrange(k, s, e, ...a);
  zRevRange = (k: string, s: number, e: number, ...a: unknown[]) =>
    this.zrevrange(k, s, e, ...a);
  zRem = (k: string, ...m: unknown[]) => this.zrem(k, ...m);
  zScore = (k: string, m: string) => this.zscore(k, m);
  zRank = (k: string, m: string) => this.zrank(k, m);
  zRemRangeByScore = (
    k: string,
    min: string | number,
    max: string | number,
  ) => this.zremrangebyscore(k, min, max);
  zRangeByScore = (
    k: string,
    min: string | number,
    max: string | number,
    ...a: unknown[]
  ) => this.zrangebyscore(k, min, max, ...a);
  zCount = (
    k: string,
    min: string | number,
    max: string | number,
  ) => this.zcount(k, min, max);
  mGet = (...k: string[]) => this.mget(...k);
  mSet = (...a: string[]) => this.mset(...a);
  incrBy = (k: string, n: number) => this.incrby(k, n);
  decrBy = (k: string, n: number) => this.decrby(k, n);
  pExpire = (k: string, ms: number) => this.pexpire(k, ms);
  pTtl = (k: string) => this.pttl(k);
}

let _pdimInstance: PdimRedisClient | null = null;

export function getPdimClient(): PdimRedisClient {
  if (!_pdimInstance) {
    _pdimInstance = new PdimRedisClient();
    // Start the direct-HTTP recovery prober on first use so the circuit can
    // close even when PDIM's Lua layer is lagging behind its HTTP layer.
    startPdimDirectProber();
  }
  return _pdimInstance;
}

export function isPdimConfigured(): boolean {
  const execUrl =
    process.env.PDIM_EXEC_URL || process.env.PDIM_HTTP_EXEC_URL || "";
  if (!execUrl) return false;

  // The in-process PDIM server is intentionally loopback-only and has no
  // bearer-auth boundary. Remote PDIM must still provide its credential.
  const isLocal = isLocalPdimExecUrl(execUrl);
  return isLocal || !!(process.env.PDIM_EXEC_TOKEN || process.env.PDIM_BEARER_TOKEN);
}

function isLocalPdimExecUrl(execUrl: string): boolean {
  try {
    return new URL(execUrl).origin === loopbackUrl(runtimePorts.localPdim);
  } catch {
    return false;
  }
}

// ── Direct-HTTP circuit-recovery prober ──────────────────────────────────────
// When the circuit is OPEN the only probe that fires is the HALF-OPEN one,
// which goes through the full Lua executor path.  On deep cold-starts PDIM's
// plain HTTP layer recovers ~60 s before its Lua/scripting layer does, so the
// Lua-based probe keeps returning 500 even though PDIM is already serving
// regular GET/SET commands.
//
// This background timer makes a lightweight direct POST (bypassing Lua) every
// DIRECT_PROBE_INTERVAL_MS.  On HTTP 200 it calls cbForceClose() so the
// circuit closes immediately — no more 60-s re-open/re-close cycling.
//
const DIRECT_PROBE_INTERVAL_MS = 15_000;
const DIRECT_PROBE_TIMEOUT_MS = 5_000;
// Timeout for every individual PDIM exec() call.
// History: originally 15s → reduced to 1500ms to improve queue drain rate
// when PDIM was congested.  Raised to 4000ms because PDIM is a permanently
// running service whose RTT occasionally spikes to ~3–4 s under write load;
// 1500ms caused spurious SET/SETEX timeouts during those spikes.  4000ms
// still keeps the per-lane drain rate at ~2 calls/s (vs 0.5 at 15s) and
// gives real latency spikes a chance to resolve before the timeout fires.
const PDIM_EXEC_TIMEOUT_MS = 4_000;
const MAX_HTTP_BZPOP_WAIT_SECONDS = 240;

let _directProbeTimer: ReturnType<typeof setInterval> | null = null;

export function startPdimDirectProber(): void {
  if (_directProbeTimer) return; // already running

  const pdimUrl =
    process.env.PDIM_EXEC_URL || process.env.PDIM_HTTP_EXEC_URL || "";
  const pdimToken =
    process.env.PDIM_EXEC_TOKEN || process.env.PDIM_BEARER_TOKEN || "";
  if (!pdimUrl) return;
  const isLocal = isLocalPdimExecUrl(pdimUrl);
  // The owned loopback server intentionally has no authentication boundary.
  // Every remote authority remains fail-closed without its bearer credential.
  if (!isLocal && !pdimToken) return;

  _directProbeTimer = setInterval(async () => {
    const state = cbGetState();
    if (state === "CLOSED") return; // circuit healthy — nothing to do

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (!isLocal) headers.Authorization = `Bearer ${pdimToken}`;
      const res = await fetch(pdimUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ cmd: "PING", args: [] }),
        signal: AbortSignal.timeout(DIRECT_PROBE_TIMEOUT_MS),
        // Do not follow Replit proxy redirects — a 3xx → 200 HTML response
        // (e.g. "deployment not reachable" page) would look like a successful
        // probe and incorrectly force-close the circuit while PDIM is still down.
        redirect: "manual",
      });

      if (res.ok) {
        const data = await res.json().catch(() => undefined);
        const pong =
          data === "PONG" ||
          (data !== null &&
            typeof data === "object" &&
            "result" in data &&
            data.result === "PONG");
        if (pong && cbGetState() !== "CLOSED") {
          logger.info(
            `[PDIM] Direct HTTP probe OK (HTTP ${res.status}) — force-closing circuit breaker`,
          );
          cbForceClose();
        } else if (!pong) {
          logger.debug(
            `[PDIM] Direct probe returned HTTP ${res.status} without PONG ` +
              `(circuit stays ${cbGetState()})`,
          );
        }
      } else {
        logger.debug(
          `[PDIM] Direct probe: HTTP ${res.status} ` +
            `content-type=${res.headers.get("content-type") ?? "none"} ` +
            `(circuit stays ${cbGetState()})`,
        );
      }
    } catch (err) {
      logger.debug(`[PDIM] Direct probe error: ${(err as Error).message}`);
    }
  }, DIRECT_PROBE_INTERVAL_MS);

  _directProbeTimer.unref?.(); // don't block process exit
}
