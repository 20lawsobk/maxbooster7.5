export function classifyClientChunk(id: string): string | null {
  const moduleId = id.replaceAll("\\", "/");

  // Keep Studio and its DSP processors lazy-loaded as a separate feature area.
  if (
    moduleId.includes("/studio/") ||
    moduleId.includes("built-in plugins dsp") ||
    moduleId.includes("@plugins/")
  ) {
    return "studio";
  }

  if (!moduleId.includes("/node_modules/")) return null;

  // Keep optional telemetry and specialized vendors out of the shared React
  // runtime so unrelated routes do not download them.
  if (moduleId.includes("/node_modules/@sentry/")) return "vendor-telemetry";

  if (
    moduleId.includes("/node_modules/@radix-ui/") ||
    moduleId.includes("/node_modules/class-variance-authority/") ||
    moduleId.includes("/node_modules/clsx/") ||
    moduleId.includes("/node_modules/tailwind-merge/") ||
    moduleId.includes("/node_modules/lucide-react/") ||
    moduleId.includes("/node_modules/cmdk/")
  ) {
    return "vendor-ui";
  }

  if (moduleId.includes("/node_modules/framer-motion/")) {
    return "vendor-animation";
  }

  if (
    moduleId.includes("/node_modules/zustand/") ||
    moduleId.includes("/node_modules/i18next/") ||
    moduleId.includes("/node_modules/react-i18next/") ||
    moduleId.includes("/node_modules/immer/")
  ) {
    return "vendor-state";
  }

  if (
    moduleId.includes("/node_modules/recharts/") ||
    /\/node_modules\/d3-[^/]+\//.test(moduleId) ||
    moduleId.includes("/node_modules/victory")
  ) {
    return "vendor-charts";
  }

  if (
    moduleId.includes("/node_modules/tone/") ||
    moduleId.includes("/node_modules/howler/")
  ) {
    return "vendor-audio-engine";
  }

  if (
    moduleId.includes("/node_modules/pixi.js/") ||
    moduleId.includes("/node_modules/@pixi/")
  ) {
    return "vendor-canvas";
  }

  if (
    moduleId.includes("/node_modules/react-hook-form/") ||
    moduleId.includes("/node_modules/@hookform/")
  ) {
    return "vendor-forms";
  }

  if (
    moduleId.includes("/node_modules/@icons-pack/react-simple-icons/") ||
    moduleId.includes("/node_modules/simple-icons/")
  ) {
    return "vendor-icons";
  }

  if (
    moduleId.includes("/node_modules/date-fns/") ||
    moduleId.includes("/node_modules/zod/")
  ) {
    return "vendor-utils";
  }

  if (
    moduleId.includes("/node_modules/react/") ||
    moduleId.includes("/node_modules/react-dom/") ||
    moduleId.includes("/node_modules/scheduler/") ||
    moduleId.includes("/node_modules/@tanstack/react-query/") ||
    moduleId.includes("/node_modules/wouter/") ||
    moduleId.includes("/node_modules/use-sync-external-store/")
  ) {
    return "vendor-react";
  }

  return null;
}
