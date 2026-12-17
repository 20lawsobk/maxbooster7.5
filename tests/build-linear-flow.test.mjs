import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const buildSh = path.resolve("build.sh");

// Sources build.sh (which defines everything and runs nothing), then runs the
// caller's body with the real runner, traps and cleanup.
function harness(body) {
  return `
    source ${JSON.stringify(buildSh)}
    tools=$(mktemp -d /tmp/build-linear-flow-tools.XXXXXX)
    echo "$tools" > "$TOOLS_FILE"
    ${body}
  `;
}

function runHarness(t, body, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "build-linear-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, TOOLS_FILE: path.join(dir, "tools"), ...extraEnv };
  return { dir, env, script: harness(body) };
}

test("steps run in the documented order and each one has an implementation", () => {
  const source = fs.readFileSync(buildSh, "utf8");
  const steps = source.match(/^STEPS=\(([\s\S]*?)^\)/m)[1]
    .split("\n").map(line => line.replace(/#.*/, "").trim()).filter(Boolean);

  assert.deepEqual(steps, [
    "node", "cleanup", "diffusion", "dependencies", "rust", "python", "packer", "assets",
    "app_capsule", "prune", "pack_node", "pack_python", "pack_maxcore", "pack_pdim",
    "source", "remainder", "finalize",
  ]);

  const defined = [...source.matchAll(/^step_([a-z_]+)\(\)/gm)].map(match => match[1]);
  assert.deepEqual([...defined].sort(), [...steps].sort(),
    "every step has a function and no function is left out of the order");

  // Source is packed and deleted only after everything that reads it.
  for (const later of ["pack_node", "pack_python", "pack_maxcore", "pack_pdim"]) {
    assert.ok(steps.indexOf(later) < steps.indexOf("source"));
  }
  assert.ok(steps.indexOf("source") < steps.indexOf("remainder"));
  assert.equal(steps.at(-1), "finalize");
});

test("the runner stops at the first failed step and names it", t => {
  const { env, script } = runHarness(t, `
    STEPS=(one two three)
    step_one()   { echo ran-one; }
    step_two()   { echo ran-two; exit 3; }
    step_three() { echo ran-three; }
    install_runner_traps
    run_steps
  `);
  const result = spawnSync("bash", ["-c", script], { encoding: "utf8", env, timeout: 20_000 });

  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /\[1\/3\] one finished in \d+s/);
  assert.match(result.stdout, /ran-two/);
  assert.doesNotMatch(result.stdout, /ran-three/);
  assert.match(result.stderr, /Step two failed with exit status 3/);
  assert.doesNotMatch(result.stdout, /All 3 steps finished/);
  assert.equal(fs.existsSync(fs.readFileSync(env.TOOLS_FILE, "utf8").trim()), false,
    "the tools directory is removed on failure");
});

test("an errexit failure inside a step fails the step instead of continuing", t => {
  const { env, script } = runHarness(t, `
    STEPS=(one two)
    step_one() { false; echo reached-after-false; }
    step_two() { echo ran-two; }
    install_runner_traps
    run_steps
  `);
  const result = spawnSync("bash", ["-c", script], { encoding: "utf8", env, timeout: 20_000 });

  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /reached-after-false|ran-two/);
  assert.match(result.stderr, /Step one failed/);
});

test("a completed run reports every step and removes its tools directory", t => {
  const { env, script } = runHarness(t, `
    STEPS=(one two)
    step_one() { echo ran-one; }
    step_two() { echo ran-two; }
    install_runner_traps
    run_steps
  `);
  const result = spawnSync("bash", ["-c", script], { encoding: "utf8", env, timeout: 20_000 });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /All 2 steps finished in \d+s/);
  assert.equal(fs.existsSync(fs.readFileSync(env.TOOLS_FILE, "utf8").trim()), false);
});

test("SIGTERM stops the running step's whole process tree before the build exits", async t => {
  const { dir, env, script } = runHarness(t, `
    STEPS=(hang later)
    step_hang() {
      bash -c 'sleep 300 & echo $! > "$GRANDCHILD_FILE"; wait' &
      echo $! > "$CHILD_FILE"
      echo step-running
      wait
    }
    step_later() { echo ran-later; }
    install_runner_traps
    run_steps
  `, {});
  env.GRANDCHILD_FILE = path.join(dir, "grandchild.pid");
  env.CHILD_FILE = path.join(dir, "child.pid");

  const build = spawn("bash", ["-c", script], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  build.stdout.on("data", chunk => { stdout += chunk; });
  build.stderr.on("data", chunk => { stderr += chunk; });
  const exited = new Promise(resolve => build.on("exit", (code, signal) => resolve({ code, signal })));
  t.after(() => build.kill("SIGKILL"));

  const deadline = Date.now() + 10_000;
  while (!(fs.existsSync(env.GRANDCHILD_FILE) && /step-running/.test(stdout)) && Date.now() < deadline) {
    await delay(20);
  }
  assert.ok(fs.existsSync(env.GRANDCHILD_FILE), `the step must start its grandchild\n${stdout}${stderr}`);
  const grandchild = Number(fs.readFileSync(env.GRANDCHILD_FILE, "utf8"));
  assert.doesNotThrow(() => process.kill(grandchild, 0), "grandchild is alive before the signal");

  build.kill("SIGTERM");
  const { code, signal } = await exited;

  assert.equal(signal, null, "the script handles SIGTERM itself");
  assert.equal(code, 143, stdout + stderr);
  assert.match(stderr, /Received TERM during step hang/);
  assert.doesNotMatch(stdout, /ran-later/);
  assert.throws(() => process.kill(grandchild, 0), { code: "ESRCH" },
    "the step's descendants are gone when the build exits");
  assert.equal(fs.existsSync(fs.readFileSync(env.TOOLS_FILE, "utf8").trim()), false);
});

test("--step rejects an unknown step and a missing name", () => {
  const unknown = spawnSync("bash", [buildSh, "--step", "not-a-real-step"], { encoding: "utf8", timeout: 20_000 });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown build step: not-a-real-step/);

  const missing = spawnSync("bash", [buildSh, "--step"], { encoding: "utf8", timeout: 20_000 });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Usage: bash build\.sh --step NAME/);

  const other = spawnSync("bash", [buildSh, "--executive-task", "node"], { encoding: "utf8", timeout: 20_000 });
  assert.equal(other.status, 1);
  assert.match(other.stderr, /Unknown argument: --executive-task/);
});

test("--check verifies the toolchain, builds nothing and leaves no tools directory", () => {
  const listTools = () => new Set(fs.readdirSync("/tmp").filter(name => name.startsWith("deployment-tools.")));
  const before = listTools();
  const result = spawnSync("bash", [buildSh, "--check"], { encoding: "utf8", timeout: 120_000 });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /\[toolchain\] Resolving compatible npm/);
  assert.match(result.stdout, /\[toolchain\] Resolving compatible pnpm/);
  assert.match(result.stdout, /App capsule will be skipped/);
  assert.match(result.stdout, /Toolchain verified; build not executed/);
  assert.doesNotMatch(result.stdout, /\[1\/\d+\]/);
  assert.deepEqual([...listTools()].filter(name => !before.has(name)), []);
});
