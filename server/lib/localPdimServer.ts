/**
 * Local PDIM Exec Server
 *
 * Single shared local owner of the imported canonical RedisStore. The cluster
 * primary starts it before forking; workers and MaxCore use its private HTTP
 * transport. It is not a fallback store and never attaches to an unknown owner.
 *
 * Protocol: POST /api/redis/instances/:id/exec
 *   Body:    { "cmd": "COMMAND", "args": ["arg1", "arg2", ...] }
 *   Reply:   JSON — the Redis command result (string | number | null | array | object)
 *
 * Requests execute through the canonical RedisStore (including real Lua,
 * blocking pops, and consumer groups). Mutations are acknowledged only after
 * the checksummed local AOF frame is fsynced; periodic snapshots compact covered
 * records. The historical Map shim below is not the request-serving store.
 */

import http from "http";
import fs from "fs";
import path from "path";
import { tmpdir } from "node:os";
import { logger } from "../logger.js";
import { runtimePorts } from "../config/ports.js";
import cluster from "node:cluster";
import { RedisStore } from "../../external/pdim/artifacts/api-server/src/redis/store.js";
import type { RedisAofRecord, RedisEntry, StreamGroup } from "../../external/pdim/artifacts/api-server/src/redis/types.js";
import { LocalPdimCapsules } from "./localPdimCapsules.js";
import { LocalPdimCapsuleJournal } from "./localPdimCapsuleJournal.js";
import {
  acquireLocalPdimAofOwnership,
  LocalPdimAofJournal,
} from "./localPdimAofJournal.js";
import { readSnapshotJson, snapshotJsonChunks } from "./pdimSnapshotJson.js";
import { writeSnapshotOffThread } from "./pdimSnapshotWriter.js";
import { configuredPdimBucketObjects } from "./pdimBucketObjects.js";
import { PdimBucketPersistence } from "./pdimBucketPersistence.js";
import { PdimBucketCommandBatcher } from "./pdimBucketCommandBatcher.js";
import { PdimBucketJournal, PdimBucketLeaseBusy } from "./pdimBucketJournal.js";
import { isBucketTransaction } from "./pdimBucketRecovery.js";
import { writeBucketSnapshot, verifyBucketSnapshot } from "./pdimBucketSnapshot.js";

const LOCAL_PORT = runtimePorts.localPdim;
const PERSIST_FILE = path.resolve(
  process.env.LOCAL_PDIM_STORE_FILE ?? "./data/local-pdim-store.json",
);
const PERSIST_INTERVAL_MS = 30_000;
const CAPSULE_WATERMARK = "__local_pdim_capsule_journal_watermark__";
const REDIS_AOF_WATERMARK = "__local_pdim_redis_aof_watermark__";
const capsuleJournalFile = `${PERSIST_FILE}.capsules.jsonl`;
const redisAofJournalFile = `${PERSIST_FILE}.aof.jsonl`;
let capsuleJournal = new LocalPdimCapsuleJournal(capsuleJournalFile);
let redisAofJournal = new LocalPdimAofJournal(redisAofJournalFile);
let localAofOwnershipRelease: (() => Promise<void>) | null = null;
let localAofOwnershipHealthy = true;

// ── Store types ───────────────────────────────────────────────────────────────

type StrEntry = { type: "string"; value: string; expiresAt?: number };
type HashEntry = {
  type: "hash";
  value: Record<string, string>;
  expiresAt?: number;
};
type SetEntry = { type: "set"; value: string[]; expiresAt?: number };
type ZEntry = {
  type: "zset";
  value: { member: string; score: number }[];
  expiresAt?: number;
};
type ListEntry = { type: "list"; value: string[]; expiresAt?: number };
type StreamMsg = { id: string; fields: Record<string, string> };
type StreamEntry = {
  type: "stream";
  value: StreamMsg[];
  expiresAt?: number;
  groups?: Record<string, StreamGroup>;
};

type StoreEntry =
  | StrEntry
  | HashEntry
  | SetEntry
  | ZEntry
  | ListEntry
  | StreamEntry;

const store = new Map<string, StoreEntry>();
const canonicalStore = new RedisStore("local", "Max Booster shared local owner");
let bucketPersistence: PdimBucketPersistence | undefined;
let bucketBatcher: PdimBucketCommandBatcher | undefined;
let snapshotAofBaseline = 0;
const capsuleStore = new LocalPdimCapsules(canonicalStore,
  (changes, publish) => bucketPersistence
    ? bucketPersistence.commitCapsule(changes, publish)
    : (assertLocalAofOwnership(), capsuleJournal.commit(changes, publish)));

function assertLocalAofOwnership(): void {
  if (!bucketPersistence &&
      (!localAofOwnershipRelease || !localAofOwnershipHealthy)) {
    throw new Error("Local PDIM persistence ownership is unavailable");
  }
}

// ── TTL helpers ───────────────────────────────────────────────────────────────

function expired(e: StoreEntry): boolean {
  return e.expiresAt !== undefined && Date.now() > e.expiresAt;
}


// ── Persistence ───────────────────────────────────────────────────────────────

