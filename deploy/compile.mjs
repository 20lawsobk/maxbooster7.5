// Compile every runtime artifact. Called by deploy/build.sh from the repository root.
//
//   1. MaxCore API server  -> external/maxcore/artifacts/api-server/dist/index.mjs
//   2. React client (Vite) -> dist/public/
//   3. Node entry bundles  -> dist/*.mjs
//
// Any failure throws, so the build stops with a non-zero exit status.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** esbuild entry name -> source file. The output is dist/<name>.mjs. */
export const ENTRIES = {
  cluster: "server/cluster.ts",
  index: "src/index.ts",
  "dns-api": "dns-os/services/dns-api/src/index.ts",
  "dns-node": "dns-node/src/index.ts",
  "retained-pdim-recovery-worker": "scripts/retained-pdim-recovery-worker.ts",
};

function run(args, cwd) {
  const result = spawnSync(process.execPath, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`node ${args.join(" ")} exited with status ${result.status} in ${cwd}`);
  }
}

async function main() {
  // Committed dist/ files from earlier builds must never satisfy the artifact check.
  fs.rmSync(path.join(root, "dist"), { recursive: true, force: true });

  console.log("-- MaxCore API server");
  run(["--import", "tsx", "build.ts"], path.join(root, "external/maxcore/artifacts/api-server"));

  console.log("-- Client (Vite)");
  run(["node_modules/vite/bin/vite.js", "build"], root);

  console.log("-- Node entry bundles");
  await build({
    absWorkingDir: root,
    entryPoints: ENTRIES,
    outdir: path.join(root, "dist"),
    outExtension: { ".js": ".mjs" },
    bundle: true,
    splitting: false,
    platform: "node",
    target: "node22",
    format: "esm",
    packages: "external",
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`compile failed: ${error.message}`);
    process.exit(1);
  });
}
