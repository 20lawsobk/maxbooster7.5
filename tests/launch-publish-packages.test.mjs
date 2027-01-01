// Publishing on Replit installs the Python packages ("uv sync" into .pythonlibs)
// before the build starts. These tests hold the check that finds a folder uv
// would refuse, and the repair that puts it right.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { packageEnv, pythonEnvironmentState, readyPublishPackages } from "../scripts/launch/publish-packages.mjs";

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workspace = () => fs.mkdtempSync(path.join(os.tmpdir(), "publish-packages-"));
const write = (file, text = "") => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
/** What pip --target leaves behind: packages, and nothing that makes the folder an environment. */
const leftover = (root) => write(path.join(root, ".pythonlibs/lib/python3.12/site-packages/pytest/__init__.py"), "# pytest");
/** A stand-in for uv that builds the environment where it is told to, as the real one does. */
const uv = (calls, { ok = true, code = ok ? 0 : 2, output = "" } = {}) => async (command, parts, options) => {
  calls.push({ command, parts, options });
  if (ok) fs.symlinkSync("/no/such/python3", (fs.mkdirSync(path.join(options.env.UV_PROJECT_ENVIRONMENT, "bin"), { recursive: true }), path.join(options.env.UV_PROJECT_ENVIRONMENT, "bin/python3")));
  return { ok, code, output };
};

test("a folder is judged the way uv judges it", () => {
  const root = workspace(), folder = path.join(root, ".pythonlibs");
  assert.equal(pythonEnvironmentState(folder), "absent");
  fs.mkdirSync(folder);
  assert.equal(pythonEnvironmentState(folder), "empty");
  leftover(root);
  assert.equal(pythonEnvironmentState(folder), "broken"); // packages, but no Python: uv refuses it
  // uv takes bin/python3 or bin/python, as a file or a link, even a link that points nowhere
  fs.mkdirSync(path.join(folder, "bin"));
  fs.symlinkSync("/no/such/python", path.join(folder, "bin/python"));
  assert.equal(pythonEnvironmentState(folder), "environment");
  fs.rmSync(folder, { recursive: true });
  write(folder, "a file, not a folder");
  assert.equal(pythonEnvironmentState(folder), "broken");
});

test("nothing is touched where publishing can already install its packages", async () => {
  for (const prepare of [() => {}, (root) => fs.mkdirSync(path.join(root, ".pythonlibs")), (root) => write(path.join(root, ".pythonlibs/bin/python3"))]) {
    const root = workspace(), calls = [];
    prepare(root);
    const before = pythonEnvironmentState(path.join(root, ".pythonlibs"));
    const result = await readyPublishPackages({ root, repair: true, execute: uv(calls) });
    assert.deepEqual(result, { before, after: before, moved: null, built: false });
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(path.join(root, ".local")), false);
  }
});

test("without leave to repair, a broken folder is reported and left alone", async () => {
  const root = workspace(), calls = [];
  leftover(root);
  await assert.rejects(readyPublishPackages({ root, execute: uv(calls) }), /not a Python environment.*publishing stops at "uv sync".*--repair/s);
  assert.equal(calls.length, 0);
  assert.equal(pythonEnvironmentState(path.join(root, ".pythonlibs")), "broken");
});

