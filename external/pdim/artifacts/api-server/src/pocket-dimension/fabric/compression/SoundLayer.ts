/**
 * The sound layer: makes uncompressed audio (WAV, AIFF, raw samples) smaller
 * without changing a single bit. General compressors barely touch a master,
 * because no two waves are written with the same bytes.
 *
 * It removes three kinds of waste, block by block:
 *  1. loops: a bar that was heard before is only stored as the difference to it;
 *  2. left and right: what both have in common is stored once;
 *  3. waves: each sample is predicted from the ones before it, and only the
 *     small error is stored, with just as many bits as it needs.
 *
 * It works on any piece of a file. Where the samples start is found by looking.
 * Only whole numbers are used, so every machine gets exactly the same result.
 * Both directions are generators that pause now and then, so that nobody else
 * has to wait for a long piece.
 */

const BLOCK = 4096;
const MAX_ORDER = 16;
const COEF_BITS = 14;
const MAX_LOOPS = 6;
const KINDS = [
  { name: "16", bytes: 2, big: false, float: false },
  { name: "24", bytes: 3, big: false, float: false },
  { name: "16be", bytes: 2, big: true, float: false },
  { name: "24be", bytes: 3, big: true, float: false },
  { name: "f32", bytes: 4, big: false, float: true },
] as const;

interface Shape { kind: number; channels: number; phase: number }

