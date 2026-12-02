import { describe, expect, it } from "vitest";
import { createClientViteConfig } from "../../vite.config";
import { classifyClientChunk } from "../../scripts/build/client-chunk-classifier";
import { classifyDashboardChunk } from "../../external/maxcore/artifacts/ai-dashboard/chunk-classifier";

describe("production client chunk classification", () => {
  const config = createClientViteConfig("production");
  const codeSplitting = config.build?.rolldownOptions?.output?.codeSplitting;
  const groups =
    codeSplitting && typeof codeSplitting !== "boolean"
      ? codeSplitting.groups
      : undefined;

  it("uses Rolldown code splitting instead of removed Rollup object chunks", () => {
    expect(config.build?.rollupOptions).toBeUndefined();
    expect(groups).toHaveLength(1);
    expect(groups?.[0].debugName).toBe(
      "main-client-feature-and-vendor-chunks",
    );
    expect(groups?.[0].includeDependenciesRecursively).toBe(false);
    expect(config.build?.minify).toBe("oxc");
  });

  it("preserves the main app's feature and vendor chunk boundaries", () => {
    expect(
      classifyClientChunk("/app/node_modules/@radix-ui/react-dialog/dist/index.js"),
    ).toBe("vendor-ui");
    expect(
      classifyClientChunk("/app/node_modules/react-hook-form/dist/index.esm.js"),
    ).toBe("vendor-forms");
    expect(
      classifyClientChunk("/app/node_modules/@sentry/react/build/esm/index.js"),
    ).toBe("vendor-telemetry");
    expect(classifyClientChunk("/app/node_modules/react/index.js")).toBeNull();
    expect(
      classifyClientChunk("/app/node_modules/react-dom/client.js"),
    ).toBeNull();
    expect(
      classifyClientChunk(
        "/app/node_modules/@tanstack/react-query/build/index.js",
      ),
    ).toBeNull();
    expect(
      classifyClientChunk("/app/node_modules/wouter/esm/index.js"),
    ).toBeNull();
    expect(
      classifyClientChunk("/app/node_modules/react-i18next/dist/es/index.js"),
    ).toBeNull();
    expect(
      classifyClientChunk("/app/node_modules/zustand/esm/index.mjs"),
    ).toBeNull();
    expect(classifyClientChunk("/app/client/src/studio/StudioPage.tsx")).toBe(
      "studio",
    );
    expect(
      classifyClientChunk("/app/node_modules/tone/build/esm/index.js"),
    ).toBe("vendor-audio-engine");
    expect(classifyClientChunk("/app/node_modules/zod/index.js")).toBe(
      "vendor-utils",
    );
    expect(
      classifyClientChunk("/app/node_modules/react-is/index.js"),
    ).toBeNull();
  });

  it("preserves the MaxCore dashboard's vendor chunk boundaries", () => {
    expect(
      classifyDashboardChunk(
        "/workspace/node_modules/@radix-ui/react-select/dist/index.js",
      ),
    ).toBe("vendor-radix");
    expect(
      classifyDashboardChunk(
        "/workspace/node_modules/@tanstack/react-query/build/index.js",
      ),
    ).toBe("vendor-query");
    expect(
      classifyDashboardChunk("/workspace/node_modules/react-dom/client.js"),
    ).toBe("vendor-react");
    expect(
      classifyDashboardChunk("/workspace/node_modules/wouter/esm/index.js"),
    ).toBe("vendor-router");
    expect(classifyDashboardChunk("/workspace/src/pages/Dashboard.tsx")).toBeNull();
  });
});
