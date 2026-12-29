/**
 * POCKET DIMENSION STORAGE ENGINE
 *
 * A virtualized, infinite-capacity storage system that uses advanced compression,
 * content-addressed chunking, and streaming decompression to create what effectively
 * appears as unlimited storage space within bracket notation.
 *
 * Inspired by the compression techniques used for desktop app installers,
 * "turned up to infinite" - creating a storage pocket dimension within brackets.
 *
 * Features:
 * - Bracket notation access: pocket['path/to/file']
 * - Streaming compression/decompression
 * - Content-addressed storage with deduplication
 * - Recursive compression (dimensions within dimensions)
 * - Delta compression for versioning
 * - Per-pocket encryption
 * - Infinite-like capacity through chunking + cloud storage
 */

import {
  createHash,
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  scryptSync,
} from "crypto";
import { createGunzip } from "zlib";
import { pipeline, Readable, Writable } from "stream";
import { promisify } from "util";
import { EventEmitter } from "events";
import { getPdimClient } from "../lib/pdimClient.js";
import { withCopyLock, type LockStorage } from "../lib/copyLock.js";
import { codecMesh } from "./fabric/compression/CodecMesh.js";
import { tighter, tightenLater, WORTH_TIGHTENING } from "./tightening.js";
import {
  encodeContainer,
  decodeContainer,
  isContainer,
  type ContainerHeader,
} from "./fabric/compression/ContainerFormat.js";

promisify(pipeline);

// ============================================================================
// TYPES & INTERFACES
// ============================================================================

export interface PocketChunk {
  id: string; // Content-addressed hash
  size: number; // Original size
  compressedSize: number;
  compressionRatio: number;
  createdAt: Date;
  accessCount: number;
  lastAccessed: Date;
  encrypted: boolean;
  depth: number; // Recursion depth (dimension within dimension)
  /** Packed with all lossless layers (tightening.ts). */
  layered?: boolean;
  /** Kept once for all pockets of the family. */
  shared?: boolean;
}

export interface PocketMetadata {
  id: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
  totalSize: number;
  compressedSize: number;
  chunkCount: number;
  maxDepth: number;
  encrypted: boolean;
  version: number;
  /** Changes with every saved change, so another process notices it. */
  revision?: string;
  parentDimension?: string; // For nested dimensions
}

export interface PocketEntry {
  path: string;
  type: "file" | "directory" | "dimension";
  size: number;
  compressedSize: number;
  chunks: string[]; // Chunk IDs
  createdAt: Date;
  modifiedAt: Date;
  version: number;
  metadata: Record<string, any>;
}

export interface PocketStats {
  totalEntries: number;
  totalSize: number;
  compressedSize: number;
  compressionRatio: number;
  deduplicationSavings: number;
  nestedDimensions: number;
  maxDepth: number;
  chunkCount: number;
  uniqueChunks: number;
}

export interface PocketDimensionConfig {
  /** Embedded owners inject direct storage to avoid HTTP recursion. */
  storage?: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<unknown>;
    del?(...keys: string[]): Promise<unknown>;
  };
  id: string;
  name: string;
  encryptionKey?: string;
  chunkSize?: number; // Default 1MB
  maxRecursionDepth?: number; // Default 10
  compressionLevel?: number; // 1-9, default 9
  /**
   * Default true: large files are packed again later with several lossless
   * layers, and pockets inside pockets keep one copy of what they have in common.
   */
  layers?: boolean;
  enableDeduplication?: boolean;
  enableVersioning?: boolean;
  storagePath?: string;
}

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parsePocketDate(value: unknown, field: string): Date {
  const date = new Date(value as string);
  if (
    (typeof value !== "string" && !(value instanceof Date)) ||
    !Number.isFinite(date.getTime())
  ) {
    throw new Error(`invalid ${field}`);
  }
  return date;
}

function parsePocketMetadata(raw: string, expectedId: string): PocketMetadata {
  const value: unknown = JSON.parse(raw);
  if (
    !isRecord(value) ||
    value.id !== expectedId ||
    typeof value.name !== "string" ||
    typeof value.encrypted !== "boolean" ||
    !Number.isSafeInteger(value.version) ||
    value.version < 1 ||
    !["totalSize", "compressedSize", "chunkCount", "maxDepth"].every(
      (field) =>
        typeof value[field] === "number" &&
        Number.isFinite(value[field]) &&
        value[field] >= 0,
    )
  ) {
    throw new Error("invalid pocket metadata shape");
  }
  return {
    ...(value as PocketMetadata),
    createdAt: parsePocketDate(value.createdAt, "metadata.createdAt"),
    updatedAt: parsePocketDate(value.updatedAt, "metadata.updatedAt"),
  };
}