// Recovery exports still use the synchronous linearization boundary below.
// Periodic snapshots must not block all loopback reads on disk fsync.
// Capsule commits use their scoped delta journal, never this whole-map path.
// A successful synchronous publication supersedes an in-flight async snapshot.
let snapshotPublication = 0;
let asyncSnapshotSequence = 0;
let snapshotTail: Promise<unknown> = Promise.resolve();

function saveStoreAsync(): Promise<boolean> {
  if (bucketPersistence) {
    return bucketPersistence.checkpoint().then(() => true, (error: unknown) => {
      logger.error({ errorType: error instanceof Error ? error.name : "unknown" },
        "[LocalPDIM] Bucket checkpoint failed; committed journal remains authoritative");
      return false;
    });
  }
  try {
    assertLocalAofOwnership();
  } catch (error) {
    logger.error({ errorType: error instanceof Error ? error.name : "unknown" },
      "[LocalPDIM] Snapshot skipped because durable file ownership is unavailable");
    return Promise.resolve(false);
  }
  const operation = snapshotTail.then(async () => {
    const publication = snapshotPublication;
    const temporaryFile = `${PERSIST_FILE}.async-${process.pid}-${++asyncSnapshotSequence}`;
    try {
      await fs.promises.mkdir(path.dirname(PERSIST_FILE), { recursive: true });
      let writeFailure: unknown;
      const snapshot = await canonicalStore.captureEmbeddedCheckpoint((redisBaseline: number) => {
        const capsuleBaseline = capsuleJournal.publishedSeq;
        const obj: Record<string, StoreEntry> = {};
        for (const [key, value] of store) {
          if (!expired(value)) obj[key] = value;
        }
        obj[CAPSULE_WATERMARK] = {
          type: "string",
          value: String(capsuleBaseline),
        };
        obj[REDIS_AOF_WATERMARK] = {
          type: "string",
          value: String(redisBaseline),
        };
        return {
          // Attach the rejection handler immediately, even while the capture
          // boundary is unwinding, without concealing an unsuccessful write.
          writing: writeSnapshotOffThread(temporaryFile, obj).catch(error => { writeFailure = error; }),
          capsuleBaseline,
          redisBaseline,
        };
      });
      await snapshot.writing;
      if (writeFailure) throw writeFailure;
      assertLocalAofOwnership();
      if (snapshotPublication !== publication) {
        // A newer synchronous checkpoint already durably covers this state.
        await fs.promises.rm(temporaryFile, { force: true });
        return true;
      }
      // No await between version check and rename: never replace a newer
      // recovery checkpoint with an older in-flight snapshot.
      fs.renameSync(temporaryFile, PERSIST_FILE);
      const directory = await fs.promises.open(path.dirname(PERSIST_FILE), "r");
      try { await directory.sync(); } finally { await directory.close(); }
      snapshotPublication++;
      await redisAofJournal.compact(snapshot.redisBaseline);
      canonicalStore.compactEmbeddedAof(snapshot.redisBaseline);
      await capsuleJournal.compact(snapshot.capsuleBaseline);
      return true;
    } catch (err) {
      await fs.promises.rm(temporaryFile, { force: true }).catch(() => {});
      logger.error({ err }, `[LocalPDIM] Failed to persist store to ${PERSIST_FILE}`);
      return false;
    }
  });
  snapshotTail = operation;
  return operation;
}

function saveStore(): boolean {
  const temporaryFile = `${PERSIST_FILE}.tmp-${process.pid}`;
  try {
    assertLocalAofOwnership();
    fs.mkdirSync(path.dirname(PERSIST_FILE), { recursive: true });
    const redisBaseline = canonicalStore.getEmbeddedAofSequence();
    const obj: Record<string, StoreEntry> = {};
    for (const [k, v] of store) {
      if (!expired(v)) obj[k] = v;
    }
    obj[CAPSULE_WATERMARK] = { type: "string", value: String(capsuleJournal.publishedSeq) };
    obj[REDIS_AOF_WATERMARK] = {
      type: "string",
      value: String(redisBaseline),
    };
    const output = fs.openSync(temporaryFile, "w", 0o600);
    try {
      for (const chunk of snapshotJsonChunks(obj)) fs.writeFileSync(output, chunk, "utf8");
      fs.fsyncSync(output);
    } finally { fs.closeSync(output); }
    fs.renameSync(temporaryFile, PERSIST_FILE);
    // Durably commit the rename itself, not only the temporary file contents.
    const directory = fs.openSync(path.dirname(PERSIST_FILE), "r");
    try {
      fs.fsyncSync(directory);
    } finally {
      fs.closeSync(directory);
    }
    snapshotPublication++;
    return true;
  } catch (err) {
    try {
      fs.rmSync(temporaryFile, { force: true });
    } catch {
      // Preserve the original persistence error.
    }
    logger.error({ err }, `[LocalPDIM] Failed to persist store to ${PERSIST_FILE}`);
    return false;
  }
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((field) => typeof field === "string")
  );
}

