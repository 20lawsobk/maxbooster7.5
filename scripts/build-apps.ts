import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function run(command: string, args: string[], cwd = root): void {
  const result = spawnSync(command, args, { cwd, env: process.env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with status ${result.status ?? "unknown"}`);
  }
}

function buildDesktop(): void {
  run(npm, ["run", "build"]);
  run(process.execPath, [path.join(root, "scripts/patch-electron-builder-transport.mjs")]);
  run(npm, [
    "exec", "--", "electron-builder",
    "--projectDir", root,
    "--config", path.join(root, "electron-builder.config.cjs"),
    "--publish", "never",
  ]);
}

function mobilePlatforms(): Array<"android" | "ios"> {
  const targets: Array<"android" | "ios"> = process.platform === "darwin"
    ? ["android", "ios"]
    : ["android"];
  const missing = targets.filter((target) => !existsSync(path.join(root, target)));
  if (missing.length) {
    const platformNames = missing.map((target) => `${target}/`).join(", ");
    throw new Error(
      `Cannot build the mobile client: native project source is missing (${platformNames}). ` +
      "Add the Capacitor platform project before requesting a native build.",
    );
  }
  if (targets.includes("android")) {
    if (!existsSync(path.join(root, "android/gradlew"))) {
      throw new Error("Cannot build Android: android/gradlew is missing from the native project.");
    }
    if (!process.env.ANDROID_HOME && !process.env.ANDROID_SDK_ROOT) {
      throw new Error("Cannot build Android: ANDROID_HOME or ANDROID_SDK_ROOT must point to an installed SDK.");
    }
  }
  if (targets.includes("ios") && !existsSync(path.join(root, "ios/App/App.xcodeproj"))) {
    throw new Error("Cannot build iOS: ios/App/App.xcodeproj is missing from the native project.");
  }
  return targets;
}

function buildMobile(): void {
  const targets = mobilePlatforms();
  run(npm, ["run", "build"]);
  for (const target of targets) {
    run(npm, ["exec", "--", "cap", "sync", target]);
    if (target === "android") {
      run(path.join(root, "android/gradlew"), ["--no-daemon", "assembleDebug"], path.join(root, "android"));
    } else {
      run("xcodebuild", [
        "-project", path.join(root, "ios/App/App.xcodeproj"),
        "-scheme", "App",
        "-sdk", "iphonesimulator",
        "-configuration", "Debug",
        "CODE_SIGNING_ALLOWED=NO",
      ]);
    }
  }
}

function main(): void {
  const target = process.argv[2];
  switch (target) {
    case "desktop":
      buildDesktop();
      return;
    case "mobile":
      buildMobile();
      return;
    case "desktop+mobile":
    case "all":
      buildDesktop();
      buildMobile();
      return;
    case "version":
      console.log(packageJson.version);
      return;
    default:
      throw new Error("Usage: tsx scripts/build-apps.ts <desktop|mobile|desktop+mobile|all|version>");
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
