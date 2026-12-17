import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("build.sh --check verifies compatible package managers without starting a build",()=>{
  let output;
  try {
    output=execFileSync("bash",["build.sh","--check"],{
      encoding:"utf8",timeout:90000,
    });
  } catch(error) {
    error.message+=`\nBuild check output:\n${error.stdout??""}\n${error.stderr??""}`;
    throw error;
  }
  assert.match(output,/\[toolchain\] Probing Node:/);
  assert.match(output,/\[toolchain\] Resolving compatible npm/);
  assert.match(output,/\[toolchain\] Resolving compatible pnpm/);
  for (const manager of ["npm", "pnpm"]) {
    const version = JSON.parse(fs.readFileSync("package.json", "utf8"))
      .packageManager.match(new RegExp(`^${manager}@(\\S+)$`))?.[1];
    if (version) assert.match(output, new RegExp(`Preserved ${manager} ${version.replaceAll(".", "\\.")}`));
  }
  assert.match(output,/Toolchain verified; build not executed/);
  assert.doesNotMatch(output,/==> \[\d+\/\d+\]/);
});

test("build.sh announces and cleans up a toolchain failure before any step runs",t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"build-toolchain-failure-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.writeFileSync(path.join(root,"package.json"),JSON.stringify({packageManager:"npm@0.0.0"}));
  for (const file of [
    "build.sh",
    "script/deployment/publishing-context.sh",
    "script/deployment/toolchain.sh",
    "script/lib/deploymentPackRecovery.mjs",
  ]) {
    fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});
    fs.copyFileSync(file,path.join(root,file));
  }
  const before=new Set(fs.readdirSync("/tmp").filter(p=>p.startsWith("deployment-tools.")));
  let failure;
  try {
    execFileSync("bash",["build.sh","--check"],{
      cwd:root,encoding:"utf8",timeout:90000,stdio:"pipe",
    });
  } catch(error) {failure=error;}
  assert.ok(failure);
  assert.match(failure.stderr,/No compatible durable npm installation found/);
  assert.match(failure.stdout,/\[toolchain\] Resolving compatible npm/);
  assert.doesNotMatch(failure.stdout,/==> \[\d+\/\d+\]/);
  const after = new Set(fs.readdirSync("/tmp").filter((p) => p.startsWith("deployment-tools.")));
  assert.deepEqual(
    [...after].filter((entry) => !before.has(entry)),
    [],
    "this failed toolchain check must not leak a new temporary toolchain directory",
  );
  assert.ok(fs.existsSync(path.join(root,"package.json")));
});