function normalizePersistedStreamFields(fields: unknown): string[] {
  if (Array.isArray(fields)) {
    return fields.map((field: unknown) => {
      if (typeof field !== "string") {
        throw new Error("Invalid persisted stream field array");
      }
      return field;
    });
  }
  if (!fields || typeof fields !== "object") {
    throw new Error("Invalid persisted stream field map");
  }
  const flattened: string[] = [];
  for (const [key, value] of Object.entries(fields as Record<string, unknown>)) {
    if (typeof value !== "string") {
      throw new Error("Invalid persisted stream field map value");
    }
    flattened.push(key, value);
  }
  return flattened;
}

export function validatePersistedEntry(key: string, value: unknown): StoreEntry {
  const invalid = (detail: string): never => {
    throw new Error(
      `invalid persistence entry for key ${JSON.stringify(key)}: ${detail}`,
    );
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return invalid("entry must be an object");
  }
  const entry = value as Record<string, unknown>;
  const entryKeys = Object.keys(entry);
  if (
    !entryKeys.includes("type") ||
    !entryKeys.includes("value") ||
    entryKeys.some((field) => !["type", "value", "expiresAt", ...(entry.type === "stream" ? ["groups"] : [])].includes(field))
  ) {
    return invalid("entry fields must be exactly type, value, and optional expiresAt");
  }
  if (
    entry.expiresAt !== undefined &&
    (typeof entry.expiresAt !== "number" ||
      !Number.isFinite(entry.expiresAt) ||
      entry.expiresAt <= 0)
  ) {
    return invalid("expiresAt must be a positive finite number when present");
  }

  switch (entry.type) {
    case "string":
      if (typeof entry.value !== "string") return invalid("string value must be a string");
      break;
    case "hash":
      if (!isStringRecord(entry.value)) return invalid("hash value must map strings to strings");
      break;
    case "set":
    case "list":
      if (!Array.isArray(entry.value) || !entry.value.every((item) => typeof item === "string")) {
        return invalid(`${entry.type} value must be an array of strings`);
      }
      break;
    case "zset":
      if (
        !Array.isArray(entry.value) ||
        !entry.value.every(
          (item) =>
            !!item &&
            typeof item === "object" &&
            !Array.isArray(item) &&
            Object.keys(item).length === 2 &&
            Object.hasOwn(item, "member") &&
            Object.hasOwn(item, "score") &&
            typeof (item as Record<string, unknown>).member === "string" &&
            typeof (item as Record<string, unknown>).score === "number" &&
            Number.isFinite((item as Record<string, unknown>).score),
        )
      ) {
        return invalid("zset value must contain string members with finite scores");
      }
      break;
    case "stream":
      if (
        !Array.isArray(entry.value) ||
        !entry.value.every(
          (message) =>
            !!message &&
            typeof message === "object" &&
            !Array.isArray(message) &&
            Object.keys(message).length === 2 &&
            Object.hasOwn(message, "id") &&
            Object.hasOwn(message, "fields") &&
            typeof (message as Record<string, unknown>).id === "string" &&
            (isStringRecord((message as Record<string, unknown>).fields) ||
              (Array.isArray(message.fields) && message.fields.length % 2 === 0 &&
                message.fields.every((field: unknown) => typeof field === "string"))),
        )
      ) {
        return invalid("stream value must contain string ids and string field maps");
      }
      if (entry.groups !== undefined) {
        if (!entry.groups || typeof entry.groups !== "object" || Array.isArray(entry.groups)) {
          return invalid("stream groups must be an object");
        }
        for (const group of Object.values(entry.groups) as StreamGroup[]) {
          if (!group || typeof group.lastDeliveredId !== "string" ||
              !Array.isArray(group.pending) || !group.pending.every((p: { id: unknown; consumer: unknown; deliveredAt: unknown; count: unknown }) =>
                p && typeof p.id === "string" && typeof p.consumer === "string" &&
                Number.isFinite(p.deliveredAt) && Number.isFinite(p.count)) ||
              !group.consumers || typeof group.consumers !== "object" ||
              Array.isArray(group.consumers) || !Object.values(group.consumers).every((c: { name: unknown; lastSeenAt: unknown }) =>
                c && typeof c.name === "string" && Number.isFinite(c.lastSeenAt))) {
            return invalid("invalid stream consumer group");
          }
        }
      }
      break;
    default:
      return invalid("unknown entry type");
  }
  return value as StoreEntry;
}

function loadStore(): void {
  snapshotAofBaseline = 0;
  if (!fs.existsSync(PERSIST_FILE)) return;
  try {
    const data = readSnapshotJson(PERSIST_FILE);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("persistence root must be a JSON object");
    }
    const persisted = data as Record<string, unknown>;
    const watermark = persisted[REDIS_AOF_WATERMARK];
    if (watermark !== undefined) {
      const entry = validatePersistedEntry(REDIS_AOF_WATERMARK, watermark);
      if (entry.type !== "string") throw new Error("Invalid Redis AOF watermark entry");
      snapshotAofBaseline = Number(entry.value);
      if (!Number.isSafeInteger(snapshotAofBaseline) || snapshotAofBaseline < 0) {
        throw new Error("Invalid Redis AOF snapshot watermark");
      }
    }
    // Validate the complete snapshot before mutating the live map. A corrupt
    // later entry must never leave a partially restored process.
    const validated = Object.entries(persisted)
      .filter(([key]) => key !== REDIS_AOF_WATERMARK)
      .map(
      ([key, value]) => [key, validatePersistedEntry(key, value)] as const,
    );
    let loaded = 0;
    for (const [k, v] of validated) {
      if (!expired(v)) {
        // Sets: restore as plain arrays (JSON round-trip)
        store.set(k, v);
        loaded++;
      }
    }
    logger.info(
      `[LocalPDIM] Restored ${loaded} entries from ${PERSIST_FILE}`,
    );
  } catch (err) {
    throw new Error(
      `[LocalPDIM] Failed to load local PDIM persistence file ${PERSIST_FILE}; refusing to start to avoid silent data loss`,
      { cause: err },
    );
  }
}

