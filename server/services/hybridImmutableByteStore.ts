import { createHash } from "node:crypto";
import type { StoredFile } from "../lib/sendStored.js";
import { tighter } from "../pocket-dimension/tightening.js";
import { codecMesh } from "../pocket-dimension/fabric/compression/CodecMesh.js";
import { decodeContainer, encodeContainer } from "../pocket-dimension/fabric/compression/ContainerFormat.js";

export interface HybridByteAuthority {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  setnx(key: string, value: string): Promise<number>;
  del(...keys: string[]): Promise<unknown>;
}
interface Manifest {
  version: 1;
  bytes: number;
  sha256: string;
  compressedSize: number;
  /** Missing in files from before the pieces became smaller. */
  chunkSize?: number;
  chunks: Array<{ hash: string; bytes: number }>;
  /** Pieces that a smaller version has replaced. Whoever is still reading them may finish until then. */
  former?: { until: number; hashes: string[] };
}
const READERS_FINISH_WITHIN_MS = 15 * 60_000;
/** Small, so a player that skips ahead costs one piece and not the song. */
const CHUNK_SIZE = 4 * 1024 * 1024;
const FORMER_CHUNK_SIZE = 32 * 1024 * 1024;
const MAX_BYTES = 128 * FORMER_CHUNK_SIZE;
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** Whether replaced pieces are still there although nobody can be reading them any more. */
const isOverdue = (manifest: Manifest | undefined, now = Date.now()) => (manifest?.former?.until ?? Infinity) <= now;

/** Uses existing lossless codec/container support, with immutable per-file
 * manifests rather than PocketDimension's process-cached mutable directory.
 * All chunk keys belong to this file; deletion cannot affect another owner. */
export class HybridImmutableByteStore {
  constructor(private readonly authority: HybridByteAuthority) {}

  private validateKey(key: string): void {
    if (!/^hybrid:v2:[0-9a-f-]{36}$/.test(key)) throw new Error("Invalid immutable hybrid blob key");
  }

  private async manifest(key: string): Promise<Manifest | undefined> {
    this.validateKey(key);
    const raw = await this.authority.get(key);
    if (raw === null) return undefined;
    const manifest = JSON.parse(raw) as Manifest;
    const chunkSize = manifest.chunkSize ?? FORMER_CHUNK_SIZE;
    if (manifest.version !== 1 || !Number.isSafeInteger(manifest.bytes) || manifest.bytes < 0 ||
        manifest.bytes > MAX_BYTES || ![CHUNK_SIZE, FORMER_CHUNK_SIZE].includes(chunkSize) || !/^[a-f0-9]{64}$/.test(manifest.sha256) ||
        !Number.isSafeInteger(manifest.compressedSize) || manifest.compressedSize < 0 ||
        !Array.isArray(manifest.chunks) ||
        manifest.chunks.length !== Math.ceil(manifest.bytes / chunkSize) ||
        !manifest.chunks.every(chunk => /^[a-f0-9]{64}$/.test(chunk.hash) &&
          Number.isSafeInteger(chunk.bytes) && chunk.bytes > 0 && chunk.bytes <= chunkSize) ||
        (manifest.former && !(Number.isFinite(manifest.former.until) && Array.isArray(manifest.former.hashes) &&
          manifest.former.hashes.every(hash => /^[a-f0-9]{64}$/.test(hash))))) {
      throw new Error("Corrupt immutable hybrid manifest");
    }
    return manifest;
  }

  async write(key: string, data: Buffer): Promise<{ compressedSize: number }> {
    this.validateKey(key);
    if (data.length > MAX_BYTES) throw new Error("Hybrid blob exceeds supported chunk count");
    const hash = digest(data), existing = await this.manifest(key);
    if (existing) {
      if (existing.sha256 !== hash || existing.bytes !== data.length) throw new Error("Immutable hybrid blob replacement refused");
      await this.read(key);
      return { compressedSize: existing.compressedSize };
    }
    const chunks: Manifest["chunks"] = [];
    let compressedSize = 0;
    for (let offset = 0; offset < data.length; offset += CHUNK_SIZE) {
      const bytes = data.subarray(offset, Math.min(offset + CHUNK_SIZE, data.length));
      const result = await codecMesh.compress(bytes, { contentClass: "unknown" });
      const encoded = encodeContainer({ profile: "lossless-max-dedup", contentClass: "unknown",
        codec: result.codec, isDelta: false, originalBytes: bytes.length,
        ...(result.dictId ? { dictId: result.dictId } : {}),
        ...(result.blockSizes ? { blockSizes: result.blockSizes } : {}) }, result.compressed);
      const chunkHash = digest(encoded);
      await this.authority.setnx(`${key}:chunk:${chunkHash}`, encoded.toString("base64"));
      chunks.push({ hash: chunkHash, bytes: bytes.length });
      compressedSize += encoded.length;
    }
    // Publication happens last. A failed/ambiguous write leaves the SQL upload
    // intent, never a successful file receipt or speculative deletion of bytes.
    await this.authority.setnx(key, JSON.stringify({ version: 1, bytes: data.length, sha256: hash, compressedSize, chunkSize: CHUNK_SIZE, chunks }));
    const committed = await this.manifest(key);
    if (!committed || committed.sha256 !== hash || committed.bytes !== data.length) throw new Error("Hybrid blob publication was not confirmed");
    await this.read(key);
    return { compressedSize: committed.compressedSize };
  }

