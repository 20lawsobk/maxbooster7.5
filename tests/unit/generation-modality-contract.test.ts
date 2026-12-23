import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  INPUT_MODALITIES,
  MEDIA_OUTPUT_MODALITIES,
  OUTPUT_MODALITIES,
  isInputModality,
  isMediaOutputModality,
  isOutputModality,
} from "@shared/types/multimodalGeneration.js";

describe("canonical generation modality contract", () => {
  it("defines exactly four output modalities and validates them at runtime", () => {
    expect(OUTPUT_MODALITIES).toEqual(["text", "image", "audio", "video"]);
    expect(OUTPUT_MODALITIES.every(isOutputModality)).toBe(true);
    expect(MEDIA_OUTPUT_MODALITIES).toEqual(["image", "audio", "video"]);
    expect(MEDIA_OUTPUT_MODALITIES.every(isMediaOutputModality)).toBe(true);
    expect(isMediaOutputModality("text")).toBe(false);
    expect(isOutputModality("carousel")).toBe(false);
    expect(isOutputModality(null)).toBe(false);
  });

  it("keeps URL as an input type without treating it as a generated output", () => {
    expect(INPUT_MODALITIES).toEqual(["text", "url", "image", "audio", "video"]);
    expect(INPUT_MODALITIES.every(isInputModality)).toBe(true);
    expect(isInputModality("carousel")).toBe(false);
    expect(OUTPUT_MODALITIES).not.toContain("url");
  });

  it("matches MaxCore's Python contract exactly", () => {
    const pythonRoot = resolve(
      process.cwd(),
      "external/maxcore/artifacts/ai-training-server",
    );
    const result = spawnSync(
      process.env.PYTHON || "python",
      [
        "-c",
        "import json; from ai_model.generation.modalities import OUTPUT_MODALITIES; print(json.dumps(OUTPUT_MODALITIES))",
      ],
      { cwd: pythonRoot, encoding: "utf8" },
    );

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual(OUTPUT_MODALITIES);
  });
});
