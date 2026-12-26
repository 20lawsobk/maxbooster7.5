/**
 * Preload for coverage runs only. Suites that bundle a source file with esbuild
 * and import the bundle would otherwise show no coverage for that source file.
 * This adds an inline source map to those builds; tests are not modified.
 * Import it after tsx: tsx would transform the bundle again and lose the map.
 */
import fs from "node:fs";
import { createRequire, registerHooks } from "node:module";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const real = pathToFileURL(createRequire(import.meta.url).resolve("esbuild")).href;
const wrapper = "coverage-esbuild:wrapper";
const temporary = pathToFileURL(fs.realpathSync(os.tmpdir()) + "/").href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "esbuild" && context.parentURL !== wrapper && !context.parentURL?.includes("/node_modules/"))
      return { url: wrapper, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith(temporary) && /\.mjs(?:[?#]|$)/.test(url)) {
      const source = fs.readFileSync(fileURLToPath(url), "utf8");
      if (source.includes("sourceMappingURL=data:"))
        return { format: "module", shortCircuit: true, source };
    }
    if (url !== wrapper) return next(url, context);
    return {
      format: "module",
      shortCircuit: true,
      source: `import esbuild from ${JSON.stringify(real)};
const mapped = (options) => ({ ...options, sourcemap: options.sourcemap || "inline" });
export const build = (options) => esbuild.build(options.write === false ? options : mapped(options));
export const buildSync = (options) => esbuild.buildSync(options.write === false ? options : mapped(options));
export const { transform, transformSync, context, formatMessages, formatMessagesSync, analyzeMetafile, analyzeMetafileSync, version, stop, initialize } = esbuild;
export default { ...esbuild, build, buildSync };`,
    };
  },
});
