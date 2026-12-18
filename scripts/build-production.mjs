// Serialize ordinary compilation with the historical publishing pipeline.
import path from "node:path";
import {fileURLToPath} from "node:url";
import {createHash} from "node:crypto";
import {spawn} from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const inheritedPublishing = process.env.DEPLOY_PACK === "1" &&
  process.env.PUBLISH_PAYLOAD_CLEANUP === "1" &&
  process.env.PUBLISH_BUILD_ROOT === root &&
  process.env.PUBLISH_SHELL_PACKS_CAPSULES === "1";
const compile = [process.execPath, "--import", "tsx", "script/build.ts"];
const identity = createHash("sha256").update(root).digest("hex");
const command = inheritedPublishing ? compile : [
  "flock", "-n", "-E", "73", `/tmp/maxbooster-publishing-${identity}.lock`, ...compile,
];
const child = spawn(command[0], command.slice(1), {
  cwd: root, env: process.env, stdio: "inherit", detached: true,
});
const stop = signal => {
  if (!child.pid) return;
  try { process.kill(-child.pid, signal); }
  catch (error) {
    if (error.code !== "ESRCH") {
      console.error(`[production-build] could not forward ${signal} to script/build.ts: ${error.code ?? error.name}: ${error.message}`);
    }
  }
};
process.on("SIGINT", () => {
  console.error("[production-build] received SIGINT; forwarding it to script/build.ts (signal source is not available here)");
  stop("SIGINT");
});
process.on("SIGTERM", () => {
  console.error("[production-build] received SIGTERM; forwarding it to script/build.ts (signal source is not available here)");
  stop("SIGTERM");
});
child.on("error", error => {
  console.error(`[production-build] could not launch script/build.ts: ${error.code ?? error.name}: ${error.message}`);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  if (signal) {
    console.error(`[production-build] script/build.ts was terminated by ${signal}; the signal source is not available to this process`);
  } else if (code === 0) {
    console.log("[production-build] script/build.ts exited successfully (status 0)");
  } else {
    console.error(`[production-build] script/build.ts exited with status ${code ?? "unknown"}`);
  }
  stop("SIGTERM");
  if (code === 73) console.error("Another build/publishing pipeline owns this root; no compilation started.");
  process.exitCode = code ?? (signal ? 1 : 0);
});