// ── HTTP server ───────────────────────────────────────────────────────────────

let _server: http.Server | null = null;
interface LocalPdimProcessExitState {
  finalSaveFailed: boolean;
  exitHandler?: () => void;
}
type ProcessWithLocalPdimExitState = NodeJS.Process & {
  __maxboosterLocalPdimExitState?: LocalPdimProcessExitState;
};
const processWithLocalPdimExitState = process as ProcessWithLocalPdimExitState;
const localPdimProcessExitState =
  processWithLocalPdimExitState.__maxboosterLocalPdimExitState ??=
    { finalSaveFailed: false };
let _persistTimer: ReturnType<typeof setInterval> | null = null;
let _saveOnShutdown: (() => void) | null = null;
let _starting: Promise<void> | null = null;

export function getLocalPdimUrl(): string {
  return `http://127.0.0.1:${LOCAL_PORT}/api/redis/instances/local/exec`;
}

export function isLocalPdimServerOwnedByThisProcess(): boolean {
  const address = _server?.address();
  return (
    _server?.listening === true &&
    !!address &&
    typeof address !== "string" &&
    address.address === "127.0.0.1" &&
    address.port === LOCAL_PORT
  );
}

export interface LocalPdimSnapshotDescriptor {
  fd: number;
  bytes: number;
  device: number;
  inode: number;
  sourcePath: string;
  recoveryPoint: "synchronous-event-loop-linearized";
}

export function assertLocalPdimSnapshotAuthority(input: {
  configuredExecUrl: string;
  expectedExecUrl: string;
  serverListening: boolean;
  serverAddress: ReturnType<http.Server["address"]>;
  sourcePath: string;
  expectedSourcePath: string;
}): void {
  let configured: URL;
  let expected: URL;
  try {
    configured = new URL(input.configuredExecUrl);
    expected = new URL(input.expectedExecUrl);
  } catch {
    throw new Error("PDIM snapshot authority is not a valid configured URL");
  }
  const address = input.serverAddress;
  if (
    !input.serverListening ||
    !address ||
    typeof address === "string" ||
    address.address !== "127.0.0.1" ||
    String(address.port) !== expected.port ||
    configured.origin !== expected.origin ||
    configured.pathname !== expected.pathname ||
    path.resolve(input.sourcePath) !== path.resolve(input.expectedSourcePath)
  ) {
    throw new Error(
      "PDIM snapshot authority mismatch: configured backend is not this owned local store",
    );
  }
}

/**
 * Linearizes a recovery point in the same event-loop turn as the local command
 * executor, durably commits it, and pins the committed inode before yielding.
 * The caller owns and must close the returned read-only descriptor.
 */
