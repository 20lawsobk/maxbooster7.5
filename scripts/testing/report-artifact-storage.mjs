import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

async function defaultStorageFactory(options) {
  const { createRecoveryStorage } = await import("../recovery-private-store.mjs");
  return createRecoveryStorage(options);
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const POINTER_KEY = "$maxboosterArtifact";
const POINTER_VERSION = 1;
const OBJECT_PREFIX = "maxbooster/report-artifacts/v1";
const MAX_POINTER_BYTES = 16 * 1024;
const REPORTS = new Map([
  ["reports/test-verification/completion-plan.json", "completion-plan"],
  ["reports/launch-readiness/current/gaps.json", "launch-readiness-gaps"],
]);

class ReportArtifactError extends Error {}

export function reportPath(filePath, root = ROOT) {
  const absolutePath = resolve(root, filePath);
  const relativePath = relative(root, absolutePath).split(sep).join("/");
  const slug = REPORTS.get(relativePath);
  if (!slug) throw new ReportArtifactError("Only the two approved repository report files can use this storage path.");
  return { absolutePath, relativePath, slug };
}

export function parseReportPointer(bytes, relativePath) {
  if (bytes.length > MAX_POINTER_BYTES || !bytes.includes(Buffer.from(POINTER_KEY))) return null;
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ReportArtifactError("The report storage pointer is not valid JSON.");
  }
  const pointer = parsed?.[POINTER_KEY];
  if (!pointer) return null;

  const slug = REPORTS.get(relativePath);
  const sha256 = pointer.sha256;
  const generation = pointer.generation;
  const sizeBytes = pointer.sizeBytes;
  if (
    pointer.schemaVersion !== POINTER_VERSION ||
    pointer.provider !== "replit-app-storage" ||
    pointer.sourcePath !== relativePath ||
    pointer.contentType !== "application/json" ||
    !/^[a-f0-9]{64}$/.test(sha256 ?? "") ||
    !/^[1-9]\d*$/.test(generation ?? "") ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    pointer.objectKey !== `${OBJECT_PREFIX}/${slug}/${sha256}.json`
  ) {
    throw new ReportArtifactError("The report storage pointer failed its path or integrity checks.");
  }
  return pointer;
}

function configuredBucketId(env) {
  const bucketId =
    env.Replit_storage_bucket_id ||
    env.DATABASE_RECOVERY_BUCKET_ID ||
    env.REPLIT_BUCKET_ID;
  if (!bucketId) throw new ReportArtifactError("The private App Storage bucket ID is not configured.");
  return bucketId;
}

async function hashLocalFile(filePath) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest("hex"), sizeBytes: bytes };
}

async function getGenerationMetadata(bucket, pointer) {
  const file = bucket.file(pointer.objectKey, { generation: pointer.generation });
  const [metadata] = await file.getMetadata();
  if (String(metadata.generation) !== pointer.generation) {
    throw new ReportArtifactError("App Storage returned a different report generation.");
  }
  if (String(metadata.size) !== String(pointer.sizeBytes)) {
    throw new ReportArtifactError("The stored report size does not match its pointer.");
  }
  if (metadata.metadata?.sha256 && metadata.metadata.sha256 !== pointer.sha256) {
    throw new ReportArtifactError("The stored report metadata does not match its pointer.");
  }
  return { file, metadata };
}

async function readStoredReport(pointer, { bucketId, storageFactory }) {
  const { CRC32C } = await import("@google-cloud/storage");
  const { bucket } = await storageFactory({
    bucketId,
    timeoutMs: 120_000,
    retryOptions: { autoRetry: true, maxRetries: 3, totalTimeout: 120, maxRetryDelay: 10 },
  });
  const { file, metadata } = await getGenerationMetadata(bucket, pointer);
  const hash = createHash("sha256");
  const crc = new CRC32C();
  const chunks = [];
  let sizeBytes = 0;
  for await (const chunk of file.createReadStream({ validation: "crc32c" })) {
    hash.update(chunk);
    crc.update(chunk);
    sizeBytes += chunk.length;
    chunks.push(chunk);
  }
  const actualSha256 = hash.digest("hex");
  if (actualSha256 !== pointer.sha256 || sizeBytes !== pointer.sizeBytes) {
    throw new ReportArtifactError("The generation-pinned report failed SHA-256 or size verification.");
  }
  if (!metadata.crc32c || !crc.validate(metadata.crc32c)) {
    throw new ReportArtifactError("The generation-pinned report failed CRC32C verification.");
  }
  return Buffer.concat(chunks, sizeBytes);
}