test("a broken folder is moved aside, not deleted, and uv builds the real one as publishing would", async () => {
  const root = workspace(), calls = [], told = [];
  leftover(root);
  write(path.join(root, "pyproject.toml"), "[project]\nname = 'x'\n");
  const env = { PATH: "/bin", HOME: "/home/someone", UV_INDEX_URL: "https://packages.example.test/simple", UV_PUBLISH_TOKEN: "tok",
    PIP_INDEX_URL: "https://user:pass@packages.example.test/simple", STRIPE_SECRET_KEY: "sk_live_x", DATABASE_URL: "postgres://x" };
  const result = await readyPublishPackages({ root, env, repair: true, execute: uv(calls), tell: (line) => told.push(line), stamp: () => "T" });
  assert.deepEqual({ ...result, moved: path.relative(root, result.moved) }, { before: "broken", after: "environment", moved: ".local/launch/replaced/pythonlibs-T", built: true });
  // what was there is kept, out of the way
  assert.equal(fs.readFileSync(path.join(result.moved, "lib/python3.12/site-packages/pytest/__init__.py"), "utf8"), "# pytest");
  assert.match(told.join("\n"), /moved to \.local\/launch\/replaced\/pythonlibs-T/);
  // uv is asked for exactly what publishing asks, into the folder publishing uses, from the workspace
  assert.deepEqual([calls[0].command, calls[0].parts, calls[0].options.cwd], ["uv", ["sync"], root]);
  const given = calls[0].options.env;
  assert.equal(given.UV_PROJECT_ENVIRONMENT, path.join(root, ".pythonlibs"));
  // with the workspace's package settings and a home for its cache, and no secret: not the app's, not uv's
  assert.deepEqual([given.PATH, given.HOME, given.UV_INDEX_URL], ["/bin", "/home/someone", "https://packages.example.test/simple"]);
  for (const secret of ["UV_PUBLISH_TOKEN", "PIP_INDEX_URL", "STRIPE_SECRET_KEY", "DATABASE_URL"]) assert.equal(secret in given, false, secret);
  // a second look finds nothing to do
  assert.equal((await readyPublishPackages({ root, env, repair: true, execute: uv(calls) })).moved, null);
  assert.equal(calls.length, 1);
});

test("when uv still fails the launch stops and says why; where uv or a project file is missing, an absent folder is right", async () => {
  const failing = workspace();
  leftover(failing); write(path.join(failing, "pyproject.toml"));
  await assert.rejects(readyPublishPackages({ root: failing, repair: true, execute: uv([], { ok: false, output: "error: No solution found when resolving dependencies\n" }) }),
    (error) => /"uv sync" still fails/.test(error.message) && /No solution found/.test(error.details.join()));
  const noUv = workspace();
  leftover(noUv); write(path.join(noUv, "pyproject.toml"));
  assert.equal((await readyPublishPackages({ root: noUv, repair: true, execute: uv([], { ok: false, code: 127 }) })).after, "absent");
  const noProject = workspace(), calls = [];
  leftover(noProject);
  assert.deepEqual([(await readyPublishPackages({ root: noProject, repair: true, execute: uv(calls) })).after, calls.length], ["absent", 0]);
});

test("the package settings passed to uv never carry a login", () => {
  const env = packageEnv({ PATH: "/bin", UV_PYTHON_DOWNLOADS: "never", PIP_CONFIG_FILE: "/etc/pip.conf", UV_INDEX_PASSWORD: "p", UV_INDEX: "https://a:b@x.example.test/", OPENAI_API_KEY: "k" }, { UV_PROJECT_ENVIRONMENT: "/w/.pythonlibs" });
  assert.deepEqual(env, { PATH: "/bin", UV_PYTHON_DOWNLOADS: "never", PIP_CONFIG_FILE: "/etc/pip.conf", UV_PROJECT_ENVIRONMENT: "/w/.pythonlibs" });
});

test("run from the Shell it looks without changing anything, and repairs only when asked", () => {
  const root = workspace();
  leftover(root); // no pyproject.toml: the repair needs no uv here
  const script = path.join(source, "scripts/launch/publish-packages.mjs");
  const look = (...args) => { try { return { code: 0, out: execFileSync(process.execPath, [script, root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) }; } catch (error) { return { code: error.status, out: `${error.stdout}${error.stderr}` }; } };
  const first = look();
  assert.equal(first.code, 1);
  assert.match(first.out, /not a Python environment/);
  assert.equal(pythonEnvironmentState(path.join(root, ".pythonlibs")), "broken");
  const repaired = look("--repair");
  assert.equal(repaired.code, 0);
  assert.match(repaired.out, /Put right/);
  assert.deepEqual([look().code, pythonEnvironmentState(path.join(root, ".pythonlibs"))], [0, "absent"]);
});

test("the test runner can no longer make the folder that stopped publishing", () => {
  const runner = fs.readFileSync(path.join(source, "scripts/testing/run-python-suites.py"), "utf8");
  // the only writer of test tools installs into its own folder, and .pythonlibs is only ever read
  assert.match(runner, /target = test_tools_folder\(root, version\)/);
  assert.match(runner, /return Path\(root\) \/ '\.local' \/ 'python-test-tools'/);
  assert.doesNotMatch(runner, /--target[^\n]*pythonlibs|target = [^\n]*pythonlibs/);
});