function parsePocketIndex(raw: string): {
  entries: Map<string, PocketEntry>;
  chunks: Map<string, PocketChunk>;
} {
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || !isRecord(value.entries) || !isRecord(value.chunks)) {
    throw new Error("invalid pocket index root");
  }

  const entries = new Map<string, PocketEntry>();
  for (const [key, candidate] of Object.entries(value.entries)) {
    if (
      !isRecord(candidate) ||
      candidate.path !== key ||
      !["file", "directory", "dimension"].includes(candidate.type) ||
      !Array.isArray(candidate.chunks) ||
      !candidate.chunks.every((id: unknown) => typeof id === "string") ||
      !isRecord(candidate.metadata) ||
      !["size", "compressedSize", "version"].every(
        (field) =>
          typeof candidate[field] === "number" &&
          Number.isFinite(candidate[field]) &&
          candidate[field] >= 0,
      )
    ) {
      throw new Error(`invalid pocket entry ${JSON.stringify(key)}`);
    }
    entries.set(key, {
      ...(candidate as PocketEntry),
      createdAt: parsePocketDate(candidate.createdAt, `${key}.createdAt`),
      modifiedAt: parsePocketDate(candidate.modifiedAt, `${key}.modifiedAt`),
    });
  }

  const chunks = new Map<string, PocketChunk>();
  for (const [key, candidate] of Object.entries(value.chunks)) {
    if (
      !isRecord(candidate) ||
      candidate.id !== key ||
      typeof candidate.encrypted !== "boolean" ||
      !["size", "compressedSize", "compressionRatio", "accessCount", "depth"].every(
        (field) =>
          typeof candidate[field] === "number" &&
          Number.isFinite(candidate[field]) &&
          candidate[field] >= 0,
      )
    ) {
      throw new Error(`invalid pocket chunk ${JSON.stringify(key)}`);
    }
    chunks.set(key, {
      ...(candidate as PocketChunk),
      createdAt: parsePocketDate(candidate.createdAt, `${key}.createdAt`),
      lastAccessed: parsePocketDate(candidate.lastAccessed, `${key}.lastAccessed`),
    });
  }
  for (const [path, entry] of entries) {
    if (entry.chunks.some((id) => !chunks.has(id))) {
      throw new Error(`pocket entry ${JSON.stringify(path)} references a missing chunk`);
    }
  }
  return { entries, chunks };
}

/**
 * Recently used stored bytes. One limit covers every pocket: without it each
 * uploaded song stayed in memory until the app ran out and was replaced.
 */
const CHUNK_CACHE_BYTES = 128 * 1024 * 1024;
const chunkCache = new Map<string, Buffer>();
/** For storage that only this program uses: changes to shared chunks one after another. */
const familyTurns = new WeakMap<object, Promise<unknown>>();
let chunkCacheBytes = 0;

function forgetChunk(key: string): void {
  chunkCacheBytes -= chunkCache.get(key)?.length ?? 0;
  chunkCache.delete(key);
}

function rememberChunk(key: string, data: Buffer): void {
  forgetChunk(key);
  if (data.length > CHUNK_CACHE_BYTES / 3) return;
  chunkCache.set(key, data);
  chunkCacheBytes += data.length;
  for (const oldest of chunkCache.keys()) {
    if (chunkCacheBytes <= CHUNK_CACHE_BYTES) break;
    forgetChunk(oldest);
  }
}

export const chunkCacheSize = () => chunkCacheBytes;
let pocketCount = 0;

// ============================================================================
// POCKET DIMENSION CORE ENGINE
// ============================================================================

export class PocketDimension extends EventEmitter {
  private id: string;
  private name: string;
  private encryptionKey: Buffer | null = null;
  private chunkSize: number;
  private maxRecursionDepth: number;
  private compressionLevel: number;
  private readonly layers: boolean;
  /** The outermost pocket. All pockets inside it share their duplicates. */
  private family: string;
  private enableDeduplication: boolean;
  private enableVersioning: boolean;
  private storagePath: string;

  // In-memory indices (would be persisted in production)
  private chunks: Map<string, PocketChunk> = new Map();
  private entries: Map<string, PocketEntry> = new Map();
  private readonly cachePrefix = `${++pocketCount}:`;
  /** Chunks that are saved but not yet part of a saved entry. */
  private readonly unclaimed = new Map<string, number>();
  private changes: Promise<unknown> = Promise.resolve();
  /** Whether the store already knows this pocket, and its key. */
  private known = false;
  private keySaved = false;
  private nestedDimensions: Map<string, PocketDimension> = new Map();

  private metadata: PocketMetadata;
  private isOpen: boolean = false;
  private currentDepth: number = 0;
  private rawEncryptionKey: string | null = null; // Store raw key for persistence

  constructor(config: PocketDimensionConfig) {
    super();
    this.storage = config.storage;

    this.id = config?.id;
    this.name = config?.name;
    this.chunkSize = config?.chunkSize || 1024 * 1024; // 1MB default
    this.maxRecursionDepth = config?.maxRecursionDepth || 10;
    this.compressionLevel = config?.compressionLevel || 9;
    this.layers = config?.layers ?? true;
    this.family = this.id;
    this.enableDeduplication = config?.enableDeduplication ?? true;
    this.enableVersioning = config?.enableVersioning ?? true;
    this.storagePath = config?.storagePath || "./pocket-dimensions";

    if (config?.encryptionKey) {
      this.rawEncryptionKey = config?.encryptionKey;
      this.encryptionKey = scryptSync(
        config?.encryptionKey,
        "pocket-dimension-salt",
        32,
      );
    }

    this.metadata = {
      id: this.id,
      name: this.name,
      createdAt: new Date(),
      updatedAt: new Date(),
      totalSize: 0,
      compressedSize: 0,
      chunkCount: 0,
      maxDepth: 0,
      encrypted: !!this.encryptionKey,
      version: 1,
    };
  }

  private readonly storage?: PocketDimensionConfig["storage"];
  private get backingStore() {
    return this.storage ?? getPdimClient();
  }

  // ============================================================================
  // BRACKET NOTATION ACCESS - The Magic Happens Here
  // ============================================================================

