/**
 * Several lossless layers on top of each other.
 *
 * Packing the same bytes with the same method again gains nothing, because the
 * first time has already removed what that method can see. Each layer here looks
 * for something else, and a layer is only kept when it makes the piece smaller:
 *
 *  - sound:   loops, left and right, and the shape of waves (SoundLayer.ts);
 *  - columns: numbers of a fixed width, such as model weights, float audio and
 *             uncompressed pictures: first bytes with first bytes, and so on;
 *  - pattern: repeated words and phrases (zstd and Brotli, whichever is smaller).
 *
 * After each round everything is tried once more on the result, until nothing
 * helps. Before a piece is handed over it is unpacked again and compared byte by
 * byte. If that ever fails, the piece is stored as it is. So whatever goes in
 * comes out again.
 *
 * Layout: "PDLS", version, number of layers, checksum and size of the original,
 * per layer its id, one parameter and the size before it, then the content.
 */
import * as zlib from "node:zlib";
import { promisify } from "node:util";
import { packSound, unpackSound } from "./SoundLayer.js";

const MAGIC = Buffer.from("PDLS");
const VERSION = 1;
const MOST_LAYERS = 6;
const HEAD = 14, PER_LAYER = 6;
/** Packing goes on in short steps, so that other work is never held up for long. */
const STEP_MS = 6;

const SOUND = 1, COLUMNS = 2, CHANGES = 3, ZSTD = 4, BROTLI = 5;
const NAMES: Record<number, string> = { [SOUND]: "sound", [COLUMNS]: "columns", [CHANGES]: "columns of changes", [ZSTD]: "pattern (zstd)", [BROTLI]: "pattern (brotli)" };
interface Layer { id: number; parameter: number; before: number }

type Codec = (data: Uint8Array, options?: unknown) => Promise<Buffer>;
const native = zlib as unknown as Record<string, any>;
const zstd: Codec | null = typeof native.zstdCompress === "function" ? (promisify(native.zstdCompress) as Codec) : null;
const unzstd: Codec | null = typeof native.zstdDecompress === "function" ? (promisify(native.zstdDecompress) as Codec) : null;
const brotli = promisify(zlib.brotliCompress) as Codec, unbrotli = promisify(zlib.brotliDecompress) as Codec;

/** `pace` is the share of the time that may be spent on it: 1 for as fast as possible. */
async function gently<T>(work: Generator<void, T>, pace = 1): Promise<T> {
  for (let since = performance.now(); ;) {
    const step = work.next();
    if (step.done) return step.value;
    const worked = performance.now() - since;
    if (worked < STEP_MS) continue;
    await new Promise<void>((resolve) => { if (pace < 1) setTimeout(resolve, worked * (1 / pace - 1)); else setImmediate(resolve); });
    since = performance.now();
  }
}

// ── Columns ──
const WIDTHS = [2, 3, 4, 6, 8, 12, 16];

function* toColumns(data: Uint8Array, width: number, changes: boolean): Generator<void, Buffer> {
  const out = Buffer.allocUnsafe(data.length), rows = Math.floor(data.length / width);
  let at = 0;
  for (let column = 0; column < width; column++) {
    for (let row = 0, from = column, last = 0; row < rows; row++, from += width) {
      out[at++] = changes ? data[from] - last : data[from];
      last = data[from];
    }
    yield;
  }
  for (let from = rows * width; from < data.length; from++) out[at++] = data[from];
  return out;
}

function* fromColumns(data: Uint8Array, width: number, changes: boolean): Generator<void, Buffer> {
  const out = Buffer.allocUnsafe(data.length), rows = Math.floor(data.length / width);
  let at = 0;
  for (let column = 0; column < width; column++) {
    for (let row = 0, to = column, last = 0; row < rows; row++, to += width) {
      last = changes ? (data[at++] + last) & 255 : data[at++];
      out[to] = last;
    }
    yield;
  }
  for (let to = rows * width; to < data.length; to++) out[to] = data[at++];
  return out;
}

