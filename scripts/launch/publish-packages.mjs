/**
 * Can Replit install the Python packages when it publishes?
 *
 * Before the build starts, publishing runs "uv lock" and then "uv sync" into
 * <workspace>/.pythonlibs. uv refuses a folder there that holds anything but
 * is not a Python environment (nothing at bin/python3), and publishing stops
 * at "Package installation failed" before one line of the build has run:
 *
 *   error: Project virtual environment directory `…/.pythonlibs` cannot be
 *   used because it is not a valid Python environment (no Python executable
 *   was found)
 *
 * This finds that state and puts it right. The folder is moved aside, never
 * deleted, and uv builds the real environment in its place, the same way
 * publishing would.
 *
 *   node scripts/launch/publish-packages.mjs [workspace]            look only
 *   node scripts/launch/publish-packages.mjs [workspace] --repair   and put it right
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cleanEnv, run, tail } from "./lib.mjs";

/** What uv makes of a folder it is told to use: "absent", "empty", "environment" or "broken". */
export function pythonEnvironmentState(folder) {
  if (!fs.lstatSync(folder, { throwIfNoEntry: false })) return "absent";
  if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return "broken";
  if (!fs.readdirSync(folder).length) return "empty";
  // uv's own rule: bin/python3 or bin/python, as a file or as a link, even a link that points nowhere.
  return ["python3", "python"].some((name) => fs.lstatSync(path.join(folder, "bin", name), { throwIfNoEntry: false }))
    ? "environment" : "broken";
}

/** The tools, a home for uv's cache, and the workspace's own uv and pip settings (which package index to use). No secret of the app,
 * and none of uv's either: a setting that names a token or password, or an address with a login in it, is left out. */
export function packageEnv(env, extra = {}) {
  const settings = Object.entries(env).filter(([name, value]) =>
    (/^(?:UV|PIP)_[A-Z0-9_]+$/.test(name) && !/TOKEN|PASSWORD|SECRET|CREDENTIAL|USERNAME/.test(name) && !/:\/\/[^/@\s]*:[^/@\s]*@/.test(value ?? ""))
    || /^(?:HOME|XDG_CACHE_HOME)$/.test(name));
  return { ...cleanEnv(env), ...Object.fromEntries(settings), ...extra };
}

/**
 * Looks at <root>/.pythonlibs and, with `repair`, puts a broken one right.
 * Returns { before, after, moved, built }. Throws when publishing would still fail.
 */
export async function readyPublishPackages({
  root, env = process.env, execute = run, repair = false, tell = () => {},
  stamp = () => new Date().toISOString().replace(/[:.]/g, "-"),
}) {
  const folder = path.join(root, ".pythonlibs");
  const before = pythonEnvironmentState(folder);
  if (before !== "broken") return { before, after: before, moved: null, built: false };
  const why = `${folder} holds files but is not a Python environment (there is no bin/python3 in it), so publishing stops at "uv sync" before the build starts.`;
  if (!repair) throw new Error(`${why} Run: node scripts/launch/publish-packages.mjs --repair`);
  const moved = path.join(root, ".local", "launch", "replaced", `pythonlibs-${stamp()}`);
  fs.mkdirSync(path.dirname(moved), { recursive: true });
  fs.renameSync(folder, moved);
  tell(`   • ${why} It was moved to ${path.relative(root, moved)}.`);
  // Build the real one the way publishing does. Where there is no project file
  // or no uv, an absent folder is right as it is: uv makes it when publishing.
  let built = false;
  if (fs.existsSync(path.join(root, "pyproject.toml"))) {
    const done = await execute("uv", ["sync"], { cwd: root, env: packageEnv(env, { UV_PROJECT_ENVIRONMENT: folder }), timeoutMs: 20 * 60_000 });
    built = done.ok;
    if (!done.ok && done.code !== 127) {
      throw Object.assign(new Error(`The broken folder is out of the way, but "uv sync" still fails, so publishing would too.`), { details: tail(done.output, 6) });
    }
  }
  const after = pythonEnvironmentState(folder);
  if (after === "broken") throw new Error(`"uv sync" ran, but ${folder} is still not a Python environment.`);
  return { before, after, moved, built };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const root = path.resolve(args.find((arg) => !arg.startsWith("--")) ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."));
  try {
    const result = await readyPublishPackages({ root, repair: args.includes("--repair"), tell: console.log });
    console.log(result.moved
      ? `Put right: .pythonlibs is now ${result.after === "environment" ? "a real Python environment" : "out of the way, and publishing makes a new one"}.`
      : `Nothing to do: .pythonlibs is ${{ absent: "not there, and publishing makes it", empty: "empty, and publishing fills it", environment: "a Python environment" }[result.before]}.`);
  } catch (error) {
    console.error(error.message);
    for (const line of error.details ?? []) console.error(`  ${line}`);
    process.exitCode = 1;
  }
}