  /**
   * Creates a Proxy that allows bracket notation access to the pocket dimension
   * Usage: pocket['path/to/file'] or pocket['nested/dimension']['deeper/path']
   */
  public asBracketAccessor(): PocketBracketAccessor {
    return new Proxy(this, {
      get: (target, prop: string) => {
        if (typeof prop === "string") {
          // Check if this is a nested dimension
          if (target?.nestedDimensions.has(prop)) {
            return target?.nestedDimensions.get(prop)!.asBracketAccessor();
          }
          // Check if this is an existing entry
          if (target?.entries.has(prop)) {
            return target?.read(prop);
          }
          // Return accessor for creating new entry
          return {
            write: (data: Buffer | string) => target?.write(prop, data),
            read: () => target?.read(prop),
            delete: () => target?.delete(prop),
            exists: () => target?.exists(prop),
            createDimension: (config?: Partial<PocketDimensionConfig>) =>
              target?.createNestedDimension(prop, config),
          };
        }
        return Reflect.get(target, prop);
      },
      set: (target, prop: string, value: Buffer | string) => {
        if (typeof prop === "string") {
          target?.write(prop, value);
          return true;
        }
        return Reflect.set(target, prop, value);
      },
    }) as unknown as PocketBracketAccessor;
  }

  // ============================================================================
  // CORE OPERATIONS
  // ============================================================================

  async open(): Promise<void> {
    if (this.isOpen) return;

    // A null GET is the only authoritative "new pocket" signal. Parse and
    // validate a complete snapshot before mutating any in-memory state; a
    // network error, malformed record, or half-written metadata/index pair
    // must fail closed rather than becoming an empty pocket that later
    // overwrites the recoverable records.
    try {
      const metaRaw = await this.backingStore.get(
        `pdim:meta:${this.id}:metadata`,
      );
      const indexRaw = await this.backingStore.get(
        `pdim:meta:${this.id}:index`,
      );
      if (metaRaw === null) {
        if (indexRaw !== null) {
          throw new Error("pocket index exists without metadata");
        }
        this.known = false;
        this.entries = new Map();
        this.chunks = new Map();
      } else {
        const metadata = parsePocketMetadata(metaRaw, this.id);
        // The metadata of a new pocket is saved before its first index. Only a
        // pocket that never held anything may be without one.
        if (indexRaw === null && !(metadata.revision && metadata.chunkCount === 0 && metadata.totalSize === 0)) {
          throw new Error("pocket metadata exists without index");
        }
        const index = indexRaw === null
          ? { entries: new Map<string, PocketEntry>(), chunks: new Map<string, PocketChunk>() }
          : parsePocketIndex(indexRaw);

        if (metadata.encrypted && !this.keySaved) {
          // The saved key opened everything written so far. A key given by the
          // caller may be a new one, and must not replace it.
          const keyRaw = await this.backingStore.get(
            `pdim:meta:${this.id}:keyfile`,
          );
          if (keyRaw === null && !this.encryptionKey) {
            throw new Error("encrypted pocket is missing its keyfile");
          }
          if (keyRaw !== null) {
            const keyInfo: unknown = JSON.parse(keyRaw);
            if (
              !isRecord(keyInfo) ||
              typeof keyInfo.key !== "string" ||
              keyInfo.key.length === 0
            ) {
              throw new Error("encrypted pocket keyfile is invalid");
            }
            if (keyInfo.key !== this.rawEncryptionKey) {
              this.encryptionKey = scryptSync(keyInfo.key, "pocket-dimension-salt", 32);
              this.rawEncryptionKey = keyInfo.key;
            }
            this.keySaved = true;
          }
        }

        this.known = true;
        this.metadata = metadata;
        this.entries = index.entries;
        this.chunks = index.chunks;
      }
    } catch (error) {
      throw new Error(
        `Failed to open pocket dimension ${this.id}: stored metadata/index is unavailable or corrupt`,
        { cause: error },
      );
    }

    this.isOpen = true;
    this.emit("opened", { id: this.id, name: this.name });
  }

  async close(): Promise<void> {
    if (!this.isOpen) return;

    // Every change is saved as it is made. Saving again here would put back an
    // old index over changes that another process made in the meantime.
    await this.changes;

    // Close nested dimensions
    for (const [, nested] of this.nestedDimensions) {
      await nested?.close();
    }

    this.isOpen = false;
    this.emit("closed", { id: this.id });
  }

  /** Fabric callers hold the database fence while refreshing shared backing state. */
  async refresh(): Promise<void> {
    await this.inTurn(async () => {
      this.isOpen = false;
      await this.open();
    });
  }

  /** Every save writes the whole index, so changes go one after another. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.changes.then(work);
    this.changes = turn.catch(() => undefined);
    return turn;
  }

  /**
   * Make one change on top of what is saved now. The app runs in several copies
   * that use the same pocket: the one with the older index would otherwise drop
   * the files that another one just saved, also at the very same moment.
   */
  private change<T>(work: () => Promise<T>): Promise<T> {
    // A storage of its own (fabric nodes) has a fence of its own.
    const alone = (change: () => Promise<T>) => this.storage ? change() : withCopyLock(getPdimClient() as unknown as LockStorage, `pocket:${this.id}`, change);
    return this.inTurn(() => alone(async () => {
      await this.catchUp();
      try {
        return await work();
      } catch (error) {
        // Memory may now hold a change that was never saved.
        this.isOpen = false;
        throw error;
      }
    }));
  }

  private async catchUp(): Promise<void> {
    if (this.isOpen) {
      const raw = await this.backingStore.get(`pdim:meta:${this.id}:metadata`);
      const saved: unknown = raw === null ? null : JSON.parse(raw);
      if (isRecord(saved) ? this.known && saved.revision === this.metadata.revision : !this.known) return;
      this.isOpen = false;
    }
    await this.open();
  }