export function openConsistentLocalPdimSnapshot(): LocalPdimSnapshotDescriptor {
  if (bucketPersistence) {
    throw new Error("PDIM is bucket-backed; use its committed bucket checkpoint, not a local-file backup");
  }
  const configuredExecUrl =
    process.env.PDIM_EXEC_URL || process.env.PDIM_HTTP_EXEC_URL || "";
  assertLocalPdimSnapshotAuthority({
    configuredExecUrl,
    expectedExecUrl: getLocalPdimUrl(),
    serverListening: _server?.listening === true,
    serverAddress: _server?.address() ?? null,
    sourcePath: PERSIST_FILE,
    expectedSourcePath: path.resolve("./data/local-pdim-store.json"),
  });
  if (!saveStore()) throw new Error("Could not commit the local PDIM recovery point");

  const link = fs.lstatSync(PERSIST_FILE);
  if (!link.isFile() || link.isSymbolicLink()) {
    throw new Error("Committed local PDIM snapshot is not a regular owned file");
  }
  const fd = fs.openSync(PERSIST_FILE, fs.constants.O_RDONLY);
  try {
    const pinned = fs.fstatSync(fd);
    const current = fs.statSync(PERSIST_FILE);
    if (
      !pinned.isFile() ||
      pinned.dev !== current.dev ||
      pinned.ino !== current.ino ||
      pinned.size !== current.size
    ) {
      throw new Error("Committed local PDIM snapshot inode could not be pinned");
    }
    return {
      fd,
      bytes: pinned.size,
      device: pinned.dev,
      inode: pinned.ino,
      sourcePath: PERSIST_FILE,
      recoveryPoint: "synchronous-event-loop-linearized",
    };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

/** Recovery-export scratch only. Bucket data remains authoritative; the pinned
 * temporary file is unlinked before the caller receives its descriptor. */
export async function openConsistentPdimSnapshot(): Promise<LocalPdimSnapshotDescriptor> {
  if (!bucketPersistence) return openConsistentLocalPdimSnapshot();
  bucketPersistence.assertHealthy();
  if (cluster.isWorker || !_server?.listening ||
      (process.env.PDIM_EXEC_URL || process.env.PDIM_HTTP_EXEC_URL) !== getLocalPdimUrl()) {
    throw new Error("Only the authoritative PDIM owner may export a bucket checkpoint");
  }
  const capture = await bucketPersistence.captureSnapshot();
  const entries: Record<string, unknown> = Object.fromEntries(capture.entries);
  entries[CAPSULE_WATERMARK] = { type: "string", value: String(capture.capsuleSequence) };
  entries[REDIS_AOF_WATERMARK] = { type: "string", value: String(capture.redisSequence) };
  const scratch = await fs.promises.mkdtemp(path.join(tmpdir(), "pdim-bucket-export-"));
  const file = path.join(scratch, "snapshot.json");
  let fd: number | undefined;
  try {
    await writeSnapshotOffThread(file, entries);
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    await fs.promises.rm(scratch, { recursive: true });
    const result: LocalPdimSnapshotDescriptor = {
      fd, bytes: stat.size, device: stat.dev, inode: stat.ino,
      sourcePath: file, recoveryPoint: "synchronous-event-loop-linearized",
    };
    fd = undefined; // ownership transfers to the caller
    return result;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    await fs.promises.rm(scratch, { recursive: true, force: true });
  }
}

function openLocalPubSubStream(
  res: import("node:http").ServerResponse,
  requestController: AbortController,
  channels: string[],
  patterns: string[],
): void {
  const maxBufferedBytes = 1024 * 1024;
  let closed = false;
  let blocked = false;
  let bufferedBytes = 0;
  let pending: string[] = [];
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let unsubscribe = () => {};

  const dispose = () => {
    if (closed) return;
    closed = true;
    res.off("drain", flush);
    res.off("close", onResponseClose);
    requestController.signal.removeEventListener("abort", onAbort);
    if (heartbeat) clearInterval(heartbeat);
    unsubscribe();
    pending = [];
    bufferedBytes = 0;
  };

  const flush = () => {
    if (closed || res.destroyed) return;
    blocked = false;
    while (pending.length > 0) {
      const line = pending.shift()!;
      bufferedBytes -= Buffer.byteLength(line);
      if (!res.write(line)) {
        blocked = true;
        break;
      }
    }
  };

  const closeStream = () => {
    if (!requestController.signal.aborted) {
      requestController.abort(new Error("PDIM Pub/Sub stream closed"));
    }
  };

  const onAbort = () => {
    dispose();
    if (!res.destroyed && !res.writableEnded) res.end();
  };

  const onResponseClose = () => {
    if (!res.writableEnded && !requestController.signal.aborted) {
      requestController.abort(new Error("PDIM Pub/Sub client disconnected"));
    }
    dispose();
  };

  const send = (event: object) => {
    if (closed || res.destroyed) return;
    const line = `${JSON.stringify(event)}\n`;
    if (blocked || pending.length > 0) {
      bufferedBytes += Buffer.byteLength(line);
      if (bufferedBytes > maxBufferedBytes) {
        closeStream();
        return;
      }
      pending.push(line);
      return;
    }
    if (!res.write(line)) blocked = true;
  };

  res.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });
  res.flushHeaders();
  res.on("drain", flush);
  res.on("close", onResponseClose);
  requestController.signal.addEventListener("abort", onAbort, { once: true });

  unsubscribe = canonicalStore.subscribePubSub(
    channels,
    patterns,
    send,
    closeStream,
  );
  if (requestController.signal.aborted) {
    onAbort();
    return;
  }
  send({ type: "ready", subscriptionCount: channels.length + patterns.length });
  heartbeat = setInterval(() => send({ type: "heartbeat" }), 15_000);
  heartbeat.unref();
}

