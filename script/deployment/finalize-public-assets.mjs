// Final step for dist/public under the strict build contract: verify the
// original artifacts, remove precompressed variants, then rewrite the contract
// with the validated hashes of every untouched file. Run from the build root.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const {
  finalizeBuildContractAfterPublicVariantRemoval,
  validateBuild,
} = await import(pathToFileURL(path.join(root, "scripts/start-production.mjs")).href);

const contractPath = path.join(root, "dist/build-complete.json");
const original = JSON.parse(fs.readFileSync(contractPath, "utf8"));

if (
  !original.inputs ||
  typeof original.inputs !== "object" ||
  Array.isArray(original.inputs)
) {
  throw new Error("Build contract is missing its source-input hashes");
}

// Verify the original artifacts before changing compressed variants.
validateBuild(root);

let removed = 0;
let removedBytes = 0;
let sourceAssetCount = 0;
const removedPaths = [];

function removeCompressedVariants(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      removeCompressedVariants(file);
    } else if (entry.isFile() && /\.(?:br|gz)$/i.test(entry.name)) {
      const relative = path.relative(root, file).split(path.sep).join("/");

      if (!Object.hasOwn(original.files, relative)) {
        throw new Error(
          `Refusing to remove unmanifested compressed public asset: ${relative}`
        );
      }

      removedBytes += fs.statSync(file).size;
      fs.unlinkSync(file);
      removedPaths.push(relative);
      removed++;
    } else if (!entry.isFile()) {
      throw new Error(
        `Unsupported public build asset: ${path.relative(root, file)}`
      );
    }
  }
}

const publicRoot = path.join(root, "dist/public");
removeCompressedVariants(publicRoot);

function countFinalAssets(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      countFinalAssets(file);
    } else if (entry.isFile()) {
      sourceAssetCount++;
    }
  }
}

countFinalAssets(publicRoot);

// Retain validated hashes for untouched artifacts.
// Production startup still rehashes final artifacts.
const finalContract = finalizeBuildContractAfterPublicVariantRemoval(
  root,
  original,
  removedPaths
);

if (
  Object.keys(finalContract.files).some(
    file => file.startsWith("dist/public/") && /\.(?:br|gz)$/i.test(file)
  )
) {
  throw new Error("Final asset contract still contains removed compressed variants");
}

console.log(
  `   Verified ${sourceAssetCount} final public assets; removed ${removed} ` +
  `precompressed variants (${removedBytes} bytes); reused validated hashes ` +
  `for unchanged files.`
);