  private async persistMetadata(): Promise<void> {
    const metadataKey = `pdim:meta:${this.id}:metadata`;
    // First the key, then what it opens. A crash in between leaves nothing
    // that can no longer be read.
    if (this.rawEncryptionKey && !this.keySaved) {
      await this.backingStore.set(
        `pdim:meta:${this.id}:keyfile`,
        JSON.stringify({
          key: this.rawEncryptionKey,
          createdAt: new Date().toISOString(),
        }),
      );
      this.keySaved = true;
    }
    this.metadata.encrypted = !!this.encryptionKey;
    this.metadata.revision = randomUUID();
    if (!this.known) {
      await this.backingStore.set(
        metadataKey,
        JSON.stringify({ ...this.metadata, revision: randomUUID(), totalSize: 0, compressedSize: 0, chunkCount: 0 }),
      );
      this.known = true;
    }

    await this.backingStore.set(
      `pdim:meta:${this.id}:index`,
      JSON.stringify({
        entries: Object.fromEntries(this.entries),
        chunks: Object.fromEntries(this.chunks),
      }),
    );
    // The new revision comes last: who sees it also sees the new index.
    await this.backingStore.set(metadataKey, JSON.stringify(this.metadata));
  }

  // ============================================================================
  // WRITE OPERATIONS - Streaming Compression + Chunking
  // ============================================================================

  async write(
    entryPath: string,
    data: Buffer | string,
    options?: { depth?: number },
  ): Promise<PocketEntry> {
    if (!this.isOpen) await this.open();

    const buffer = typeof data === "string" ? Buffer?.from(data) : data;
    const depth = options?.depth || 0;

    if (depth > this.maxRecursionDepth) {
      throw new Error(
        `Maximum recursion depth (${this.maxRecursionDepth}) exceeded - dimension inception limit reached`,
      );
    }

    const originalSize = buffer?.length;
    const pieces: Buffer[] = [];
    for (let offset = 0; offset < buffer.length; offset += this.chunkSize) {
      pieces.push(buffer.subarray(offset, Math.min(offset + this.chunkSize, buffer.length)));
    }
    const ids = pieces.map((piece) => this.hashContent(piece));
    for (const id of ids) this.unclaimed.set(id, (this.unclaimed.get(id) ?? 0) + 1);

    let entry: PocketEntry;
    try {
      // The slow part, so that a large file does not hold up the others.
      const key = this.encryptionKey;
      const prepared = new Map<string, PocketChunk>();
      for (const [index, piece] of pieces.entries()) {
        const id = ids[index];
        if (!prepared.has(id) && !(this.enableDeduplication && this.chunks.has(id))) {
          prepared.set(id, await this.processChunk(id, piece, depth));
        }
      }

      entry = await this.change(async () => {
        let compressedSize = 0;
        for (const [index, piece] of pieces.entries()) {
          const id = ids[index];
          const existing = this.enableDeduplication ? this.chunks.get(id) : undefined;
          if (existing) {
            existing.accessCount++;
            existing.lastAccessed = new Date();
          }
          // A chunk that was there a moment ago may have been deleted since.
          const ready = this.encryptionKey === key ? prepared.get(id) : undefined;
          const chunk = existing ?? ready ?? await this.processChunk(id, piece, depth);
          this.chunks.set(id, chunk);
          compressedSize += chunk.compressedSize;
        }
        const previous = this.entries.get(entryPath);
        const saved: PocketEntry = {
          path: entryPath,
          type: "file",
          size: originalSize,
          compressedSize,
          chunks: ids,
          createdAt: previous?.createdAt ?? new Date(),
          modifiedAt: new Date(),
          version: (previous?.version || 0) + 1,
          metadata: {},
        };
        this.entries.set(entryPath, saved);
        this.updateMetadata();
        await this.persistMetadata();
        return saved;
      });
    } finally {
      for (const id of ids) {
        const left = (this.unclaimed.get(id) ?? 1) - 1;
        if (left > 0) this.unclaimed.set(id, left);
        else this.unclaimed.delete(id);
      }
    }

    if (this.layers && originalSize >= WORTH_TIGHTENING) tightenLater(() => this.tightenFile(entryPath));

    this.emit("written", {
      path: entryPath,
      size: originalSize,
      compressedSize: entry.compressedSize,
    });

    return entry;
  }

  /** Packs the pieces of a saved file once more with all lossless layers. Readers never notice. */
  async tightenFile(entryPath: string, pace?: number): Promise<void> {
    const sizes = new Map<string, number>();
    for (const id of new Set(this.entries.get(entryPath)?.chunks)) {
      const chunk = this.chunks.get(id);
      if (!chunk || chunk.layered || chunk.size < 4096) continue;
      const packed = await tighter(await this.readChunk(id), chunk.compressedSize, pace);
      if (!packed) { sizes.set(id, chunk.compressedSize); continue; }
      const data = chunk.encrypted ? this.encrypt(packed) : packed;
      await this.change(async () => {
        // Deleted or replaced in the meantime: then there is nothing to do.
        const present = this.chunks.get(id);
        if (!present || !(await this.replaceChunk(present, data))) return;
        forgetChunk(this.cachePrefix + id);
        sizes.set(id, data.length);
      });
    }
    if (!sizes.size) return;
    await this.change(async () => {
      for (const [id, size] of sizes) {
        const chunk = this.chunks.get(id);
        if (chunk) Object.assign(chunk, { layered: true, compressedSize: size, compressionRatio: chunk.size / (size || 1) });
      }
      for (const entry of this.entries.values()) {
        if (entry.chunks.some((id) => sizes.has(id))) entry.compressedSize = entry.chunks.reduce((sum, id) => sum + (this.chunks.get(id)?.compressedSize ?? 0), 0);
      }
      this.updateMetadata();
      await this.persistMetadata();
    });
  }