export function startLocalPdimServer(): Promise<void> {
  if (cluster.isWorker || process.env.CLUSTER_WORKER_ID !== undefined) {
    return Promise.reject(new Error("Only the cluster primary may own local PDIM"));
  }
  if (_starting) return _starting;
  _starting = prepareBucketOwner().then(async () => {
    if (_server) {
      return;
    }
    if (!bucketPersistence) {
      localAofOwnershipHealthy = true;
      localAofOwnershipRelease = await acquireLocalPdimAofOwnership(
        redisAofJournal.file,
        (error) => {
          localAofOwnershipHealthy = false;
          logger.error(
            { errorType: error.name },
            "[LocalPDIM] Disk persistence ownership was lost; writes are paused",
          );
        },
      );
    }

    return new Promise<void>((resolve, reject) => {
    if (!bucketPersistence) {
    // A clean in-process restart must rebuild volatile state from the durable
    // snapshot and journals. Reusing the old journal object would either reject
    // its second recovery or replay records into an already-mutated Map.
    store.clear();
    capsuleJournal = new LocalPdimCapsuleJournal(capsuleJournalFile);
    redisAofJournal = new LocalPdimAofJournal(redisAofJournalFile);
    loadStore();
    const watermark = store.get(CAPSULE_WATERMARK);
    const capsuleBaseline = watermark?.type === "string" ? Number(watermark.value) : 0;
    if (!Number.isSafeInteger(capsuleBaseline) || capsuleBaseline < 0) {
      throw new Error("Invalid capsule journal snapshot watermark");
    }
    store.delete(CAPSULE_WATERMARK);
    capsuleJournal.recover(capsuleBaseline, changes => {
      for (const [key, value] of Object.entries(changes)) {
        if (value === null) store.delete(key);
        else store.set(key, { type: "string", value });
      }
    });
    // Older snapshots used field maps and had no consumer groups. Preserve
    // their data while adopting the canonical engine's stream representation.
    for (const entry of store.values()) {
      if (entry.type === "stream") {
        const stream = entry as unknown as Extract<RedisEntry, { type: "stream" }>;
        stream.value = stream.value.map((message) => ({
          id: message.id,
          fields: normalizePersistedStreamFields(message.fields),
        }));
        stream.groups ??= {};
      }
    }
    const redisAofRecords = redisAofJournal.recover(snapshotAofBaseline);
    canonicalStore.attachEmbeddedSnapshot(
      store as unknown as Map<string, RedisEntry>,
      {
        baselineSequence: snapshotAofBaseline,
        recoveryRecords: redisAofRecords,
        appendAof: (records: readonly RedisAofRecord[]) => {
          assertLocalAofOwnership();
          return redisAofJournal.append(records);
        },
      },
    );
    canonicalStore.on("durability-error", (error: Error) => {
      logger.error(
        { err: error },
        "[LocalPDIM] Durable Redis journal failed; the owner is unavailable",
      );
    });
    if (redisAofRecords.length > 0) {
      logger.info(
        `[LocalPDIM] Replayed ${redisAofRecords.length} durable Redis mutation(s)`,
      );
    }
    }

    _server = http.createServer((req, res) => {
      if (process.env.PDIM_OFFLINE_MIGRATION === "1") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "PDIM is offline for verified migration" }));
        return;
      }
      // Loopback-only listener; never mounted on Express/public routes, and
      // never accepts forwarded identity headers as authentication.
      const token = process.env.PDIM_LOCAL_CHANNEL_TOKEN;
      if (token && req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized private PDIM channel" }));
        return;
      }
      if (req.url !== "/api/redis/instances/local/exec") {
        res.writeHead(404).end();
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "text/plain" });
        res.end("Method Not Allowed");
        return;
      }

      const requestController = new AbortController();
      req.on("aborted", () => {
        requestController.abort(new Error("PDIM HTTP request aborted by client"));
      });
      res.on("close", () => {
        if (!res.writableEnded) {
          requestController.abort(new Error("PDIM HTTP response closed by client"));
        }
      });

      let body = "";
      let bytes = 0;
      req.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > 50 * 1024 * 1024) {
          res.writeHead(413).end();
          req.destroy();
          return;
        }
        body += chunk;
      });
      req.on("end", async () => {
        try {
          bucketPersistence?.assertHealthy();
          const {
            cmd,
            args = [],
            stream = false,
            patterns = [],
          } = JSON.parse(body) as {
            cmd: string;
            args?: unknown[];
            stream?: boolean;
            patterns?: unknown[];
          };
          if (typeof cmd !== "string" || !Array.isArray(args) ||
              args.some((arg) => arg === null || arg === undefined || typeof arg === "object")) {
            throw new TypeError("PDIM requires a command and non-null scalar arguments");
          }
          if (stream) {
            if (cmd.toUpperCase() !== "SUBSCRIBE" ||
                args.some((channel) => typeof channel !== "string") ||
                !Array.isArray(patterns) ||
                patterns.some((pattern) => typeof pattern !== "string")) {
              throw new TypeError("PDIM Pub/Sub requires string channels and patterns");
            }
            const channels = [...new Set(args as string[])];
            const uniquePatterns = [...new Set(patterns as string[])];
            if (channels.length + uniquePatterns.length === 0) {
              throw new TypeError("PDIM Pub/Sub requires at least one subscription");
            }
            openLocalPubSubStream(res, requestController, channels, uniquePatterns);
            return;
          }
          const result = bucketBatcher
            ? await bucketBatcher.exec(cmd, args.map(String), requestController.signal)
            : cmd.toUpperCase().startsWith("CAPSULE.")
              ? await capsuleStore.exec(cmd, args.map(String))
              : await canonicalStore.exec(cmd, args.map(String), requestController.signal);
          bucketPersistence?.assertHealthy();
          if (requestController.signal.aborted || res.destroyed || res.writableEnded) return;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (err) {
          if (requestController.signal.aborted || res.destroyed || res.writableEnded) return;
          if (res.headersSent) {
            res.destroy(err instanceof Error ? err : undefined);
            return;
          }
          const status =
            ["PDIM_DURABILITY_FAILURE", "PDIM_BACKPRESSURE"].includes(String((err as { code?: unknown })?.code))
              ? 503
              : 400;
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: err instanceof Error ? err.message : "Bad Request",
            }),
          );
        }
      });
    });

    _server.listen(LOCAL_PORT, "127.0.0.1", () => {
      logger.info(
        `[LocalPDIM] Local PDIM exec server started on port ${LOCAL_PORT} (${bucketPersistence ? "App Storage journal and snapshots" : "local fsynced AOF and snapshots"})`,
      );

      // Periodic persistence (unref so it doesn't block exit)
      let periodicSavePending = false;
      _persistTimer = setInterval(() => {
        if (periodicSavePending) return;
        periodicSavePending = true;
        void saveStoreAsync().finally(() => { periodicSavePending = false; });
      }, bucketPersistence ? 300_000 : PERSIST_INTERVAL_MS);
      _persistTimer.unref();

      // Save on clean shutdown. Mark the process unsuccessful if the final
      // durability boundary cannot be completed.
      const saveOnShutdown = () => {
        if (!saveStore()) {
          localPdimProcessExitState.finalSaveFailed = true;
          process.exitCode = 1;
        }
      };
      if (!bucketPersistence) {
        _saveOnShutdown = saveOnShutdown;
        process.on("SIGTERM", saveOnShutdown);
        process.on("SIGINT", saveOnShutdown);
      }
      // Preserve the failure even if another shutdown coordinator subsequently
      // calls process.exit(0).
      const exitHandler = localPdimProcessExitState.exitHandler ??= () => {
        if (localPdimProcessExitState.finalSaveFailed) process.exitCode = 1;
      };
      if (!process.listeners("exit").includes(exitHandler)) {
        process.on("exit", exitHandler);
      }

      resolve();
    });

    _server.on("error", (err: NodeJS.ErrnoException) => {
      _server = null;
      reject(err); // An occupied port is not proof of a shared, trusted owner.
    });
    });
  }).catch(async (error: unknown) => {
    const releaseAofOwnership = localAofOwnershipRelease;
    localAofOwnershipRelease = null;
    localAofOwnershipHealthy = true;
    if (releaseAofOwnership) {
      try { await releaseAofOwnership(); }
      catch (releaseError) {
        logger.error(
          { errorType: releaseError instanceof Error ? releaseError.name : "unknown" },
          "[LocalPDIM] Failed-start disk ownership release was not confirmed",
        );
      }
    }
    if (bucketPersistence) {
      const failedOwner = bucketPersistence;
      bucketPersistence = undefined;
      bucketBatcher = undefined;
      canonicalStore.closeEmbedded();
      try { await failedOwner.abortStartup(); }
      catch { logger.error("[LocalPDIM] Failed-start bucket lease release was not confirmed; lease will expire"); }
    }
    throw error;
  }).finally(() => { _starting = null; });
  return _starting;
}