async function writePointerAtomically(filePath, bytes, mode) {
  const temporaryPath = resolve(dirname(filePath), `.${basename(filePath)}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporaryPath, "wx", mode & 0o777);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await chmod(temporaryPath, mode & 0o777);
    await rename(temporaryPath, filePath);
    const directory = await open(dirname(filePath), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

export async function readReportArtifactBytes(filePath, {
  env = process.env,
  storageFactory = defaultStorageFactory,
  root = ROOT,
} = {}) {
  const target = reportPath(filePath, root);
  const localBytes = await readFile(target.absolutePath);
  const pointer = parseReportPointer(localBytes, target.relativePath);
  if (!pointer) return localBytes;
  return readStoredReport(pointer, {
    bucketId: configuredBucketId(env),
    storageFactory,
  });
}

export async function archiveReportArtifact(filePath, {
  env = process.env,
  storageFactory = defaultStorageFactory,
  root = ROOT,
} = {}) {
  const target = reportPath(filePath, root);
  const initialStat = await lstat(target.absolutePath);
  if (!initialStat.isFile()) throw new ReportArtifactError("The report must be a regular file, not a symlink or directory.");

  const existing = await readFile(target.absolutePath);
  const existingPointer = parseReportPointer(existing, target.relativePath);
  if (existingPointer) {
    await readStoredReport(existingPointer, {
      bucketId: configuredBucketId(env),
      storageFactory,
    });
    return { [POINTER_KEY]: existingPointer };
  }

  const original = await hashLocalFile(target.absolutePath);
  if (original.sizeBytes !== initialStat.size) {
    throw new ReportArtifactError("The report changed while its size was being verified.");
  }
  const objectKey = `${OBJECT_PREFIX}/${target.slug}/${original.sha256}.json`;
  const bucketId = configuredBucketId(env);
  const { bucket } = await storageFactory({
    bucketId,
    timeoutMs: 120_000,
    retryOptions: { autoRetry: true, maxRetries: 3, totalTimeout: 120, maxRetryDelay: 10 },
  });

  const pointer = {
    schemaVersion: POINTER_VERSION,
    provider: "replit-app-storage",
    sourcePath: target.relativePath,
    objectKey,
    generation: "",
    sizeBytes: original.sizeBytes,
    sha256: original.sha256,
    contentType: "application/json",
  };
  const candidate = bucket.file(objectKey);
  try {
    await candidate.getMetadata();
  } catch (error) {
    if (Number(error?.code ?? error?.statusCode) !== 404) throw error;
    try {
      await bucket.upload(target.absolutePath, {
        destination: objectKey,
        resumable: true,
        validation: "crc32c",
        preconditionOpts: { ifGenerationMatch: 0 },
        metadata: {
          contentType: "application/json",
          metadata: { sha256: original.sha256, sourcePath: target.relativePath },
        },
      });
    } catch (uploadError) {
      // A timed-out upload can still have completed remotely; metadata and
      // generation-bound readback below decide whether it is usable.
      if (Number(uploadError?.code ?? uploadError?.statusCode) !== 412) {
        try {
          await candidate.getMetadata();
        } catch {
          throw uploadError;
        }
      }
    }
  }

  const [uploadedMetadata] = await candidate.getMetadata();
  const generation = String(uploadedMetadata.generation ?? "");
  if (!/^[1-9]\d*$/.test(generation)) {
    throw new ReportArtifactError("App Storage did not return an immutable report generation.");
  }
  pointer.generation = generation;
  await readStoredReport(pointer, { bucketId, storageFactory });

  const current = await hashLocalFile(target.absolutePath);
  if (current.sha256 !== original.sha256 || current.sizeBytes !== original.sizeBytes) {
    throw new ReportArtifactError("The local report changed during upload; its source file was preserved.");
  }
  const currentStat = await lstat(target.absolutePath);
  if (!currentStat.isFile()) {
    throw new ReportArtifactError("The local report is no longer a regular file; it was not replaced.");
  }
  const manifest = Buffer.from(`${JSON.stringify({ [POINTER_KEY]: pointer }, null, 2)}\n`);
  await writePointerAtomically(target.absolutePath, manifest, currentStat.mode);
  return { [POINTER_KEY]: pointer };
}

function safeFailure(error) {
  if (error instanceof ReportArtifactError) return error.message;
  const code = Number(error?.code ?? error?.statusCode);
  if (code === 401 || code === 403) return "App Storage denied access to the private report.";
  if (code === 404) return "The referenced private App Storage report generation is missing.";
  if (code === 412) return "A concurrent immutable report upload conflicted; retry after inspection.";
  if (Number.isFinite(code) && code > 0) return `App Storage report operation failed with status ${code}.`;
  return "App Storage report operation failed; the local source was left unchanged.";
}

async function main(argv) {
  const [operation, filePath, ...extra] = argv;
  if (!operation || !filePath || extra.length || !["archive", "read"].includes(operation)) {
    throw new ReportArtifactError(
      "Usage: node scripts/testing/report-artifact-storage.mjs <archive|read> <approved-report-path>",
    );
  }
  if (operation === "archive") {
    const receipt = await archiveReportArtifact(filePath);
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
    return;
  }
  const bytes = await readReportArtifactBytes(filePath);
  process.stdout.write(bytes);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(safeFailure(error));
    process.exitCode = 1;
  });
}