  // ── One copy for all pockets of a family ──
  // Which pockets need a shared chunk is written down before they rely on it and
  // struck off only after they have let go, so a crash can leave too much behind
  // but never too little.

  private sharing(): boolean {
    return this.layers && this.enableDeduplication && (this.currentDepth > 0 || this.metadata.maxDepth > 0);
  }

  private chunkKey(id: string, shared = this.chunks.get(id)?.shared): string {
    return shared ? `pdim:chunk:${this.familyKey()}:${id}` : `pdim:chunk:${this.id}:${id}`;
  }

  /** Bytes that were locked with another key are of no use to anyone else. */
  private familyKey(): string {
    return `${this.family}//${this.encryptionKey ? createHash("sha256").update(this.encryptionKey).digest("hex").slice(0, 16) : "open"}`;
  }

  private async inFamily<T>(id: string, work: (owners: string[], save: (owners: string[]) => Promise<void>) => Promise<T>): Promise<T> {
    const key = `pdim:owners:${this.familyKey()}:${id}`, store = this.backingStore;
    const run = async () => {
      const raw = await store.get(key), owners: unknown = raw === null ? [] : JSON.parse(raw);
      if (!Array.isArray(owners)) throw new Error("invalid list of owners of a shared chunk");
      return work(owners, async (next) => { if (next.length || !store.del) await store.set(key, JSON.stringify(next)); else await store.del(key); });
    };
    if (!this.storage) return withCopyLock(getPdimClient() as unknown as LockStorage, `family:${this.familyKey()}:${id}`, run);
    const before = familyTurns.get(this.storage) ?? Promise.resolve(), turn = before.then(run);
    familyTurns.set(this.storage, turn.catch(() => {}));
    return turn;
  }

  /** Saves a chunk for the whole family, or finds that it is already there. */
  private saveShared(id: string, pack: () => Promise<Buffer>): Promise<Buffer> {
    return this.inFamily(id, async (owners, save) => {
      const key = this.chunkKey(id, true), present = owners.length ? await this.backingStore.get(key) : null;
      await save([...new Set([...owners, this.id])]);
      if (present !== null) return Buffer.from(present, "base64");
      const data = await pack();
      await this.backingStore.set(key, data.toString("base64"));
      return data;
    });
  }

  private async removeChunk(id: string, shared: boolean): Promise<void> {
    if (!shared) { await this.backingStore.del!(this.chunkKey(id, false)); return; }
    await this.inFamily(id, async (owners, save) => {
      const left = owners.filter((owner) => owner !== this.id);
      if (!left.length) await this.backingStore.del!(this.chunkKey(id, true));
      await save(left);
    });
  }

  private async replaceChunk(chunk: PocketChunk, data: Buffer): Promise<boolean> {
    const replace = async () => { await this.backingStore.set(this.chunkKey(chunk.id, chunk.shared), data.toString("base64")); return true; };
    return chunk.shared ? this.inFamily(chunk.id, async (owners) => owners.includes(this.id) && replace()) : replace();
  }

  /** Compress, encrypt and save one chunk. The index learns about it later. */
  private async processChunk(
    hash: string,
    data: Buffer,
    depth: number,
  ): Promise<PocketChunk> {
    const pack = async () => {
      const compressed = await this.compress(data);
      return this.encryptionKey ? this.encrypt(compressed) : compressed;
    };
    const shared = this.sharing();
    const finalData = shared ? await this.saveShared(hash, pack) : await pack();
    if (!shared) await this.persistChunk(hash, finalData);
    rememberChunk(this.cachePrefix + hash, finalData);

    return {
      id: hash,
      size: data.length,
      compressedSize: finalData.length,
      compressionRatio: data.length / finalData?.length,
      createdAt: new Date(),
      accessCount: 1,
      lastAccessed: new Date(),
      encrypted: !!this.encryptionKey,
      depth,
      ...(shared ? { shared } : {}),
    };
  }

  private async persistChunk(id: string, data: Buffer): Promise<void> {
    await this.backingStore.set(this.chunkKey(id, false), data?.toString("base64"));
  }

  // ============================================================================
  // READ OPERATIONS - Streaming Decompression
  // ============================================================================

  /** A file of the tree and its size. Any part of it can be read without unpacking the rest. */
  async openFile(entryPath: string): Promise<{ size: number; pieces(start?: number, end?: number): AsyncGenerator<Buffer> }> {
    const entry = await this.find(entryPath);
    return { size: entry.size, pieces: (start = 0, end = entry.size) => this.pieces(entry, start, end) };
  }

  private async *pieces(entry: PocketEntry, start: number, end: number): AsyncGenerator<Buffer> {
    let at = 0;
    for (const id of entry.chunks) {
      if (at >= end) return;
      const size = this.chunks.get(id)?.size;
      if (size !== undefined && at + size <= start) {
        at += size;
        continue;
      }
      const piece = await this.readChunk(id);
      const part = piece.subarray(Math.max(0, start - at), Math.min(piece.length, end - at));
      at += piece.length;
      if (part.length) yield part;
    }
  }

  private async find(entryPath: string): Promise<PocketEntry> {
    if (!this.isOpen) await this.open();

    let entry = this.entries.get(entryPath);
    if (!entry) {
      // Another process may have saved it after this one read the index.
      if (await this.has(entryPath)) entry = this.entries.get(entryPath);
    }
    if (!entry) {
      throw Object.assign(new Error(`Entry not found in pocket dimension: ${entryPath}`), { code: "ENOENT" });
    }
    return entry;
  }