/** Tries the layouts on a few samples and names the best one, if any may beat `share` of the size. */
async function columnsFor(data: Buffer, share: number): Promise<{ width: number; changes: boolean } | null> {
  if (data.length < 1024) return null;
  const size = Math.min(16_128, Math.floor(data.length / 4 / 48) * 48); // a multiple of every width
  const samples = [0.1, 0.4, 0.7].map((place) => { const start = Math.floor(data.length * place); return data.subarray(start, start + size); });
  const price = async (parts: Buffer[]) => (await quick(Buffer.concat(parts))).length;
  // The trial is a quick one; the real thing comes out about a tenth smaller.
  let least = Math.min((await price(samples)) * 0.97, share * size * 3 * 1.12), best: { width: number; changes: boolean } | null = null;
  for (const width of WIDTHS) for (const changes of [false, true]) {
    const cost = await price(samples.map((part) => run(toColumns(part, width, changes))));
    if (cost < least) { least = cost; best = { width, changes }; }
  }
  return best;
}
function run<T>(work: Generator<void, T>): T { for (;;) { const step = work.next(); if (step.done) return step.value; } }

// ── Pattern ──
const level = (value: number) => ({ params: { [native.constants.ZSTD_c_compressionLevel]: value } });
const quality = (value: number, size: number) => ({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: value,
  [zlib.constants.BROTLI_PARAM_LGWIN]: 24, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: size } });
const quick = (data: Buffer): Promise<Buffer> => zstd ? zstd(data, level(1)) : brotli(data, quality(2, data.length));

async function smallestPattern(data: Buffer): Promise<{ id: number; packed: Buffer } | null> {
  if (data.length < 32) return null;
  // Already packed things (MP3, JPEG, the output of the sound layer) are recognised by trying a little of them.
  if (data.length > 65_536) {
    const samples = [0.05, 0.5, 0.9].map((place) => { const start = Math.floor(data.length * place); return data.subarray(start, start + 16_384); });
    const trial = Buffer.concat(samples);
    if ((await quick(trial)).length > trial.length * 0.985) return null;
  }
  const tries: Array<{ id: number; packed: Buffer }> = [];
  await Promise.all([
    zstd && zstd(data, level(19)).then((packed) => tries.push({ id: ZSTD, packed })),
    // Brotli at its best takes seconds per megabyte, so large pieces get less of it.
    (!zstd || data.length <= 1024 * 1024) && brotli(data, quality(data.length <= 1024 * 1024 ? 11 : 9, data.length)).then((packed) => tries.push({ id: BROTLI, packed })),
  ]);
  return tries.sort((a, b) => a.packed.length - b.packed.length)[0] ?? null;
}

const undo = async ({ id, parameter }: Layer, data: Buffer): Promise<Buffer> => {
  if (id === SOUND) return gently(unpackSound(data));
  if (id === COLUMNS || id === CHANGES) return gently(fromColumns(data, parameter, id === CHANGES));
  if (id === BROTLI) return unbrotli(data);
  if (id === ZSTD) {
    if (!unzstd) throw new Error("This piece needs Node 22.15 or newer to be unpacked");
    return unzstd(data);
  }
  throw new Error(`Unknown layer ${id}`);
};

function frame(original: Buffer, layers: Layer[], content: Buffer): Buffer {
  const head = Buffer.alloc(HEAD + layers.length * PER_LAYER);
  MAGIC.copy(head);
  head.writeUInt8(VERSION, 4);
  head.writeUInt8(layers.length, 5);
  head.writeUInt32LE(checksum(original), 6);
  head.writeUInt32LE(original.length, 10);
  layers.forEach(({ id, parameter, before }, index) => {
    head.writeUInt8(id, HEAD + index * PER_LAYER);
    head.writeUInt8(parameter, HEAD + index * PER_LAYER + 1);
    head.writeUInt32LE(before, HEAD + index * PER_LAYER + 2);
  });
  return Buffer.concat([head, content]);
}

let table: Uint32Array | null = null;
/** CRC-32; done by hand where Node does not bring it along. */
function checksum(data: Buffer): number {
  if (typeof native.crc32 === "function") return native.crc32(data) >>> 0;
  table ??= Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  let sum = 0xffffffff;
  for (let n = 0; n < data.length; n++) sum = table[(sum ^ data[n]) & 255] ^ (sum >>> 8);
  return (sum ^ 0xffffffff) >>> 0;
}

