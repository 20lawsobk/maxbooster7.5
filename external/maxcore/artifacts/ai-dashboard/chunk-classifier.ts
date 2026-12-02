export function classifyDashboardChunk(id: string): string | null {
  const moduleId = id.replaceAll("\\", "/");
  if (!moduleId.includes("/node_modules/")) return null;

  if (
    moduleId.includes("/node_modules/react/") ||
    moduleId.includes("/node_modules/react-dom/")
  ) {
    return "vendor-react";
  }
  if (moduleId.includes("/node_modules/@tanstack/react-query/")) {
    return "vendor-query";
  }
  if (moduleId.includes("/node_modules/framer-motion/")) {
    return "vendor-motion";
  }
  if (
    moduleId.includes("/node_modules/@radix-ui/react-dialog/") ||
    moduleId.includes("/node_modules/@radix-ui/react-select/") ||
    moduleId.includes("/node_modules/@radix-ui/react-tooltip/") ||
    moduleId.includes("/node_modules/@radix-ui/react-checkbox/")
  ) {
    return "vendor-radix";
  }
  if (moduleId.includes("/node_modules/wouter/")) return "vendor-router";
  if (moduleId.includes("/node_modules/recharts/")) return "vendor-charts";
  if (moduleId.includes("/node_modules/date-fns/")) return "vendor-date";

  return null;
}