  async read(entryPath: string): Promise<Buffer> {
    const entry = await this.find(entryPath);
    const chunks: Buffer[] = [];

    for (const chunkId of entry?.chunks ?? []) {
      const chunkData = await this.readChunk(chunkId);
      chunks?.push(chunkData);
    }

    this.emit("read", { path: entryPath, size: entry.size });

    return Buffer?.concat(chunks);
  }

  private async readChunk(id: string): Promise<Buffer> {
    // Check in-memory cache first
    let data = chunkCache.get(this.cachePrefix + id);

    if (!data) {
      const encoded = await this.backingStore.get(this.chunkKey(id));
      if (!encoded) {
        throw new Error(`Chunk not found in PDIM: ${id}`);
      }
      data = Buffer?.from(encoded, "base64");
      rememberChunk(this.cachePrefix + id, data);
    }

    // Decrypt if needed
    const chunk = this.chunks.get(id);
    const decrypted = (chunk?.encrypted ?? this.encryptionKey) ? this.decrypt(data) : data;

    // Decompress
    const decompressed = await this.decompress(decrypted);

    // Update access stats
    if (chunk) {
      chunk.accessCount++;
      chunk.lastAccessed = new Date();
    }

    return decompressed;
  }

  async readStream(entryPath: string): Promise<Readable> {
    return Readable.from((await this.openFile(entryPath)).pieces(), { objectMode: false });
  }

  // ============================================================================
  // NESTED DIMENSIONS - Dimensions Within Dimensions (Inception!)
  // ============================================================================

  async createNestedDimension(
    dimensionPath: string,
    config?: Partial<PocketDimensionConfig>,
  ): Promise<PocketDimension> {
    if (!this.isOpen) await this.open();

    if (this.currentDepth >= this.maxRecursionDepth) {
      throw new Error(
        `Maximum dimension nesting depth (${this.maxRecursionDepth}) reached - cannot go deeper into the pocket dimension`,
      );
    }

    const nested = new PocketDimension({
      storage: this.storage,
      id: `${this.id}/${dimensionPath}`,
      name: dimensionPath,
      encryptionKey: config?.encryptionKey ?? this.rawEncryptionKey ?? undefined,
      chunkSize: config?.chunkSize || this.chunkSize,
      maxRecursionDepth: config?.maxRecursionDepth || this.maxRecursionDepth,
      compressionLevel: config?.compressionLevel || this.compressionLevel,
      layers: config?.layers ?? this.layers,
      enableDeduplication:
        config?.enableDeduplication ?? this.enableDeduplication,
      enableVersioning: config?.enableVersioning ?? this.enableVersioning,
      storagePath: this.storagePath,
    });

    (nested as unknown as Record<string, unknown>).currentDepth =
      this.currentDepth + 1;
    nested.family = this.family;
    const nestedMetadata = (nested as unknown as { metadata?: Record<string, unknown> })
      .metadata;
    if (nestedMetadata) nestedMetadata.parentDimension = this.id;

    await nested?.open();
    this.nestedDimensions.set(dimensionPath, nested);

    if (this.entries.get(dimensionPath)?.type === "dimension") return nested;

    // Create directory entry
    const entry: PocketEntry = {
      path: dimensionPath,
      type: "dimension",
      size: 0,
      compressedSize: 0,
      chunks: [],
      createdAt: new Date(),
      modifiedAt: new Date(),
      version: 1,
      metadata: { dimensionId: nested.id },
    };

    await this.change(async () => {
      this.entries.set(dimensionPath, entry);
      this.metadata.maxDepth = Math.max(
        this.metadata.maxDepth,
        this.currentDepth + 1,
      );
      await this.persistMetadata();
    });

    this.emit("dimensionCreated", {
      path: dimensionPath,
      depth: this.currentDepth + 1,
    });

    return nested;
  }

  getNestedDimension(path: string): PocketDimension | undefined {
    return this.nestedDimensions.get(path);
  }

  // ============================================================================
  // UTILITY OPERATIONS
  // ============================================================================

  exists(entryPath: string): boolean {
    return this.entries.has(entryPath);
  }

  /** Like exists(), but also sees what another process saved. */
  async has(entryPath: string): Promise<boolean> {
    if (!this.isOpen) await this.open();
    if (!this.exists(entryPath)) await this.inTurn(() => this.catchUp());
    return this.exists(entryPath);
  }

  delete(entryPath: string): Promise<boolean> {
    return this.change(() => this.deleteEntry(entryPath));
  }

