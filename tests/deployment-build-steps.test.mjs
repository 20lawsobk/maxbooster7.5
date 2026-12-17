import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import {
  clampDeploymentCapacity,
  DEDICATED_DEPLOYMENT_LIMITS,
  liveCapacity,
} from "../script/deployment/capacity.mjs";

test("deployment resource ceiling matches the configured dedicated machine",()=>{
 assert.deepEqual(DEDICATED_DEPLOYMENT_LIMITS,{cpus:16,memoryGB:64});
 assert.deepEqual(clampDeploymentCapacity({cpus:32,memoryGB:128}),{cpus:16,memoryGB:64});
 assert.deepEqual(clampDeploymentCapacity({cpus:8,memoryGB:32}),{cpus:8,memoryGB:32});
 assert.throws(()=>clampDeploymentCapacity({cpus:0,memoryGB:64}),/Invalid detected deployment capacity/);
 const live=liveCapacity();
 assert.ok(live.cpus>0&&live.cpus<=16);
 assert.ok(live.memoryMB>0&&live.memoryMB<=65536);
 assert.ok(live.usedMB>=0&&live.usedMB<=live.memoryMB);
 assert.ok(live.availableMB<=live.memoryMB);
});
test("actual build.sh pack_python step removes only its fixture source and restores it", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "build-real-pack-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.mkdirSync(path.join(root, "python_runtime"));
  fs.copyFileSync("build.sh", path.join(root, "build.sh"));
  fs.writeFileSync(path.join(root, "python_runtime/payload"), "roundtrip fixture".repeat(100));
  fs.copyFileSync("dist/pdim-restore.mjs", path.join(root, "dist/pdim-restore.mjs"));
  buildSync({ entryPoints: ["script/publish-capsules.ts"], bundle: true, platform: "node", format: "esm",
    outfile: path.join(root, "dist/publish-capsules.mjs") });

  const result = spawnSync("bash", [path.join(root, "build.sh"), "--step", "pack_python"],
    { cwd: root, encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr + result.stdout);

  assert.equal(fs.existsSync(path.join(root, "python_runtime")), false);
  const { restoreCapsule } = await import(pathToFileURL(path.join(root, "dist/pdim-restore.mjs")));
  assert.equal(await restoreCapsule("python_runtime.pdim", "python_runtime.manifest.json", "python_runtime"), true);
  assert.equal(fs.readFileSync(path.join(root, "python_runtime/payload"), "utf8"), "roundtrip fixture".repeat(100));
});

test("pack steps fail instead of claiming a capsule when the directory is missing", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "build-pack-missing-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.copyFileSync("build.sh", path.join(root, "build.sh"));

  const result = spawnSync("bash", [path.join(root, "build.sh"), "--step", "pack_pdim"],
    { cwd: root, encoding: "utf8", timeout: 20_000 });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Required capsule input directory missing: external\/pdim/);
  assert.equal(fs.existsSync(path.join(root, "external_pdim.pdim")), false);
});

