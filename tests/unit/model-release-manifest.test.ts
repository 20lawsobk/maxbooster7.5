import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MODEL_RELEASE_MANIFEST,
  validateModelRelease,
} from "../../script/lib/modelRelease.js";

const MODEL_RELATIVE =
  "external/maxcore/artifacts/ai-training-server/ai_model/weights/model.pt";

describe("model release manifest", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function fixture(contents = Buffer.from("validated model bytes")) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "model-release-"));
    roots.push(root);
    const modelPath = path.join(root, MODEL_RELATIVE);
    const manifestPath = path.join(root, MODEL_RELEASE_MANIFEST);
    const sha256 = createHash("sha256").update(contents).digest("hex");
    fs.mkdirSync(path.dirname(modelPath), { recursive: true });
    fs.writeFileSync(modelPath, contents);
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: 2,
        path: MODEL_RELATIVE,
        bytes: contents.length,
        sha256,
        capability: "numerical-inference",
        qualityClaim: "not-evaluated",
      }),
    );
    return { root, modelPath, contents };
  }

  it("binds the checkpoint path, size, and SHA-256", () => {
    const { root, contents } = fixture();
    expect(validateModelRelease(root)).toEqual({
      path: "artifacts/ai-training-server/ai_model/weights/model.pt",
      bytes: contents.length,
      sha256: createHash("sha256").update(contents).digest("hex"),
    });
  });

  it("fails closed when the imported checkpoint is absent", () => {
    const { root, modelPath } = fixture();
    fs.rmSync(modelPath);
    expect(() => validateModelRelease(root)).toThrow(/checkpoint not available/);
  });

  it("rejects the removed Git LFS pointer schema", () => {
    const { root } = fixture();
    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, MODEL_RELEASE_MANIFEST), "utf8"),
    );
    fs.writeFileSync(
      path.join(root, MODEL_RELEASE_MANIFEST),
      JSON.stringify({
        ...manifest,
        schemaVersion: 1,
        sourcePath:
          "external/maxcore/artifacts/ai-training-server/ai_model/weights/model.corrupt",
        sourceGitBlob: "a".repeat(40),
      }),
    );
    expect(() => validateModelRelease(root)).toThrow(/manifest is invalid/);
  });

  it("fails closed when checkpoint bytes differ", () => {
    const { root, modelPath, contents } = fixture();
    fs.appendFileSync(modelPath, "changed");
    expect(() => validateModelRelease(root)).toThrow(/size mismatch/);
    const tampered = Buffer.from(contents);
    tampered[0] ^= 1;
    fs.writeFileSync(modelPath, tampered);
    expect(() => validateModelRelease(root)).toThrow(/SHA-256 mismatch/);
  });
});
