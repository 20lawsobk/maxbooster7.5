import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const repo = process.cwd();
const compileScript = path.join(repo, "deploy/compile.mjs");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-build-diagnostics-"));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  function executable(name, source) {
    const file = path.join(bin, name);
    fs.writeFileSync(file, source);
    fs.chmodSync(file, 0o755);
    return file;
  }

  function compileEnv() {
    return {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      DEPLOY_PACK: "1",
      PUBLISH_PAYLOAD_CLEANUP: "1",
      PUBLISH_BUILD_ROOT: repo,
    };
  }

  function runCompile() {
    return spawnSync(process.execPath, [compileScript], {
      cwd: repo,
      env: compileEnv(),
      encoding: "utf8",
      timeout: 20_000,
    });
  }

  return { root, bin, executable, compileEnv, runCompile };
}

test("deployment compile reports the child build's nonzero exit status", t => {
  const f = fixture(t);
  f.executable("npm", "#!/bin/sh\nprintf 'fixture npm ran\\n' >&2\nexit 23\n");

  const result = f.runCompile();
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 1, output);
  assert.match(output, /compile: starting canonical production build/);
  assert.match(output, /fixture npm ran/);
  assert.match(output, /npm run build exited with status 23/);
  assert.doesNotMatch(output, /completed successfully/);
});

test("deployment compile reports a child build terminated by signal", t => {
  const f = fixture(t);
  f.executable("npm", "#!/bin/sh\nkill -TERM $$\n");

  const result = f.runCompile();
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 1, output);
  assert.match(output, /npm run build was terminated by SIGTERM/);
  assert.doesNotMatch(output, /completed successfully/);
});

test("deployment shell reports the exact phase and exit status", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-build-phase-"));
  const bin = path.join(root, "bin");
  fs.mkdirSync(path.join(root, "deploy"), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.copyFileSync(path.join(repo, "deploy/build.sh"), path.join(root, "deploy/build.sh"));
  for (const directory of [
    "client", "server", "shared", "src", "dns-node", "dns-os",
    "external/maxcore", "external/pdim",
  ]) fs.mkdirSync(path.join(root, directory), { recursive: true });

  for (const tool of ["node", "pnpm", "curl", "tar", "zstd", "flock"]) {
    const file = path.join(bin, tool);
    fs.writeFileSync(file, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(file, 0o755);
  }
  const npm = path.join(bin, "npm");
  fs.writeFileSync(npm, "#!/bin/sh\nexit 29\n");
  fs.chmodSync(npm, 0o755);

  const result = spawnSync("/bin/bash", [path.join(root, "deploy/build.sh")], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      DEPLOY_PACK: "1",
      PUBLISH_PAYLOAD_CLEANUP: "1",
      PUBLISH_BUILD_ROOT: root,
    },
    encoding: "utf8",
    timeout: 20_000,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 29, output);
  assert.match(output, /phase failed: Install root dependencies \(exit status 29\)/);
});