test("the Rust step hands its assigned CPU budget to Cargo and Go", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "build-rust-budget-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(root, "script/deployment"), { recursive: true });
  fs.copyFileSync("build.sh", path.join(root, "build.sh"));
  fs.copyFileSync("script/deployment/capacity.mjs", path.join(root, "script/deployment/capacity.mjs"));
  fs.writeFileSync(path.join(root, "scripts/build-boosterstate.sh"),
    '#!/bin/sh\nprintf "%s %s" "$CARGO_BUILD_JOBS" "$GOMAXPROCS" > budget\n', { mode: 0o755 });

  const result = spawnSync("bash", [path.join(root, "build.sh"), "--step", "rust"], {
    cwd: root, encoding: "utf8", timeout: 20_000, env: { ...process.env, DEPLOY_TASK_CPU: "1" },
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(fs.readFileSync(path.join(root, "budget"), "utf8"), "1 1");
});

test("portable Python provisioning stages downloads and rejects host-runtime fallback",()=>{
 const build=fs.readFileSync(new URL("../build.sh",import.meta.url),"utf8");
  assert.match(build,/provisionPortablePython\.mjs/);
  const provision=fs.readFileSync(new URL("../script/lib/provisionPortablePython.mjs",import.meta.url),"utf8");
  assert.match(provision,/--output/);
  assert.match(provision,/mkdtempSync/);
  assert.match(provision,/replaceRuntime/);
  assert.doesNotMatch(provision,/curl[^\n]*\|[^\n]*tar/);
 assert.doesNotMatch(build,/python3" -m venv/);
});
test("node_modules pruning preserves runtime sources and notices while dropping package-only trees",t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"build-prune-"));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 fs.copyFileSync("build.sh",path.join(root,"build.sh"));
  fs.mkdirSync(path.join(root,"script/lib"),{recursive:true});
  fs.copyFileSync("script/lib/pruneRuntimeNodeModules.mjs",
   path.join(root,"script/lib/pruneRuntimeNodeModules.mjs"));
 const files=[
  ["node_modules/pkg/runtime.js","runtime"],
  ["node_modules/pkg/runtime.js.map","map"],
  ["node_modules/pkg/types.d.ts","types"],
  ["node_modules/pkg/source.ts","source"],
  ["node_modules/pkg/README.md","readme"],
   ["node_modules/pkg/LICENSE","license"],
   ["node_modules/pkg/NOTICE.txt","notice"],
  ["node_modules/pkg/test/test.js","test"],
  ["node_modules/pkg/docs/index.html","docs"],
  ["node_modules/pkg/doc/namespace.js","runtime doc namespace"],
   ["node_modules/pkg/examples/third-party/NOTICE","example notice"],
  ["node_modules/@tensorflow/tfjs-backend-webgl/dist/backend.js","required backend"],
 ];
 for(const [name,contents] of files){
  const filename=path.join(root,name);
  fs.mkdirSync(path.dirname(filename),{recursive:true});
  fs.writeFileSync(filename,contents);
 }
 fs.writeFileSync(path.join(root,"node_modules/.pdim-restored"),"fixture marker");
 const result=spawnSync(process.execPath,[
  path.resolve("script/lib/pruneRuntimeNodeModules.mjs"),root,
 ],{cwd:root,encoding:"utf8",timeout:10000});
 assert.equal(result.status,0,result.stderr+result.stdout);
 for(const [name] of files){
  const filename=path.join(root,name);
   const shouldRemain=name.endsWith("/runtime.js") ||
     name.endsWith("/namespace.js") || name.endsWith("/backend.js") ||
     name.endsWith("/source.ts") || name.endsWith("/types.d.ts") ||
     name.endsWith("/README.md") || name.endsWith("/LICENSE") ||
     name.endsWith("/NOTICE.txt") || name.endsWith("/NOTICE");
  assert.equal(fs.existsSync(filename),shouldRemain,`${name} retention`);
 }
 assert.ok(fs.existsSync(path.join(root,"node_modules/.pdim-restored")));
 const build=fs.readFileSync("build.sh","utf8");
  const prune=build.slice(build.indexOf("step_prune()"),build.indexOf("pack_directory_capsule()"));
  assert.match(prune,/pruneRuntimeNodeModules\.mjs/);
  assert.doesNotMatch(prune,/find node_modules/);
 assert.doesNotMatch(build,/\bdu\b|sha256sum source\.pdim/);
});
test("managed FFmpeg bypasses the GitHub download and performs real audio/video encodes",t=>{
 const binary=path.resolve("node_modules/ffmpeg-static/ffmpeg");
 const resolver=spawnSync("bash",["-c",
  'source script/deployment/ffmpeg-path.sh; export FFMPEG_BIN="$1"; resolve_ffmpeg && verify_ffmpeg_capabilities && printf "%s" "$FFMPEG_BIN"',
  "ffmpeg-path-test",binary],{encoding:"utf8",timeout:30000});
 assert.equal(resolver.status,0,resolver.stderr+resolver.stdout);
 assert.equal(resolver.stdout.trim().split("\n").at(-1),binary);
 const env={...process.env,FFMPEG_BIN:binary};
 const install=spawnSync(process.execPath,["node_modules/ffmpeg-static/install.js"],
  {encoding:"utf8",env,timeout:10000});
 assert.equal(install.status,0,install.stderr);
 assert.match(install.stdout,/is installed already/);
 assert.doesNotMatch(install.stdout+install.stderr,/github\.com\/eugeneware/);
 const resolved=spawnSync(process.execPath,["-p","require('ffmpeg-static')"],
  {encoding:"utf8",env,timeout:10000});
 assert.equal(resolved.status,0,resolved.stderr);
 assert.equal(resolved.stdout.trim(),binary);
 const system=spawnSync("bash",["-c",
  'source script/deployment/ffmpeg-path.sh; unset FFMPEG_BIN FFMPEG_PATH FFPROBE_PATH; resolve_ffmpeg && verify_ffmpeg_capabilities && printf "%s\\n%s" "$FFMPEG_BIN" "$FFPROBE_PATH"'],
  {encoding:"utf8",timeout:30000});
 assert.equal(system.status,0,system.stderr+system.stdout);
 const systemPaths=system.stdout.trim().split("\n").slice(-2);
 const [systemFfmpeg,systemFfprobe]=systemPaths;
 assert.match(systemFfmpeg,/ffmpeg-full/);
 const mediaDir=fs.mkdtempSync(path.join(os.tmpdir(),"ffmpeg-system-smoke-"));
 t.after(()=>fs.rmSync(mediaDir,{recursive:true,force:true}));
 const audioPath=path.join(mediaDir,"smoke.mp3");
 const audio=spawnSync(systemFfmpeg,[
  "-hide_banner","-v","error","-f","lavfi","-i","sine=frequency=440:duration=0.8",
  "-af","rubberband=tempo=1.1:pitch=1.0:formant=preserved,loudnorm=I=-14:TP=-1.5:LRA=11",
  "-c:a","libmp3lame","-y",audioPath,
 ],{encoding:"utf8",timeout:30000});
 assert.equal(audio.status,0,audio.stderr);
 const videoPath=path.join(mediaDir,"smoke.mp4");
 const video=spawnSync(systemFfmpeg,[
  "-hide_banner","-v","error","-f","lavfi","-i","color=c=blue:s=64x64:d=0.5",
  "-c:v","libx264","-pix_fmt","yuv420p","-t","0.5","-y",videoPath,
 ],{encoding:"utf8",timeout:30000});
 assert.equal(video.status,0,video.stderr);
 for(const [mediaPath,codec] of [[audioPath,"mp3"],[videoPath,"h264"]]){
  const probe=spawnSync(systemFfprobe,[
   "-v","error","-show_entries","stream=codec_name","-of","csv=p=0",mediaPath,
  ],{encoding:"utf8",timeout:10000});
  assert.equal(probe.status,0,probe.stderr);
  assert.equal(probe.stdout.trim(),codec);
 }
 const invalid=spawnSync("bash",["-c",
  'source script/deployment/ffmpeg-path.sh; FFMPEG_BIN=/missing/ffmpeg resolve_ffmpeg'],
  {encoding:"utf8",timeout:10000});
 assert.notEqual(invalid.status,0);
 const build=fs.readFileSync("build.sh","utf8");
 const start=fs.readFileSync("start.sh","utf8");
 const nix=fs.readFileSync("replit.nix","utf8");
 const dependencyPhase=build.slice(build.indexOf("step_dependencies()"),build.indexOf("step_rust()"));
 const resolveIndex=dependencyPhase.indexOf("if ! resolve_ffmpeg");
 const installIndex=dependencyPhase.search(/^\s*npm ci(?:\s|$)/m);
 assert.match(nix,/pkgs\.ffmpeg-full/);
 assert.ok(resolveIndex>=0&&installIndex>=0&&resolveIndex<installIndex);
 assert.match(build,/cp script\/deployment\/ffmpeg-path\.sh dist\/deployment\/ffmpeg-path\.sh/);
 assert.match(start,/source dist\/deployment\/ffmpeg-path\.sh/);
});