function parse(packed: Buffer): { sum: number; size: number; layers: Layer[]; content: Buffer } {
  if (!isLayered(packed) || packed.length < HEAD) throw new Error("This is not a layered piece");
  if (packed[4] !== VERSION) throw new Error(`Unknown version ${packed[4]} of a layered piece`);
  const count = packed[5], start = HEAD + count * PER_LAYER;
  if (count > MOST_LAYERS || packed.length < start) throw new Error("A layered piece is damaged");
  return { sum: packed.readUInt32LE(6), size: packed.readUInt32LE(10), content: packed.subarray(start),
    layers: Array.from({ length: count }, (_, index) => ({ id: packed[HEAD + index * PER_LAYER],
      parameter: packed[HEAD + index * PER_LAYER + 1], before: packed.readUInt32LE(HEAD + index * PER_LAYER + 2) })) };
}

export const isLayered = (data: Uint8Array): boolean => data.length >= 4 && MAGIC.equals(data.subarray(0, 4));
/** The layers of a packed piece, in the order in which they were put on. */
export const layersOf = (packed: Buffer): string[] => parse(packed).layers.map(({ id }) => NAMES[id] ?? `layer ${id}`);

/** One piece after another: several at once would only take turns on the same core. */
let turn: Promise<unknown> = Promise.resolve();

/** Makes `data` as small as these layers can. Never larger than 14 bytes more, never different. */
export function packLayers(data: Buffer, { pace = 1 } = {}): Promise<Buffer> {
  const packed = turn.then(() => pack(data, pace));
  turn = packed.catch(() => {});
  return packed;
}

async function pack(data: Buffer, pace: number): Promise<Buffer> {
  let layers: Layer[] = [], content = data;
  const add = (id: number, packed: Buffer, parameter = 0) => { layers.push({ id, parameter, before: content.length }); content = packed; };

  const special: Array<{ layers: Layer[]; content: Buffer }> = [];
  const start = () => { layers = []; content = data; };
  const sound = data.length >= 4096 ? await gently(packSound(data), pace) : null;
  if (sound && sound.length < data.length) { add(SOUND, sound); special.push({ layers, content }); }
  // Waves hardly ever have a pattern as well, and looking for the best one takes longest.
  if (!special.length || (await quick(data)).length < content.length * 1.3) {
    start();
    const pattern = await smallestPattern(data);
    if (pattern && pattern.packed.length < data.length) add(pattern.id, pattern.packed);
    special.push({ layers, content });
  }
  // Is there something in it that neither of them shows?
  const share = Math.min(...special.map((item) => item.content.length)) / data.length;
  if (share > 1 / 8) {
    const columns = await columnsFor(data, share);
    if (columns) {
      start();
      add(columns.changes ? CHANGES : COLUMNS, await gently(toColumns(data, columns.width, columns.changes), pace), columns.width);
      const rest = await smallestPattern(content);
      if (rest && rest.packed.length < content.length) add(rest.id, rest.packed);
      special.push({ layers, content });
    }
  }
  ({ layers, content } = special.sort((a, b) => a.content.length - b.content.length)[0]);
  // Once more on what came out, for as long as that helps.
  while (layers.length && layers.length < MOST_LAYERS) {
    const more = await smallestPattern(content);
    if (!more || more.packed.length + PER_LAYER > content.length * 0.995) break;
    add(more.id, more.packed);
  }
  if (content.length + HEAD + layers.length * PER_LAYER >= data.length) return frame(data, [], data);

  const packed = frame(data, layers, content);
  try {
    if ((await unpackLayers(packed)).equals(data)) return packed;
  } catch { /* the same answer: not to be trusted */ }
  return frame(data, [], data);
}

export async function unpackLayers(packed: Buffer): Promise<Buffer> {
  const { sum, size, layers, content } = parse(packed);
  let data = content;
  for (const layer of layers.reverse()) {
    data = await undo(layer, data);
    if (data.length !== layer.before) throw new Error("A layered piece is damaged");
  }
  if (data.length !== size || checksum(data) !== sum) throw new Error("A layered piece is damaged");
  return data;
}
