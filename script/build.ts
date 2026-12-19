import { execSync, execFileSync } from "child_process";
import { buildServerBundles } from "./lib/serverBundles.js";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  collectSourceCapsuleMembers,
  publishCapsule,
  SOURCE_CAPSULE_INPUTS,
} from "./publish-capsules.js";
import { precompressPublicAssets } from "./lib/precompress-public-assets.mjs";
import { provisionPortablePython } from "./lib/provisionPortablePython.mjs";
import { beginDeploymentPack, isPublishingEnvironment } from "./lib/deploymentPackRecovery.mjs";
import { computeRemainingAppMembers } from "./lib/dockerignoreScan.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

/** Measure literal paths without shell interpolation. Unreadable paths stay unknown. */
export function duBytesOrNull(target: string): number | null {
  try {
    const output = execFileSync("du", ["-s", "--apparent-size", "--count-links", "--block-size=1", "--", target],
      { encoding: "utf8", timeout: 30_000 });
    const bytes = Number(output.match(/^\d+/)?.[0]);
    return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
  } catch { return null; }
}

/** Conservatively count the entire shipped store, including unreferenced paths. */
export function getNixClosureSize() {
  const store = "/nix/store";
  const roots = fs.existsSync(store)
    ? fs.readdirSync(store).map(name => path.join(store, name))
    : [];
  // A missing or unreadable store must fail closed: a zero measurement would
  // let the packer delete source it cannot account for.
  const totalBytes = duBytesOrNull(store);
  if (totalBytes === null) throw new Error("Cannot measure the publishing Nix store; image size is unknown");
  return { roots, coveredRoots: [...roots], totalBytes };
}