  private async deleteEntry(entryPath: string): Promise<boolean> {
    const entry = this.entries.get(entryPath);
    const store = this.backingStore;
    const reclaim = !this.enableVersioning && typeof store.del === "function";
    const journal = `pdim:delete:${this.id}:${createHash("sha256").update(entryPath).digest("hex")}`;
    const pendingRaw = reclaim ? await store.get(journal) : null;
    let pending: string[] = [];
    if (pendingRaw !== null) {
      const decoded: unknown = JSON.parse(pendingRaw);
      if (!Array.isArray(decoded) || !decoded.every(id => typeof id === "string")) throw new Error("Invalid pocket deletion journal");
      pending = decoded;
    }
    if (!entry && pendingRaw === null) return false;
    if (reclaim && entry) {
      pending = [...new Set([...pending, ...entry.chunks])];
      await store.set(journal, JSON.stringify(pending));
    }
    if (entry?.type === "dimension") {
      const nested = this.nestedDimensions.get(entryPath);
      if (nested) { await nested.close(); this.nestedDimensions.delete(entryPath); }
    }
    this.entries.delete(entryPath);
    // After a crash nobody knows any more where a chunk was kept, so both places are cleared.
    const places = new Map(pending.map((id) => [id, this.chunks.has(id) ? [this.chunks.get(id)!.shared === true] : [true, false]]));
    const liveChunks = new Set([...this.unclaimed.keys(), ...[...this.entries.values()].flatMap(value => value.chunks)]);
    if (reclaim) {
      for (const id of pending) {
        if (!liveChunks.has(id)) { this.chunks.delete(id); forgetChunk(this.cachePrefix + id); }
      }
    }
    this.updateMetadata();
    await this.persistMetadata();
    if (reclaim) {
      for (const id of pending) {
        if (!liveChunks.has(id)) for (const shared of places.get(id)!) await this.removeChunk(id, shared);
      }
      await store.del!(journal);
    }
    this.emit("deleted", { path: entryPath });
    return true;
  }

  async list(prefix?: string): Promise<PocketEntry[]> {
    if (!this.isOpen) await this.open();

    const results: PocketEntry[] = [];

    for (const [path, entry] of this.entries) {
      if (!prefix || path?.startsWith(prefix)) {
        results?.push(entry);
      }
    }

    return results;
  }

  getStats(): PocketStats {
    let uniqueChunks = 0;
    let duplicateRefs = 0;

    for (const chunk of this.chunks.values()) {
      uniqueChunks++;
      duplicateRefs += chunk?.accessCount - 1;
    }

    const deduplicationSavings =
      duplicateRefs > 0
        ? (duplicateRefs / (uniqueChunks + duplicateRefs)) * 100
        : 0;

    return {
      totalEntries: this.entries.size,
      totalSize: this.metadata.totalSize,
      compressedSize: this.metadata.compressedSize,
      compressionRatio:
        this.metadata.totalSize > 0
          ? this.metadata.totalSize / this.metadata.compressedSize
          : 0,
      deduplicationSavings,
      nestedDimensions: this.nestedDimensions.size,
      maxDepth: this.metadata.maxDepth,
      chunkCount: this.chunks.size,
      uniqueChunks,
    };
  }

  // ============================================================================
  // COMPRESSION ENGINE
  // ============================================================================

  /**
   * Compresses a chunk with the real codec mesh (zstd/xz/store, chosen per
   * AwarenessProfiler + size) instead of plain gzip, wrapped in the PDCF
   * container envelope (see ContainerFormat.ts) so the codec, dictionary id,
   * and block layout travel with the bytes.
   *
   * The PDCF magic prefix ("PDCF") is what lets decompress() tell a
   * newly-written chunk apart from a legacy gzip chunk (magic 0x1f 0x8b) by
   * its own leading bytes — no separate schema/version field is needed, and
   * no migration of already-stored chunks is required.
   *
   * contentClass is "unknown" because PocketDimension only ever sees raw
   * chunk bytes here — callers never pass a filename/MIME hint down to this
   * layer — so claiming a more specific class would not be honest.
   */
  private async compress(data: Buffer): Promise<Buffer> {
    const result = await codecMesh.compress(data, { contentClass: "unknown" });

    const header: ContainerHeader = {
      profile: "lossless-max-dedup",
      contentClass: "unknown",
      codec: result.codec,
      isDelta: false,
      originalBytes: data.length,
      ...(result.dictId ? { dictId: result.dictId } : {}),
      ...(result.blockSizes ? { blockSizes: result.blockSizes } : {}),
    };

    return encodeContainer(header, result.compressed);
  }

  /**
   * Inverse of compress(). Branches on the chunk's own leading bytes:
   *   - PDCF magic present  → new codec-mesh path (decodeContainer + codecMesh.decompress)
   *   - no PDCF magic       → legacy chunk written before this integration;
   *                           fall back to the original raw-gzip stream decode
   *                           so already-stored data keeps working forever.
   */
  private async decompress(data: Buffer): Promise<Buffer> {
    if (isContainer(data)) {
      const { header, payload } = decodeContainer(data);
      return codecMesh.decompress(header.codec, payload, {
        dictId: header.dictId,
        blockSizes: header.blockSizes,
      });
    }

    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      const gunzip = createGunzip();

      const source = Readable?.from(data);
      const destination = new Writable({
        write(chunk, _encoding, callback) {
          chunks?.push(chunk);
          callback();
        },
        final(callback) {
          resolve(Buffer?.concat(chunks));
          callback();
        },
      });

      source?.pipe(gunzip).pipe(destination).on("error", reject);
    });
  }

  // ============================================================================
  // ENCRYPTION ENGINE
  // ============================================================================

  private encrypt(data: Buffer): Buffer {
    if (!this.encryptionKey) return data;

    const iv = randomBytes(16);
    const cipher = createCipheriv("aes-256-gcm", this.encryptionKey, iv);

    const encrypted = Buffer?.concat([cipher?.update(data), cipher?.final()]);
    const authTag = cipher?.getAuthTag();

    // Prepend IV and auth tag
    return Buffer?.concat([iv, authTag, encrypted]);
  }

  private decrypt(data: Buffer): Buffer {
    if (!this.encryptionKey) return data;

    const iv = data?.subarray(0, 16);
    const authTag = data?.subarray(16, 32);
    const encrypted = data?.subarray(32);

    const decipher = createDecipheriv("aes-256-gcm", this.encryptionKey, iv, {
      authTagLength: 16,
    });
    decipher?.setAuthTag(authTag);

    return Buffer?.concat([decipher?.update(encrypted), decipher?.final()]);
  }

  // ============================================================================
  // HELPERS
  // ============================================================================

  private hashContent(data: Buffer): string {
    return createHash("sha256").update(data).digest("hex");
  }

  private updateMetadata(): void {
    this.metadata.totalSize = [...this.entries.values()].reduce((size, entry) => size + entry.size, 0);
    this.metadata.compressedSize = [...this.entries.values()].reduce((size, entry) => size + entry.compressedSize, 0);
    this.metadata.chunkCount = this.chunks.size;
    this.metadata.updatedAt = new Date();
  }

  getMetadata(): PocketMetadata {
    return { ...this.metadata };
  }

  getId(): string {
    return this.id;
  }

  getName(): string {
    return this.name;
  }
}

