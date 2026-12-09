import { createHash } from "crypto";
import fs from "fs";
import path from "path";

export const MODEL_RELEASE_MANIFEST =
  "external/maxcore/artifacts/ai-training-server/ai_model/weights/model.release.json";

const MODEL_RELEASE_PATH =
  "external/maxcore/artifacts/ai-training-server/ai_model/weights/model.pt";

export type ModelReleaseRequirement = {
  path: string;
  bytes: number;
  sha256: string;
};

type ModelReleaseManifest = ModelReleaseRequirement & {
  schemaVersion: 2;
  capability: "numerical-inference";
  qualityClaim: "not-evaluated";
};

function sha256File(file: string): string {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const descriptor = fs.openSync(file, "r");
  try {
    for (;;) {
      const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(descriptor);
  }
  return hash.digest("hex");
}

export function validateModelRelease(root: string): ModelReleaseRequirement {
  const manifestPath = path.resolve(root, MODEL_RELEASE_MANIFEST);
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`required model release manifest is missing: ${MODEL_RELEASE_MANIFEST}`);
  }
  const manifest = JSON.parse(
    fs.readFileSync(manifestPath, "utf8"),
  ) as Partial<ModelReleaseManifest>;
  if (
    manifest.schemaVersion !== 2 ||
    manifest.path !== MODEL_RELEASE_PATH ||
    manifest.capability !== "numerical-inference" ||
    manifest.qualityClaim !== "not-evaluated" ||
    !Number.isSafeInteger(manifest.bytes) ||
    (manifest.bytes ?? 0) <= 0 ||
    !/^[0-9a-f]{64}$/.test(manifest.sha256 ?? "")
  ) {
    throw new Error("required model release manifest is invalid");
  }
  const expectedBytes = manifest.bytes as number;
  const expectedSha256 = manifest.sha256 as string;
  const modelPath = path.resolve(root, MODEL_RELEASE_PATH);
  const stat = fs.statSync(modelPath, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    throw new Error(
      "model checkpoint not available: supply the imported model.pt or set MAXCORE_CHECKPOINT_PATH",
    );
  }
  if (stat.size !== expectedBytes) {
    throw new Error(
      `required model checkpoint size mismatch: expected ${expectedBytes}, got ${stat.size}`,
    );
  }
  const actualSha256 = sha256File(modelPath);
  if (actualSha256 !== expectedSha256) {
    throw new Error(
      `required model checkpoint SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`,
    );
  }
  return {
    path: path.relative(path.resolve(root, "external/maxcore"), modelPath),
    bytes: expectedBytes,
    sha256: expectedSha256,
  };
}

/** Live-awareness models are durable runtime state, not a mandatory blob.
 * Explicit legacy mode verifies the imported checkpoint against its release manifest.
 */
export function modelReleaseRequirements(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): ModelReleaseRequirement[] {
  const mode = env.MAXCORE_SERVING_RELEASE || "live-awareness";
  if (mode === "legacy") return [validateModelRelease(root)];
  if (mode !== "live-awareness") {
    throw new Error(
      "Production packaging supports live-awareness or explicit legacy mode",
    );
  }
  return [];
}
