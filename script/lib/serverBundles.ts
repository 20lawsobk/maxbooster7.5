import path from "node:path";
import fs from "node:fs";
import { build } from "esbuild";

export const SERVER_ENTRIES = {
  "dns-node": "dns-node/src/index.ts",
  "dns-api": "dns-os/services/dns-api/src/index.ts",
  index: "src/index.ts",
  "retained-pdim-recovery-worker": "scripts/retained-pdim-recovery-worker.ts",
  cluster: "server/cluster.ts",
  gateway: "server/diffusion-gateway/index.ts",
  "compute-sizing": "server/computeSizing.ts",
};

/** One graph scan; independent entry bundles, unchanged external dependencies.
 * No shared output chunks: each bootstrap remains independently executable. */
export async function buildServerBundles(root: string, outdir = path.join(root, "dist")) {
  await build({
    absWorkingDir: root,
    entryPoints: SERVER_ENTRIES,
    outdir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    splitting: false,
    platform: "node",
    target: "node22",
    format: "esm",
    packages: "external",
    sourcemap: false,
    minify: false,
  });
  await buildDeploymentBootstrap(root, outdir);
}

export async function buildDeploymentBootstrap(root: string, outdir: string) {
  // start.sh must run these before the application capsule is restored.
  const bootstrap = path.join(outdir, "deployment");
  fs.mkdirSync(bootstrap, { recursive: true });
  for (const name of fs.readdirSync(path.join(root, "script/deployment"))
    .filter(name => name.endsWith(".mjs") && name !== "sequential-build.mjs")) {
    fs.copyFileSync(path.join(root, "script/deployment", name), path.join(bootstrap, name));
  }
  for (const file of ["scripts/port-contract.sh", "scripts/boot-stub-server.mjs", "script/deployment/image-size-gate.sh"]) {
    fs.copyFileSync(path.join(root, file), path.join(bootstrap, path.basename(file)));
  }
  const productionPortMap = path.join(root, "scripts", "deployment", "ports.replit");
  if (!fs.existsSync(productionPortMap)) throw new Error("Missing production port mapping");
  fs.copyFileSync(productionPortMap, path.join(bootstrap, "ports.replit"));
  await build({ absWorkingDir: root, entryPoints: ["scripts/check-port-contract.ts"],
    outfile: path.join(bootstrap, "check-port-contract.mjs"), bundle: true,
    platform: "node", target: "node22", format: "esm" });

}