// ============================================================================
// BRACKET ACCESSOR TYPE
// ============================================================================

export interface PocketBracketAccessor {
  [key: string]:
    | PocketBracketAccessor
    | Promise<Buffer>
    | {
        write: (data: Buffer | string) => Promise<PocketEntry>;
        read: () => Promise<Buffer>;
        delete: () => Promise<boolean>;
        exists: () => boolean;
        createDimension: (
          config?: Partial<PocketDimensionConfig>,
        ) => Promise<PocketDimension>;
      };
}

// ============================================================================
// POCKET DIMENSION MANAGER - Global Access Point
// ============================================================================

export class PocketDimensionManager {
  private static instance: PocketDimensionManager;
  private dimensions: Map<string, PocketDimension> = new Map();
  /** Two copies of one pocket would overwrite each other's index. */
  private opening: Map<string, Promise<PocketDimension>> = new Map();
  private storagePath: string;

  private constructor(storagePath: string = "./pocket-dimensions") {
    this.storagePath = storagePath;
  }

  static getInstance(storagePath?: string): PocketDimensionManager {
    if (!PocketDimensionManager?.instance) {
      PocketDimensionManager.instance = new PocketDimensionManager(storagePath);
    }
    return PocketDimensionManager?.instance;
  }

  /**
   * Open or create a pocket dimension with bracket notation access
   * Usage: const pocket = await manager?.openPocket('my-dimension');
   *        pocket['files/audio.mp3'].write(audioData);
   */
  async openPocket<T extends string>(
    id: T,
    config?: Partial<PocketDimensionConfig>,
  ): Promise<PocketDimension & PocketBracketAccessor> {
    if (this.dimensions.has(id)) {
      const dimension = this.dimensions.get(id)!;
      return dimension as PocketDimension & PocketBracketAccessor;
    }

    let opening = this.opening.get(id);
    if (!opening) {
      opening = (async () => {
        const dimension = new PocketDimension({
          id,
          storage: config?.storage,
          name: config?.name || id,
          encryptionKey: config?.encryptionKey,
          chunkSize: config?.chunkSize,
          maxRecursionDepth: config?.maxRecursionDepth,
          compressionLevel: config?.compressionLevel,
          enableDeduplication: config?.enableDeduplication,
          enableVersioning: config?.enableVersioning,
          storagePath: this.storagePath,
        });
        await dimension.open();
        this.dimensions.set(id, dimension);
        return dimension;
      })().finally(() => this.opening.delete(id));
      this.opening.set(id, opening);
    }
    const dimension = await opening;

    // Return dimension with bracket accessor capability
    return new Proxy(dimension, {
      get: (target, prop: string) => {
        if (prop in target) {
          const value = (target as unknown as Record<string, unknown>)[prop];
          return typeof value === "function" ? value?.bind(target) : value;
        }
        // Bracket accessor for paths
        return target?.asBracketAccessor()[prop];
      },
      set: (target, prop: string, value: Buffer | string) => {
        if (prop in target) {
          (target as unknown as Record<string, unknown>)[prop] = value;
          return true;
        }
        target?.write(prop, value);
        return true;
      },
    }) as PocketDimension & PocketBracketAccessor;
  }

  async closePocket(id: string): Promise<void> {
    const dimension = this.dimensions.get(id);
    if (dimension) {
      await dimension?.close();
      this.dimensions.delete(id);
    }
  }

  async closeAll(): Promise<void> {
    for (const [id] of this.dimensions) {
      await this.closePocket(id);
    }
  }

  listPockets(): string[] {
    return Array.from(this.dimensions.keys());
  }

  getPocket(id: string): PocketDimension | undefined {
    return this.dimensions.get(id);
  }

  getGlobalStats(): {
    pockets: number;
    totalSize: number;
    compressedSize: number;
  } {
    let totalSize = 0;
    let compressedSize = 0;

    for (const dimension of this.dimensions.values()) {
      const stats = dimension?.getStats();
      totalSize += stats?.totalSize;
      compressedSize += stats?.compressedSize;
    }

    return {
      pockets: this.dimensions.size,
      totalSize,
      compressedSize,
    };
  }
}

// Export singleton
export const pocketManager = PocketDimensionManager?.getInstance(
  "./pocket-dimensions",
);

// ============================================================================
// CONVENIENCE FUNCTION - Open pocket dimension with template literal syntax
// ============================================================================

export async function pocket<T extends string>(
  id: T,
  config?: Partial<PocketDimensionConfig>,
): Promise<PocketDimension & PocketBracketAccessor> {
  return pocketManager?.openPocket(id, config);
}

export default {
  PocketDimension,
  PocketDimensionManager,
  pocketManager,
  pocket,
};