/** False once ownership or a durable write failed; only a reopen repairs that. */
export function isLocalPdimHealthy(): boolean {
  if (!_server) return false;
  if (bucketPersistence) {
    try { bucketPersistence.assertHealthy(); return true; } catch { return false; }
  }
  return localAofOwnershipHealthy;
}

let _watch: ReturnType<typeof setInterval> | null = null;
let _repairing = false;

/**
 * Start the store and keep it running.
 *
 * A storage hiccup makes the owner refuse every later command, on purpose, so
 * nothing unsaved is ever confirmed. Without this watch it would stay that way
 * until someone restarted the app. The watch closes the failed owner and opens
 * the store again from its last durable state.
 */
export async function keepLocalPdimRunning({
  startWaitMs = 10 * 60_000, checkMs = 5_000, retryMs = 5_000,
} = {}): Promise<void> {
  const deadline = Date.now() + startWaitMs;
  for (;;) {
    try {
      await startLocalPdimServer();
      break;
    } catch (error) {
      if (Date.now() + retryMs > deadline) throw error;
      logger.error({ err: error, retryMs }, "[LocalPDIM] Store did not open; trying again");
      await new Promise(resolve => setTimeout(resolve, retryMs));
    }
  }
  if (_watch) return;
  _watch = setInterval(() => {
    if (_repairing || _starting || isLocalPdimHealthy()) return;
    _repairing = true;
    logger.error("[LocalPDIM] Store stopped accepting writes; reopening it from durable state");
    void (async () => {
      await stopOwner().catch(error =>
        logger.warn({ err: error }, "[LocalPDIM] Failed owner closed without a clean release"));
      await startLocalPdimServer();
      logger.info("[LocalPDIM] Store reopened");
    })().catch(error => {
      logger.error({ err: error }, "[LocalPDIM] Reopen failed; trying again");
    }).finally(() => { _repairing = false; });
  }, checkMs);
  _watch.unref();
}

/** Final stop: the watch must not reopen a store that is being shut down. */
export async function stopLocalPdimServer(): Promise<void> {
  if (_watch) clearInterval(_watch);
  _watch = null;
  await stopOwner();
}

