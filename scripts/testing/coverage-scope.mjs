/** The one coverage scope: every line of code under the repository root. */
import { spawnSync } from "node:child_process";

export const scriptExtensions = Object.freeze(["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"]);

/** Vitest/V8 include: no folder list, so new top-level folders are never missed. */
export const everyCodeFile = Object.freeze([`**/*.{${scriptExtensions.join(",")}}`]);

/** Installed dependencies: not in the repository. */
export const dependencyPaths = Object.freeze(["**/node_modules/**", "**/.git/**", "**/.local/**", "**/.cache/**"]);

/**
 * Compiled output and saved snapshots of the same source. The per-runner
 * reports leave them out so one line is not counted several times; the
 * whole-repository report still counts every one of them, in its own row.
 */
export const generatedCopyPaths = Object.freeze(["**/dist/**", "reports/**", "coverage/**", ".pdim-*/**"]);

export const isGeneratedCopy = (file) =>
  /(?:^|\/)dist\//.test(file) || /^(?:reports|coverage|\.pdim-[^/]*)\//.test(file);

const languages = new Map(Object.entries({
  py: "Python", sh: "Shell", sql: "SQL", go: "Go", rs: "Rust", c: "C/C++/CUDA", cc: "C/C++/CUDA", cpp: "C/C++/CUDA",
  h: "C/C++/CUDA", hpp: "C/C++/CUDA", cu: "C/C++/CUDA", v: "Verilog", tcl: "Tcl", nix: "Nix", css: "CSS",
  ...Object.fromEntries(scriptExtensions.map((extension) => [extension, "TypeScript/JavaScript"])),
}));
export const languageOf = (file) => languages.get(file.slice(file.lastIndexOf(".") + 1).toLowerCase());

/** Every code file Git knows about, new unignored files included. */
export function repositoryCodeFiles(root) {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024,
  });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return [...new Set(listed.stdout.split("\0"))].filter((file) => file && languageOf(file)).sort();
}