  async read(key: string): Promise<Buffer> {
    const manifest = await this.manifest(key);
    if (!manifest) throw new Error("Hybrid blob not found");
    const decoded: Buffer[] = [];
    for (const chunk of manifest.chunks) decoded.push(await this.chunk(key, chunk));
    const data = Buffer.concat(decoded);
    if (data.length !== manifest.bytes || digest(data) !== manifest.sha256) throw new Error("Hybrid blob content integrity check failed");
    return data;
  }

  private async chunk(key: string, chunk: Manifest["chunks"][number]): Promise<Buffer> {
    const raw = await this.authority.get(`${key}:chunk:${chunk.hash}`);
    if (raw === null) throw new Error("Hybrid blob chunk missing");
    const encoded = Buffer.from(raw, "base64");
    if (digest(encoded) !== chunk.hash) throw new Error("Hybrid blob chunk checksum mismatch");
    const { header, payload } = decodeContainer(encoded);
    if (header.originalBytes !== chunk.bytes || header.isDelta) throw new Error("Hybrid blob chunk header mismatch");
    const bytes = await codecMesh.decompress(header.codec, payload, { dictId: header.dictId, blockSizes: header.blockSizes });
    if (bytes.length !== chunk.bytes) throw new Error("Hybrid blob decoded length mismatch");
    return bytes;
  }

  /** Any part of a file without unpacking the rest. Every piece is checked by its own checksum. */
  async openFile(key: string): Promise<StoredFile & { sha256: string; overdue: boolean }> {
    const manifest = await this.manifest(key);
    if (!manifest) throw new Error("Hybrid blob not found");
    const store = this;
    return { size: manifest.bytes, sha256: manifest.sha256, overdue: isOverdue(manifest), async *pieces(start = 0, end = manifest.bytes) {
      let at = 0;
      for (const chunk of manifest.chunks) {
        if (at >= end) return;
        if (at + chunk.bytes > start) yield (await store.chunk(key, chunk)).subarray(Math.max(0, start - at), Math.min(chunk.bytes, end - at));
        at += chunk.bytes;
      }
    } };
  }

  /**
   * Packs the pieces once more with all lossless layers. The content and its
   * checksum stay what they are. `publish` runs its work while the file cannot
   * be deleted; the work gives the new size.
   */
  async tighten(key: string, publish: (work: () => Promise<number>) => Promise<void>, pace?: number): Promise<void> {
    const before = await this.manifest(key);
    if (!before || before.former) return; // gone, or done already
    const chunks: Manifest["chunks"] = [], added: string[] = [];
    let compressedSize = 0;
    for (const chunk of before.chunks) {
      const present = Buffer.byteLength(await this.authority.get(`${key}:chunk:${chunk.hash}`) ?? "", "base64");
      const packed = await tighter(await this.chunk(key, chunk), present, pace);
      compressedSize += packed?.length ?? present;
      if (!packed) { chunks.push(chunk); continue; }
      const hash = digest(packed);
      await this.authority.setnx(`${key}:chunk:${hash}`, packed.toString("base64"));
      added.push(hash);
      chunks.push({ hash, bytes: chunk.bytes });
    }
    const used = new Set(chunks.map(({ hash }) => hash));
    const former = before.chunks.map(({ hash }) => hash).filter(hash => !used.has(hash));
    if (!former.length) return;
    let published = false;
    try {
      await publish(async () => {
        await this.authority.set(key, JSON.stringify({ ...before, chunks, compressedSize, former: { until: Date.now() + READERS_FINISH_WITHIN_MS, hashes: former } }));
        published = true;
        return compressedSize;
      });
    } finally {
      if (!published) for (const hash of added) if (!before.chunks.some(chunk => chunk.hash === hash)) await this.authority.del(`${key}:chunk:${hash}`);
    }
  }

  /** Removes the replaced pieces once nobody can be reading them any more. */
  async tidy(key: string, publish: (work: () => Promise<number>) => Promise<void>, now = Date.now()): Promise<void> {
    if (!isOverdue(await this.manifest(key), now)) return;
    await publish(async () => {
      const { former, ...rest } = (await this.manifest(key))!;
      for (const hash of former?.hashes ?? []) await this.authority.del(`${key}:chunk:${hash}`);
      await this.authority.set(key, JSON.stringify(rest));
      return rest.compressedSize;
    });
  }

  async delete(key: string): Promise<boolean> {
    const manifest = await this.manifest(key);
    if (!manifest) return false;
    for (const hash of new Set([...manifest.chunks.map(chunk => chunk.hash), ...manifest.former?.hashes ?? []])) await this.authority.del(`${key}:chunk:${hash}`);
    await this.authority.del(key); // Retain manifest until every deletion ACKs, so retries know all keys.
    return true;
  }
}