async function stopOwner(): Promise<void> {
  const server = _server;
  _server = null;
  if (!server) return;
  if (_persistTimer) clearInterval(_persistTimer);
  _persistTimer = null;
  if (_saveOnShutdown) {
    process.off("SIGTERM", _saveOnShutdown);
    process.off("SIGINT", _saveOnShutdown);
    _saveOnShutdown = null;
  }
  // Stop admitting new connections before waiting for the durable command queue.
  const closed = new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  try {
    await bucketBatcher?.close();
  } finally {
    canonicalStore.closeEmbedded();
    server.closeAllConnections(); // abort outstanding blocking reads
    await closed;
  }
  await snapshotTail;
  try {
    await bucketPersistence?.close();
  } finally {
    bucketPersistence = undefined;
    bucketBatcher = undefined;
    const releaseAofOwnership = localAofOwnershipRelease;
    localAofOwnershipRelease = null;
    localAofOwnershipHealthy = true;
    if (releaseAofOwnership) await releaseAofOwnership();
  }
}

/** How long a new version waits for the old one to finish and let go. */
const DEFAULT_OWNER_WAIT_MS = 15 * 60_000;

/**
 * Open the store, waiting while another live process owns it.
 *
 * During a publish the old version keeps serving, and renewing its ownership,
 * until the new one is up. Taking over by force would lose its last writes, so
 * this waits; every attempt still uses the same generation-checked acquire.
 */
export async function openWhenReleased<T extends { open(): Promise<void> }>(
  create: () => T,
  waitMs = Number(process.env.PDIM_OWNER_WAIT_MS) || DEFAULT_OWNER_WAIT_MS,
): Promise<T> {
  const deadline = Date.now() + waitMs;
  for (let attempt = 1; ; attempt += 1) {
    const owner = create();
    try {
      await owner.open();
      return owner;
    } catch (error) {
      if (!(error instanceof PdimBucketLeaseBusy) || error.retryAfterMs < 0 ||
          error.retryAfterMs > 60_000) throw error;
      // A live owner renews every 10 s, so look again well before its expiry.
      const pause = Math.min(error.retryAfterMs + 25, 5_000);
      if (Date.now() + pause > deadline) throw error;
      if (attempt === 1 || attempt % 12 === 0) {
        logger.info({ attempt }, "[LocalPDIM] Waiting for the previous version to release the store");
      }
      await new Promise(resolve => setTimeout(resolve, pause));
    }
  }
}

async function prepareBucketOwner(): Promise<void> {
  if (_server) return;
  const mode = process.env.PDIM_PERSISTENCE ?? "disk";
  if (mode === "disk") return;
  if (mode !== "app-storage") throw new Error("Invalid PDIM_PERSISTENCE configuration");
  const namespace = process.env.PDIM_BUCKET_NAMESPACE;
  if (!namespace) throw new Error("PDIM_BUCKET_NAMESPACE is required for bucket persistence");
  const objects = await configuredPdimBucketObjects();
  const createOwner = () => new PdimBucketPersistence(
    objects, namespace, canonicalStore, store as unknown as Map<string, RedisEntry>,
    (key, value) => validatePersistedEntry(key, value) as RedisEntry,
    stage => logger.info({ stage, pid: process.pid }, "[LocalPDIM] Bucket startup"),
  );
  if (process.env.PDIM_BUCKET_CREATE_IF_EMPTY === "1" && await objects.isEmpty(namespace)) {
    // First ever start of this version. Only a namespace holding nothing at all
    // is created; a missing pointer beside existing data is still refused below.
    logger.info({ namespace }, "[LocalPDIM] Creating the permanent store for its first use");
    await createOwner().initialize([], 0, 0);
  }
  const persistence = await openWhenReleased(createOwner);
  bucketPersistence = persistence;
  bucketBatcher = new PdimBucketCommandBatcher((command, args, signal) =>
    command.startsWith("CAPSULE.")
      ? capsuleStore.exec(command, args)
      : canonicalStore.exec(command, args, signal));
}

/** Explicit offline migration: no second whole-store JSON copy and no local
 * staging output. Inbound HTTP is disabled by PDIM_OFFLINE_MIGRATION. */
export async function importOfflinePdimToBucket(namespace: string) {
  if (process.env.PDIM_OFFLINE_MIGRATION !== "1" || bucketPersistence || !_server?.listening) {
    throw new Error("Migration requires an offline local-only owner");
  }
  assertLocalAofOwnership();
  const objects = await configuredPdimBucketObjects();
  const journal = new PdimBucketJournal(objects, namespace, isBucketTransaction);
  return canonicalStore.captureEmbeddedCheckpoint(async redisSequence => {
    const capsuleSequence = capsuleJournal.publishedSeq;
    logger.info({ phase: "upload-current-state", entries: store.size }, "[LocalPDIM] Bucket import");
    const snapshot = await writeBucketSnapshot(journal, store, redisSequence, capsuleSequence);
    logger.info({ phase: "verify-current-state", entries: store.size }, "[LocalPDIM] Bucket import");
    await verifyBucketSnapshot(journal, snapshot, store, redisSequence, capsuleSequence);
    await journal.initialize(snapshot);
    return { imported: true, verifiedEntries: store.size, snapshot,
      redisSequence, capsuleSequence, localSourcesRemoved: false, backendActivated: false };
  });
}
