// Route deployment compilation through the project's canonical production
// builder. It precompresses public assets, provisions portable Python, emits
// the restore/bootstrap files, and honors DEPLOY_PACK=1 for verified zstd
// runtime capsules.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPublishingEnvironment } from "../script/lib/deploymentPackRecovery.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function runProductionBuild(cwd = root, env = process.env) {
  if (!isPublishingEnvironment(env, cwd)) {
    throw new Error("Refusing deployment packing outside the root-scoped disposable publishing context");
  }
  const childEnv = { ...env, DEPLOY_PACK: "1" };
  console.log("compile: starting canonical production build (npm run build)");
  const result = spawnSync("npm", ["run", "build"], {
    cwd,
    env: childEnv,
    stdio: "inherit",
  });
  if (result.error) {
    const code = result.error.code ? ` (${result.error.code})` : "";
    throw new Error(`could not start npm run build${code}: ${result.error.message}`, { cause: result.error });
  }
  if (result.signal) {
    throw new Error(`npm run build was terminated by ${result.signal}; no exit status was returned`);
  }
  if (result.status !== 0) {
    throw new Error(`npm run build exited with status ${result.status ?? "unknown"}`);
  }
  console.log("compile: canonical production build completed successfully (exit status 0)");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    runProductionBuild();
  } catch (error) {
    console.error(`compile failed: ${error.message}`);
    process.exit(1);
  }
}
