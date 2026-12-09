import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (process.argv.includes("--fetch")) {
  console.error("--fetch is no longer supported. Set MAXCORE_CHECKPOINT_PATH to the imported checkpoint.");
  process.exit(2);
}
const result = spawnSync(process.env.MAXBOOSTER_PYTHON || "python3", [
  path.join(root, "external/maxcore/artifacts/ai-training-server/ai_model/model/checkpoint_release.py"),
], { cwd: root, stdio: "inherit" });
if (result.error) console.error(`Checkpoint preparation could not run: ${result.error.message}`);
process.exit(result.status ?? 1);