async function main() {
  const legacyShellPackerOwnsCapsules = process.env.PUBLISH_SHELL_PACKS_CAPSULES === "1";
  const isDeployBuild = !legacyShellPackerOwnsCapsules &&
    isPublishingEnvironment(process.env, root);
  if (process.env.DEPLOY_PACK === "1" && !legacyShellPackerOwnsCapsules && !isDeployBuild) {
    throw new Error(
      "Publishing capsule packing requires the root-scoped disposable publishing context",
    );
  }

  fs.rmSync(path.join(root, "dist/build-complete.json"), { force: true });
  const { writeBuildContract, readBuildInputs } = await import("../scripts/start-production.mjs");
  const inputs = readBuildInputs(root);
  execSync("bash script/sync-subsystem-dependencies.sh", {
    cwd: root,
    stdio: "inherit",
    shell: "/bin/bash",
  });
  console.log("==> Building embedded MaxCore production API (no desktop/dashboard packaging)...");
  execSync(`${JSON.stringify(process.execPath)} --import tsx build.ts`, {
    cwd: path.join(root, "external/maxcore/artifacts/api-server"),
    stdio: "inherit",
  });
  console.log("==> Building frontend with Vite...");
  execSync("node node_modules/vite/bin/vite.js build", { cwd: root, stdio: "inherit" });
  console.log("   ✅ Vite build complete → dist/public/");

  console.log("==> Precompressing immutable public assets...");
  const compression = await precompressPublicAssets(root);
  console.log(`   ✅ Verified ${compression.sourceFiles} source assets; wrote ${compression.filesWritten} variants`);

  console.log("==> Bundling all runtime entries (server, cluster, gateway, sizing, recovery)...");
  await buildServerBundles(root);
  writeBuildContract(root, inputs);
  console.log("   ✅ All runtime entry bundles built from current source");

  console.log("\n✅ Build complete.");
  // Packing/removal and runtime provisioning belong to the explicit publishing
  // pipeline. A normal npm build must never download or delete runtime trees.
  if (process.env.DEPLOY_PACK !== "1") return;

  // ─── Extract & Boot capsules (Pocket Dimension) ────────────────────────────
  // RESTORED 2026-08-14. The old build.sh pipeline packed node_modules (and
  // the Python runtime) into compressed .pdim capsules, deleted the originals
  // from the image, and start.sh re-extracts them on first boot via
  // dist/pdim-restore.mjs. That is how this app previously published under
  // the 8 GiB image limit (the limit applies to the IMAGE; extraction onto
  // the VM's disk at boot is fine — proven by successful Jun/Jul/Aug
  // publishes). When the deploy build moved from build.sh to this script the
  // packing step was lost, so images shipped full uncompressed node_modules
  // and blew the limit. This section reconnects it.
  // Gate: DEPLOY_PACK=1 is set explicitly by the .replit deployment build
  // command. (REPLIT_DEPLOYMENT_ID is only set at RUNTIME, not in the build
  // container — gating on it silently skipped packing; proven by the
  // 2026-08-14 04:08 build log which had no "Packing" lines.)
  // ─── Portable Python runtime (video/audio analysis + AI sidecar deps) ─────
  // Ported from the old build.sh (2026-08-14). The run container is a
  // Debian-based VM; Nix-store Python paths from the build container don't
  // exist there, and .pythonlibs/.venv are dockerignored. We download
  // python-build-standalone (glibc-linked, works in both containers), install
  // the deps pyproject.toml documents, and pack it as python_runtime.pdim —
  // dist/pdim-restore.mjs already restores it and start.sh/pythonPath.ts
  // already prefer ./python_runtime/bin/python3.
  if (isDeployBuild) {
    try {
      // The shared provisioner pins the runtime and validates its dependency
      // contract before the release packer can create a capsule.
      provisionPortablePython(root);
    } catch (e) {
      throw new Error(
        "Required portable Python runtime provisioning failed; an existing runtime was preserved",
        { cause: e },
      );
    }
  }

  if (isDeployBuild) {
    // Keep only out-of-image recovery metadata. Each committed capsule is
    // checksum-recorded before its source is removed, avoiding full-tree copies.
    const transaction = beginDeploymentPack(root);
    const recordCapsule = (record: {
      capsule: string;
      sha256: string;
      compression: string;
      inputIdentity?: string;
    }) => transaction.recordCapsule(record);
    const capsuleTargets: Array<{ dir: string; capsule: string }> = [
      { dir: "python_runtime", capsule: "python_runtime.pdim" },
      { dir: "node_modules", capsule: "node_modules.pdim" },
      { dir: "external/maxcore", capsule: "external_maxcore.pdim" },
      // 2026-08-14: user directive — the ENTIRE project must ship in the
      // deployment (external/pdim included), so it is packed as a capsule
      // rather than deleted from the image.
      { dir: "external/pdim", capsule: "external_pdim.pdim" },
    ];
    // Same packer as the historical shell path; one bounded job at a time.
    for (const { dir, capsule } of capsuleTargets) {
      await publishCapsule(root, "directory", capsule, [dir], undefined, recordCapsule);
    }

    const sourceMembers = collectSourceCapsuleMembers(root);
    if (!sourceMembers.length) throw new Error("Application source capsule is empty");
    // The source archive is for manual recovery, not startup extraction. Keep
    // the runtime registry in both archives: source.pdim preserves it, then it
    // is restored here so app_remainder carries the live copy into the image.
    const runtimeRegistryPath = path.join(root, "shared/social-platform-optimization.json");
    const runtimeRegistry = fs.existsSync(runtimeRegistryPath)
      ? fs.readFileSync(runtimeRegistryPath)
      : null;
    transaction.preserveMembers(sourceMembers, "source.pdim");
    await publishCapsule(
      root, "source", "source.pdim", SOURCE_CAPSULE_INPUTS, sourceMembers, recordCapsule,
    );
    if (runtimeRegistry) {
      fs.mkdirSync(path.dirname(runtimeRegistryPath), { recursive: true });
      fs.writeFileSync(runtimeRegistryPath, runtimeRegistry);
    }

    const remainderMembers = computeRemainingAppMembers(root);
    if (!remainderMembers.length) throw new Error("Application remainder is empty");
    const requiredRemainderFiles = fs.readFileSync(
      path.join(root, "deploy/required-restored-artifacts.txt"),
      "utf8",
    ).split(/\r?\n/)
      .map((entry) => entry.trim())
      .filter((entry) => entry && !entry.startsWith("#") && !entry.includes(".pdim-restored"));
    const missingRemainderFiles = requiredRemainderFiles.filter(
      (required) => !remainderMembers.includes(required),
    );
    if (missingRemainderFiles.length) {
      throw new Error(
        `Application remainder is missing required runtime files: ${missingRemainderFiles.join(", ")}`,
      );
    }
    transaction.preserveMembers(remainderMembers, "app_remainder.pdim");
    await publishCapsule(
      root, "remainder", "app_remainder.pdim", [], remainderMembers, recordCapsule,
    );

    const { verifyBuildCapsules } = await import("../dist/pdim-restore.mjs");
    await verifyBuildCapsules({ root });
    transaction.complete();
    console.log("==> Production builder returned after all five startup capsules were verified.");
  }

  // source.pdim remains a manual-recovery archive nested in app_remainder.
  // The app remainder joins the four runtime trees; deploy/start.sh restores
  // those five startup capsules before handing the public port to Node.
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((err) => {
  // Later provisioning/packing can fail after compilation created the marker.
  // Never allow startup to accept artifacts from a failed build invocation.
  fs.rmSync(path.join(root, "dist/build-complete.json"), { force: true });
  console.error("Build failed:", err);
  process.exit(1);
});