// ── Bits ──
class BitWriter {
  bytes = new Uint8Array(1 << 16);
  length = 0;
  #held = 0;
  #count = 0;
  /** Up to 32 bits. */
  put(value: number, bits: number): void {
    if (bits > 16) { this.put(value >>> 16, bits - 16); this.put(value & 0xffff, 16); return; }
    if (!bits) return;
    this.#held = (this.#held << bits) | (value & ((1 << bits) - 1));
    this.#count += bits;
    if (this.length + 4 > this.bytes.length) this.#grow();
    while (this.#count >= 8) { this.#count -= 8; this.bytes[this.length++] = this.#held >>> this.#count; }
    this.#held &= (1 << this.#count) - 1;
  }
  /** `zeros` times 0 and then a 1. */
  unary(zeros: number): void {
    for (; zeros >= 15; zeros -= 15) this.put(0, 15);
    this.put(1, zeros + 1);
  }
  #grow(): void { const next = new Uint8Array(this.bytes.length * 2); next.set(this.bytes); this.bytes = next; }
  finish(): Uint8Array { if (this.#count) this.put(0, 8 - this.#count); return this.bytes.subarray(0, this.length); }
}

class BitReader {
  at = 0;
  #held = 0;
  #count = 0;
  constructor(readonly bytes: Uint8Array) {}
  take(bits: number): number {
    if (bits > 16) return this.take(bits - 16) * 65536 + this.take(16);
    if (!bits) return 0;
    while (this.#count < bits) { this.#held = (this.#held << 8) | (this.bytes[this.at++] ?? 0); this.#count += 8; }
    this.#count -= bits;
    const value = (this.#held >>> this.#count) & ((1 << bits) - 1);
    this.#held &= (1 << this.#count) - 1;
    return value;
  }
  /** Numbers in Rice code: the upper part counted out, the lower `k` bits as they are. */
  rice(out: Int32Array, from: number, to: number, k: number): void {
    const { bytes } = this;
    let at = this.at, held = this.#held, count = this.#count;
    const mask = (1 << k) - 1;
    for (let index = from; index < to; index++) {
      let high = 0;
      while (held === 0) {
        high += count;
        if (at >= bytes.length) throw new Error("Sound layer: the data ends too early");
        held = bytes[at++];
        count = 8;
      }
      const zeros = Math.clz32(held) - (32 - count);
      high += zeros;
      count -= zeros + 1;
      held &= (1 << count) - 1;
      let left = k, low = 0;
      if (k > 16) {
        while (count < k - 16) { held = (held << 8) | bytes[at++]; count += 8; }
        count -= k - 16;
        low = held >>> count;
        held &= (1 << count) - 1;
        left = 16;
      }
      while (count < left) { held = (held << 8) | bytes[at++]; count += 8; }
      count -= left;
      low = (low << left) | (held >>> count);
      held &= (1 << count) - 1;
      const value = ((high << k) | (low & (k > 16 ? -1 >>> (32 - k) : mask))) >>> 0;
      out[index] = (value >>> 1) ^ -(value & 1);
    }
    this.at = at; this.#held = held; this.#count = count;
  }
}

// ── Samples ──
/** The scale (a power of two) with which every float is a whole number of at most 25 bits, or 0. */
function wholeScale(view: DataView, start: number, count: number): number {
  for (const bits of [15, 23]) {
    const scale = 2 ** bits;
    let whole = true;
    for (let index = 0; index < count && whole; index++) {
      const value = view.getFloat32(start + index * 4, true) * scale;
      whole = Number.isInteger(value) && Math.abs(value) < 2 ** 24 && !Object.is(value, -0);
    }
    if (whole) return bits;
  }
  return 0;
}

function readSamples(data: Uint8Array, { kind, channels, phase }: Shape, frames: number, scale: number): Int32Array[] {
  const { bytes, big, float } = KINDS[kind];
  const out = Array.from({ length: channels }, () => new Int32Array(frames));
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength), factor = 2 ** scale;
  for (let channel = 0; channel < channels; channel++) {
    const to = out[channel], step = bytes * channels;
    let at = phase + channel * bytes;
    if (float) for (let n = 0; n < frames; n++, at += step) to[n] = view.getFloat32(at, true) * factor;
    else if (bytes === 2) for (let n = 0; n < frames; n++, at += step) to[n] = big ? (data[at] << 24 >> 16) | data[at + 1] : (data[at + 1] << 24 >> 16) | data[at];
    else for (let n = 0; n < frames; n++, at += step) to[n] = big ? (data[at] << 24 >> 8) | (data[at + 1] << 8) | data[at + 2] : (data[at + 2] << 24 >> 8) | (data[at + 1] << 8) | data[at];
  }
  return out;
}

function writeSamples(out: Uint8Array, { kind, channels, phase }: Shape, samples: Int32Array[], scale: number): void {
  const { bytes, big, float } = KINDS[kind];
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength), factor = 2 ** -scale;
  for (let channel = 0; channel < channels; channel++) {
    const from = samples[channel], step = bytes * channels, frames = from.length;
    let at = phase + channel * bytes;
    if (float) for (let n = 0; n < frames; n++, at += step) view.setFloat32(at, from[n] * factor, true);
    else if (bytes === 2) for (let n = 0; n < frames; n++, at += step) { const v = from[n]; if (big) { out[at] = v >> 8; out[at + 1] = v; } else { out[at] = v; out[at + 1] = v >> 8; } }
    else for (let n = 0; n < frames; n++, at += step) { const v = from[n]; if (big) { out[at] = v >> 16; out[at + 1] = v >> 8; out[at + 2] = v; } else { out[at] = v; out[at + 1] = v >> 8; out[at + 2] = v >> 16; } }
  }
}

/** Finds out whether these bytes are sound, and of which kind. */
function shapeOf(data: Uint8Array): Shape | null {
  if (data.length < 4096) return null;
  const FRAMES = 1024, windows = [0.13, 0.37, 0.61, 0.86];
  let best: Shape | null = null, bestCost = 0.94;
  KINDS.forEach(({ bytes, float }, kind) => {
    for (const channels of [2, 1]) {
      const step = bytes * channels;
      for (let phase = 0; phase < step; phase++) {
        let cost = 0, all = 0;
        for (const place of windows) {
          const start = Math.floor((data.length * place) / step) * step + phase;
          const frames = Math.min(FRAMES, Math.floor((data.length - start) / step));
          if (frames < 8) continue;
          const part = data.subarray(start, start + frames * step);
          if (part.every((byte) => byte === 0)) continue; // silence looks like everything
          const view = new DataView(part.buffer, part.byteOffset, part.byteLength);
          const scale = float ? wholeScale(view, 0, frames * channels) : 0;
          if (float && !scale) { cost = Infinity; break; }
          for (const samples of readSamples(part, { kind, channels, phase: 0 }, frames, scale)) {
            const unused = 2 ** unusedBits([samples]);
            for (let n = 2; n < frames; n++) cost += Math.log2(1 + Math.abs(samples[n] - 2 * samples[n - 1] + samples[n - 2]) / unused) + 1.2;
            all += (frames - 2) * bytes * 8;
          }
        }
        // A tiny lead is chance: two channels read as one look almost as good when both are alike.
        if (all && cost / all < bestCost * (best ? 0.99 : 1)) { bestCost = cost / all; best = { kind, channels, phase }; }
      }
    }
  });
  return best ?? (windows.every((place) => data[Math.floor(data.length * place)] === 0) ? { kind: 0, channels: 2, phase: 0 } : null);
}

/** Lower bits that are never used, as in 16-bit sound stored with 24 bits. */
function unusedBits(samples: Int32Array[]): number {
  let used = 0;
  for (const channel of samples) for (let n = 0; n < channel.length; n++) used |= channel[n];
  return used ? 31 - Math.clz32(used & -used) : 0;
}

// ── Loops ──
let waves: { size: number; cos: Float64Array; sin: Float64Array } | null = null;

/** In-place FFT of size 2^n. */
function* fft(re: Float64Array, im: Float64Array, inverse: boolean): Generator<void, void> {
  const size = re.length;
  for (let i = 1, j = 0; i < size; i++) {
    if (i % 131_072 === 0) yield;
    let bit = size >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  if (waves?.size !== size) {
    const half = size >> 1, cos = new Float64Array(half), sin = new Float64Array(half);
    for (let i = 0; i < half; i++) { const angle = (-2 * Math.PI * i) / size; cos[i] = Math.cos(angle); sin[i] = Math.sin(angle); if (i % 65_536 === 0) yield; }
    waves = { size, cos, sin };
  }
  const { cos, sin } = waves, sign = inverse ? -1 : 1;
  let done = 0;
  for (let length = 2; length <= size; length <<= 1) {
    const middle = length >> 1, step = size / length;
    for (let start = 0; start < size; start += length) {
      // Long rows are cut up, so that no step takes more than a few milliseconds.
      for (let row = 0; row < middle; row += 32_768) {
        const stop = Math.min(middle, row + 32_768);
        for (let k = row, w = row * step; k < stop; k++, w += step) {
          const a = start + k, b = a + middle, s = sin[w] * sign;
          const x = re[b] * cos[w] - im[b] * s, y = re[b] * s + im[b] * cos[w];
          re[b] = re[a] - x; im[b] = im[a] - y; re[a] += x; im[a] += y;
        }
        if ((done += stop - row) >= 131_072) { done = 0; yield; }
      }
    }
  }
}

/** Distances after which the music repeats, the most promising first. This only looks; it decides nothing. */
function* loopDistances(samples: Int32Array[]): Generator<void, number[]> {
  const frames = samples[0].length;
  if (frames < BLOCK * 8) return [];
  const size = 2 ** Math.min(21, Math.floor(Math.log2(frames)));
  const re = new Float64Array(size), im = new Float64Array(size), [left, right] = samples;
  for (let n = 2; n < size; n++) {
    const change = left[n] - 2 * left[n - 1] + left[n - 2] + (right ? right[n] - 2 * right[n - 1] + right[n - 2] : 0);
    re[n] = Math.max(-4000, Math.min(4000, change)); // one loud click must not decide
    if (n % 262_144 === 0) yield;
  }
  yield* fft(re, im, false);
  for (let i = 0; i < size; i++) { re[i] = re[i] * re[i] + im[i] * im[i]; im[i] = 0; if (i % 262_144 === 0) yield; }
  yield* fft(re, im, true);
  waves = null; // several megabytes that are not needed until the next song
  const loudness = re[0] || 1, found: Array<{ lag: number; score: number }> = [];
  // The search wraps around, so every distance has a twin in the upper half.
  for (let lag = 1024; lag <= size / 2; lag++) {
    if (re[lag] < re[lag - 1] || re[lag] < re[lag + 1] || re[lag] < loudness * 0.03) continue;
    found.push({ lag, score: re[lag] / loudness });
  }
  return found.sort((x, y) => y.score - x.score).slice(0, MAX_LOOPS).map(({ lag }) => lag);
}

// ── One block ──
/**
 * What is left of a block after taking away the loop and the other channel.
 * `history` more values before it are needed to predict the first ones.
 */
function signals(samples: Int32Array[], from: number, to: number, history: number, lag: number, mode: number, out: Float64Array[]): void {
  const [left, right] = samples;
  for (let n = from - history, at = 0; n < to; n++, at++) {
    if (n < 0) { out[0][at] = 0; if (right) out[1][at] = 0; continue; }
    const before = lag && n >= lag ? n - lag : -1;
    const l = before >= 0 ? left[n] - left[before] : left[n];
    if (!right) { out[0][at] = l; continue; }
    const r = before >= 0 ? right[n] - right[before] : right[n];
    if (mode === 0) { out[0][at] = l; out[1][at] = r; }
    else if (mode === 1) { out[0][at] = l; out[1][at] = l - r; }
    else if (mode === 2) { out[0][at] = r; out[1][at] = l - r; }
    else { out[0][at] = r + Math.floor((l - r) / 2); out[1][at] = l - r; }
  }
}

const taper = Float64Array.from({ length: BLOCK }, (_, n) => {
  const edge = BLOCK / 5, x = Math.min(n, BLOCK - 1 - n);
  return x < edge ? 0.5 - 0.5 * Math.cos((Math.PI * (x + 0.5)) / edge) : 1;
});

/** Predictors for a block, best first guess per order: whole-number weights and a shift. */
function predictors(signal: Float64Array, history: number, length: number): Array<{ weights: Int32Array; shift: number; error: number }> {
  const windowed = new Float64Array(length), sums = new Float64Array(MAX_ORDER + 1);
  const scale = length === BLOCK ? null : length;
  for (let n = 0; n < length; n++) windowed[n] = signal[history + n] * (scale ? Math.sin((Math.PI * (n + 0.5)) / scale) : taper[n]);
  for (let lag = 0; lag <= MAX_ORDER; lag++) { let sum = 0; for (let n = lag; n < length; n++) sum += windowed[n] * windowed[n - lag]; sums[lag] = sum; }
  if (!(sums[0] > 0)) return [];
  const found: Array<{ weights: Int32Array; shift: number; error: number }> = [];
  let error = sums[0] * (1 + 1e-9);
  const weights = new Float64Array(MAX_ORDER);
  for (let order = 1; order <= MAX_ORDER; order++) {
    let reflection = sums[order];
    for (let k = 0; k < order - 1; k++) reflection -= weights[k] * sums[order - 1 - k];
    reflection /= error;
    const former = weights.slice(0, order - 1);
    for (let k = 0; k < order - 1; k++) weights[k] = former[k] - reflection * former[order - 2 - k];
    weights[order - 1] = reflection;
    error *= 1 - reflection * reflection;
    if (!(error > 0)) break;
    if (![2, 4, 6, 8, 12, 16].includes(order)) continue;
    let largest = 0;
    for (let k = 0; k < order; k++) largest = Math.max(largest, Math.abs(weights[k]));
    const shift = Math.max(0, Math.min(15, COEF_BITS - 1 - Math.ceil(Math.log2(largest + 1e-12) + 1e-9)));
    const whole = new Int32Array(order), limit = 2 ** (COEF_BITS - 1) - 1;
    let carried = 0;
    for (let k = 0; k < order; k++) {
      const exact = weights[k] * 2 ** shift + carried;
      whole[k] = Math.max(-limit - 1, Math.min(limit, Math.round(exact)));
      carried = exact - whole[k];
    }
    found.push({ weights: whole, shift, error: error / length });
  }
  return found;
}

/** Fixed predictors: a flat, straight or bent line through the last samples. */
const LINES = [[], [1], [2, -1], [3, -3, 1], [4, -6, 4, -1]].map((weights) => Int32Array.from(weights));

/** False when an error does not fit into 31 bits. */
function errorsOf(signal: Float64Array, history: number, length: number, weights: Int32Array, shift: number, out: Int32Array): boolean {
  const order = weights.length, scale = 2 ** -shift;
  for (let n = 0; n < length; n++) {
    let sum = 0;
    for (let k = 0, at = history + n - 1; k < order; k++, at--) sum += weights[k] * signal[at];
    const error = signal[history + n] - Math.floor(sum * scale);
    if (error > 0x3fffffff || error < -0x3fffffff) return false;
    out[n] = error;
  }
  return true;
}

const PARTS = [64, 128, 256, 512];
/** The cheapest way to write these errors: bits, and the Rice parameter of each part. */
function plan(errors: Int32Array, length: number): { bits: number; size: number; ks: number[] } {
  let best = { bits: Infinity, size: 0, ks: [] as number[] };
  const smallest = PARTS[0], sums: number[] = [], worst: number[] = [];
  for (let from = 0; from < length; from += smallest) {
    let sum = 0, high = 0;
    for (let n = from; n < Math.min(from + smallest, length); n++) { const v = ((errors[n] << 1) ^ (errors[n] >> 31)) >>> 0; sum += v; if (v > high) high = v; }
    sums.push(sum); worst.push(high);
  }
  PARTS.forEach((size, index) => {
    const step = size / smallest, ks: number[] = [];
    let bits = 0;
    for (let part = 0; part * size < length; part++) {
      let sum = 0;
      for (let k = part * step; k < Math.min((part + 1) * step, sums.length); k++) sum += sums[k];
      const count = Math.min(size, length - part * size), mean = sum / count;
      // Rice code: every number costs 1 + k bits plus its upper part.
      const guess = mean < 1 ? 0 : Math.min(28, Math.floor(Math.log2(mean * 0.7)));
      let k = 0, cost = Infinity;
      for (let tried = Math.max(0, guess - 1); tried <= Math.min(29, guess + 2); tried++) {
        const estimate = count * (1 + tried) + Math.max(0, sum / 2 ** tried - count * (tried ? 0.5 : 0));
        if (estimate < cost) { cost = estimate; k = tried; }
      }
      bits += cost + 5;
      ks.push(k);
    }
    if (bits < best.bits) best = { bits, size: index, ks };
  });
  return best;
}

function writeErrors(writer: BitWriter, errors: Int32Array, length: number, { size, ks }: { size: number; ks: number[] }): void {
  writer.put(size, 2);
  const step = PARTS[size];
  ks.forEach((k, part) => {
    writer.put(k, 5);
    for (let n = part * step; n < Math.min((part + 1) * step, length); n++) {
      const value = ((errors[n] << 1) ^ (errors[n] >> 31)) >>> 0, high = value >>> k;
      if (high < 12 && k <= 3) writer.put((1 << k) | (value & ((1 << k) - 1)), high + 1 + k);
      else { writer.unary(high); writer.put(k > 16 ? value & (-1 >>> (32 - k)) : value & ((1 << k) - 1), k); }
    }
  });
}

/** Null when this is not sound, or when nothing would be gained. */
export function* packSound(data: Uint8Array): Generator<void, Buffer | null> {
  const shape = shapeOf(data);
  if (!shape) return null;
  const { bytes, float } = KINDS[shape.kind], step = bytes * shape.channels;
  const all = Math.floor((data.length - shape.phase) / step), view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // The first and last bytes may be something else: the title and the notes of the file.
  const margin = Math.min(Math.ceil(4096 / step), all >> 2);
  let scale = 0, first = 0, last = all;
  if (float) {
    scale = wholeScale(view, shape.phase, all * shape.channels);
    if (!scale) {
      first = margin;
      last = all - margin;
      scale = wholeScale(view, shape.phase + first * step, (last - first) * shape.channels);
      if (!scale) return null;
    }
  }
  let samples = readSamples(data, { ...shape, phase: shape.phase + first * step }, last - first, scale);
  yield;
  const unused = unusedBits(samples.map((channel) => channel.subarray(margin, channel.length - margin)));
  if (unused) {
    const odd = (n: number) => samples.some((channel) => channel[n] & (2 ** unused - 1));
    const length = samples[0].length;
    let from = 0, to = length;
    for (let n = 0; n < margin; n++) if (odd(n)) from = n + 1;
    for (let n = length - 1; n >= length - margin; n--) if (odd(n)) to = n;
    samples = samples.map((channel) => channel.slice(from, to).map((value) => value >> unused));
    last = first + to;
    first += from;
  }
  const count = last - first, phase = shape.phase + first * step, end = shape.phase + last * step;
  const loops = yield* loopDistances(samples);

  const writer = new BitWriter(), history = MAX_ORDER;
  const buffers = () => samples.map(() => new Float64Array(BLOCK + history));
  const current = buffers();
  const errors = new Int32Array(BLOCK), chosen = new Int32Array(BLOCK);
  const pairs = samples.length === 2 ? [0, 1, 2, 3] : [0];
  for (let from = 0; from < count; from += BLOCK) {
    if (from) yield;
    const to = Math.min(from + BLOCK, count), length = to - from;
    let best = { cost: Infinity, lag: 0, loop: 0, mode: 0 };
    for (let loop = 0; loop <= loops.length; loop++) {
      const lag = loop ? loops[loop - 1] : 0;
      if (lag > from) continue;
      // Rough price of each way to share between left and right.
      signals(samples, from, to, 2, lag, 1, current);
      const roughness = [0, 0, 0, 0];
      const [left, side] = current;
      for (let start = 2; start < length + 2; start += 256) {
        const stop = Math.min(start + 256, length + 2), size = stop - start;
        let L = 0, R = 0, S = 0, M = 0;
        for (let n = start; n < stop; n++) {
          const l = left[n] - 2 * left[n - 1] + left[n - 2];
          L += Math.abs(l);
          if (!side) continue;
          const d = side[n] - 2 * side[n - 1] + side[n - 2];
          S += Math.abs(d); R += Math.abs(l - d); M += Math.abs(l - d / 2);
        }
        const bits = (sum: number) => size * Math.log2(1 + sum / size);
        if (!side) { roughness[0] += bits(L); continue; }
        const l = bits(L), d = bits(S), r = bits(R);
        roughness[0] += l + r; roughness[1] += l + d; roughness[2] += r + d; roughness[3] += bits(M) + d;
      }
      for (const mode of pairs) if (roughness[mode] < best.cost * (loop && !best.loop ? 0.985 : 1)) best = { cost: roughness[mode], lag, loop, mode };
    }
    signals(samples, from, to, history, best.lag, best.mode, current);
    writer.put(best.loop, 3);
    writer.put(best.mode, 2);
    for (const signal of current) {
      const constant = signal[history];
      let same = true;
      for (let n = 1; n < length && same; n++) same = signal[history + n] === constant;
      if (same) { writer.put(0, 1); writer.put((constant << 1 ^ constant >> 31) >>> 0, 32); continue; }
      writer.put(1, 1);
      let cheapest = null as { bits: number; order: number; weights: Int32Array; shift: number; plan: ReturnType<typeof plan> } | null;
      const attempt = (weights: Int32Array, shift: number, line: boolean) => {
        if (!errorsOf(signal, history, length, weights, shift, errors)) return;
        const planned = plan(errors, length), bits = planned.bits + (line ? 0 : 4 + weights.length * COEF_BITS);
        if (cheapest && bits >= cheapest.bits) return;
        cheapest = { bits, order: line ? weights.length : weights.length + 8, weights, shift, plan: planned };
        chosen.set(errors);
      };
      const found = predictors(signal, history, length);
      attempt(LINES[2], 0, true);
      if (found.length) {
        // The expected error tells which orders are worth a real try.
        const price = (item: (typeof found)[number]) => (length / 2) * Math.log2(Math.max(item.error, 1e-3)) + item.weights.length * COEF_BITS;
        for (const item of [...found].sort((a, b) => price(a) - price(b)).slice(0, 2)) attempt(item.weights, item.shift, false);
      }
      if (!cheapest || cheapest.order < 8) for (const line of [0, 1, 3, 4]) attempt(LINES[line], 0, true);
      if (!cheapest) return null; // nothing real sounds like this
      const { order, weights, shift, plan: planned } = cheapest;
      writer.put(order, 5);
      if (order >= 8) { writer.put(shift, 4); for (const weight of weights) writer.put(weight & ((1 << COEF_BITS) - 1), COEF_BITS); }
      writeErrors(writer, chosen, length, planned);
    }
    if (writer.length > data.length) return null;
  }

  const head = data.subarray(0, phase), tail = data.subarray(end);
  const info = Buffer.alloc(16 + loops.length * 4);
  info.writeUInt8(shape.kind, 0); info.writeUInt8(shape.channels, 1); info.writeUInt8(scale, 2); info.writeUInt8(unused, 3);
  info.writeUInt32LE(count, 4); info.writeUInt16LE(head.length, 8); info.writeUInt16LE(tail.length, 10); info.writeUInt8(loops.length, 12);
  loops.forEach((lag, index) => info.writeUInt32LE(lag, 16 + index * 4));
  return Buffer.concat([info, head, tail, writer.finish()]);
}

export function* unpackSound(packed: Uint8Array): Generator<void, Buffer> {
  const info = Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength);
  const kind = info.readUInt8(0), channels = info.readUInt8(1), scale = info.readUInt8(2), unused = info.readUInt8(3);
  const count = info.readUInt32LE(4), headSize = info.readUInt16LE(8), tailSize = info.readUInt16LE(10), loopCount = info.readUInt8(12);
  if (!KINDS[kind] || channels < 1 || channels > 2 || loopCount > MAX_LOOPS || unused > 31) throw new Error("Sound layer: unknown format");
  const loops = Array.from({ length: loopCount }, (_, index) => info.readUInt32LE(16 + index * 4));
  let at = 16 + loopCount * 4;
  const step = KINDS[kind].bytes * channels, out = Buffer.allocUnsafe(headSize + count * step + tailSize);
  info.copy(out, 0, at, at += headSize);
  info.copy(out, out.length - tailSize, at, at += tailSize);
  const reader = new BitReader(info.subarray(at));
  const samples = Array.from({ length: channels }, () => new Int32Array(count));
  const [left, right] = samples, history = MAX_ORDER;
  const current = samples.map(() => new Float64Array(BLOCK + history)), errors = new Int32Array(BLOCK);
  for (let from = 0; from < count; from += BLOCK) {
    if (from) yield;
    const to = Math.min(from + BLOCK, count), length = to - from;
    const loop = reader.take(3), mode = reader.take(2), lag = loop ? loops[loop - 1] : 0;
    if (loop > loopCount || lag > from) throw new Error("Sound layer: a loop points to nothing");
    signals(samples, from, from, history, lag, mode, current);
    for (const signal of current) {
      if (!reader.take(1)) {
        const value = reader.take(32) >>> 0;
        signal.fill((value >>> 1) ^ -(value & 1), history, history + length);
        continue;
      }
      const order = reader.take(5);
      let weights: Int32Array, shift = 0;
      if (order >= 8) {
        shift = reader.take(4);
        weights = new Int32Array(order - 8);
        for (let k = 0; k < weights.length; k++) weights[k] = reader.take(COEF_BITS) << (32 - COEF_BITS) >> (32 - COEF_BITS);
      } else weights = LINES[order];
      if (!weights || weights.length > MAX_ORDER) throw new Error("Sound layer: unknown predictor");
      const size = PARTS[reader.take(2)];
      for (let start = 0; start < length; start += size) reader.rice(errors, start, Math.min(start + size, length), reader.take(5));
      restore(signal, history, length, weights, shift, errors);
    }
    const [a, b] = current;
    for (let n = from, k = history; n < to; n++, k++) {
      let l = a[k];
      if (right) {
        let r = b[k];
        if (mode === 1) r = l - r;
        else if (mode === 2) { const side = r; r = l; l = r + side; }
        else if (mode === 3) { const side = r; r = l - Math.floor(side / 2); l = r + side; }
        right[n] = lag ? r + right[n - lag] : r;
      }
      left[n] = lag ? l + left[n - lag] : l;
    }
  }
  if (unused) for (const channel of samples) for (let n = 0; n < count; n++) channel[n] <<= unused;
  writeSamples(out, { kind, channels, phase: headSize }, samples, scale);
  return out;
}

function restore(signal: Float64Array, history: number, length: number, weights: Int32Array, shift: number, errors: Int32Array): void {
  const order = weights.length, scale = 2 ** -shift;
  if (order === 8) {
    // The most common case, written out because this is what a listener waits for.
    const [a, b, c, d, e, f, g, h] = weights;
    for (let n = 0, at = history; n < length; n++, at++) {
      signal[at] = errors[n] + Math.floor((a * signal[at - 1] + b * signal[at - 2] + c * signal[at - 3] + d * signal[at - 4] +
        e * signal[at - 5] + f * signal[at - 6] + g * signal[at - 7] + h * signal[at - 8]) * scale);
    }
    return;
  }
  for (let n = 0, at = history; n < length; n++, at++) {
    let sum = 0;
    for (let k = 0, from = at - 1; k < order; k++, from--) sum += weights[k] * signal[from];
    signal[at] = errors[n] + Math.floor(sum * scale);
  }
}
