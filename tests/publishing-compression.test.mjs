import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import { inspectArtifacts } from "../scripts/verify-runtime-artifacts.mjs";
import { tsImport } from "tsx/esm/api";

const { computeRemainingAppMembers } = await tsImport(
  "../script/lib/dockerignoreScan.ts",
  import.meta.url,
);

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "publish-zstd-"));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  fs.mkdirSync(path.join(root, "dist"));
  buildSync({entryPoints:["script/publish-capsules.ts"], bundle:true, platform:"node",
    format:"esm", outfile:path.join(root,"dist/publish-capsules.mjs")});
  fs.copyFileSync("dist/pdim-restore.mjs", path.join(root,"dist/pdim-restore.mjs"));
  fs.mkdirSync(path.join(root,"fixture"));
  fs.writeFileSync(path.join(root,"fixture/data.txt"), "capsule fixture\n".repeat(65536));
  const run = (...args) => spawnSync(process.execPath, ["dist/publish-capsules.mjs", ...args],
    {cwd:root,encoding:"utf8"});
  return {root,run};
}

test("shared packer removes source only after a gate-valid zstd capsule and real restore round-trips", async t => {
  const {root,run}=setup(t);
  const original=fs.readFileSync(path.join(root,"fixture/data.txt"));
  const packed=run("directory","fixture.pdim","fixture");
  assert.equal(packed.status,0,packed.stderr);
  assert.equal(fs.existsSync(path.join(root,"fixture")),false);
  const manifest=JSON.parse(fs.readFileSync(path.join(root,"fixture.manifest.json")));
  assert.equal(manifest.compression,"zstd-6");
  assert.equal(manifest.sha256,createHash("sha256").update(fs.readFileSync(path.join(root,"fixture.pdim"))).digest("hex"));
  assert.equal((await inspectArtifacts(root,["fixture"])).ready,true);
  const {restoreCapsule}=await import(pathToFileURL(path.join(root,"dist/pdim-restore.mjs")));
  assert.equal(await restoreCapsule("fixture.pdim","fixture.manifest.json","fixture"),true);
  assert.deepEqual(fs.readFileSync(path.join(root,"fixture/data.txt")),original);
  fs.appendFileSync(path.join(root,"fixture.pdim"),"corrupt");
  assert.equal(await restoreCapsule("fixture.pdim","fixture.manifest.json","fixture"),false);
});

test("missing required directory fails instead of claiming a successful capsule", t => {
  const {run}=setup(t);
  assert.notEqual(run("directory","missing.pdim","missing").status,0);
});

test("GNU tar also restores zstd capsules when bsdtar is unavailable", t => {
  const {root,run}=setup(t);
  const bytes=fs.readFileSync(path.join(root,"fixture/data.txt"));
  assert.equal(run("directory","fixture.pdim","fixture").status,0);
  const bin=path.join(root,"bin"); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin,"bsdtar"),"#!/bin/sh\nexit 127\n",{mode:0o755});
  const restore=pathToFileURL(path.join(root,"dist/pdim-restore.mjs")).href;
  const result=spawnSync(process.execPath,["--input-type=module","-e",
    `import {restoreCapsule} from ${JSON.stringify(restore)}; if(!await restoreCapsule('fixture.pdim','fixture.manifest.json','fixture')) process.exit(1);`],
    {encoding:"utf8",cwd:root,env:{...process.env,PATH:bin+":"+process.env.PATH}});
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/GNU tar/);
  assert.deepEqual(fs.readFileSync(path.join(root,"fixture/data.txt")),bytes);
});

test("deployment startup restores four runtime trees and the source-bearing app remainder", t => {
  const {root,run}=setup(t);
  const specs=[
    ["node_modules","node_modules.pdim",".pdim-restored","package.txt"],
    ["python_runtime","python_runtime.pdim",".pdim-restored-py","python.txt"],
    ["external/maxcore","external_maxcore.pdim",".pdim-restored-maxcore","maxcore.txt"],
    ["external/pdim","external_pdim.pdim",".pdim-restored-pdim","pdim.txt"],
  ];
  for(const [directory,capsule,,filename] of specs){
    fs.mkdirSync(path.join(root,directory),{recursive:true});
    fs.writeFileSync(path.join(root,directory,filename),`restored ${directory}\n`);
    if(directory==="node_modules"){
      for(let index=0;index<500;index++){
        const packageDir=path.join(root,directory,`fixture-${index}`);
        fs.mkdirSync(packageDir);
        fs.writeFileSync(path.join(packageDir,"index.js"),"export {};\n");
      }
    }
    const packed=run("directory",capsule,directory);
    assert.equal(packed.status,0,packed.stderr);
  }
  const restoredFiles=fs.readFileSync("deploy/required-restored-artifacts.txt","utf8")
    .split(/\r?\n/)
    .map(line=>line.trim())
    .filter(line=>line&&!line.startsWith("#")&&!line.includes(".pdim-restored"));
  for(const file of restoredFiles){
    fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});
    fs.writeFileSync(path.join(root,file),`restored ${file}\n`);
  }
  fs.mkdirSync(path.join(root,"dist/public/assets"),{recursive:true});
  fs.writeFileSync(path.join(root,"dist/public/assets/app.css.br"),"br fixture");
  fs.writeFileSync(path.join(root,"dist/public/assets/app.css.gz"),"gzip fixture");
  const remainder=run("paths","app_remainder.pdim",...restoredFiles,
    "dist/public/assets/app.css.br","dist/public/assets/app.css.gz");
  assert.equal(remainder.status,0,remainder.stderr);

  fs.mkdirSync(path.join(root,"dist/deployment"),{recursive:true});
  fs.copyFileSync("dist/deployment/restore-one.mjs",path.join(root,"dist/deployment/restore-one.mjs"));
  fs.cpSync("deploy",path.join(root,"deploy"),{recursive:true});

  const restored=spawnSync("bash",["deploy/restore-runtime.sh"],{cwd:root,encoding:"utf8"});
  assert.equal(restored.status,0,restored.stderr+restored.stdout);
  assert.match(restored.stdout,/all five capsules restored/);
  const checked=spawnSync("bash",["deploy/check-artifacts.sh","restored"],{cwd:root,encoding:"utf8"});
  assert.equal(checked.status,0,checked.stderr);
  for(const [directory,,sentinel,filename] of specs){
    assert.ok(fs.existsSync(path.join(root,directory,sentinel)),`${directory} restore marker`);
    assert.equal(fs.readFileSync(path.join(root,directory,filename),"utf8"),`restored ${directory}\n`);
  }

  fs.appendFileSync(path.join(root,"external_pdim.pdim"),"corrupt");
  const rejected=spawnSync("bash",["deploy/restore-runtime.sh"],{cwd:root,encoding:"utf8"});
  assert.notEqual(rejected.status,0);
  assert.doesNotMatch(rejected.stdout,/all five capsules restored/);
});

test("source-tree packing preserves files until the shell performs cleanup", t => {
  const {root,run}=setup(t);
  const result=run("paths","source.pdim","fixture");
  assert.equal(result.status,0,result.stderr);
  assert.equal(fs.existsSync(path.join(root,"fixture/data.txt")),true);
  const manifest=JSON.parse(fs.readFileSync(path.join(root,"source.manifest.json")));
  assert.equal(manifest.compression,"zstd-6");
  assert.equal(manifest.rawBytes,fs.statSync(path.join(root,"fixture/data.txt")).size);
  assert.equal(manifest.sha256,createHash("sha256").update(fs.readFileSync(path.join(root,"source.pdim"))).digest("hex"));
  const finalized=spawnSync(process.execPath,[
    path.resolve("script/lib/finalize-source-manifest.mjs"),"source.pdim","source.manifest.json",
  ],{cwd:root,encoding:"utf8"});
  assert.equal(finalized.status,0,finalized.stderr);
  const summary=JSON.parse(fs.readFileSync(path.join(root,"source.manifest.json")));
  assert.equal(summary.rawSizeBytes,fs.statSync(path.join(root,"fixture/data.txt")).size);
  assert.equal(summary.packedSizeBytes,fs.statSync(path.join(root,"source.pdim")).size);
  assert.equal(summary.sha256,manifest.sha256);
  assert.equal(summary.autoRestore,false);
});

test("historical source capsule is checksum-finalized, non-startup, and excludes controls and secrets", t => {
  const {root,run}=setup(t);
  fs.writeFileSync(path.join(root,"fixture/source.ts"),"export const source = true;\n");
  fs.writeFileSync(path.join(root,"fixture/.env"),"DO_NOT_ARCHIVE=secret\n");
  fs.writeFileSync(path.join(root,"fixture/identity.pem"),"private key material\n");
  fs.writeFileSync(path.join(root,"fixture/service-account-prod.json"),"{\"private_key\":\"secret\"}\n");
  fs.writeFileSync(path.join(root,"fixture/.netrc"),"machine example password secret\n");
  fs.writeFileSync(path.join(root,"fixture/id_rsa"),"private key material\n");
  fs.mkdirSync(path.join(root,"scripts"),{recursive:true});
  fs.writeFileSync(path.join(root,"scripts/boot-stub-server.mjs"),"export {};\n");
  fs.writeFileSync(path.join(root,"scripts/startup-health.mjs"),"export {};\n");
  fs.writeFileSync(path.join(root,"scripts/redis-supervisor.sh"),"#!/bin/sh\nexit 0\n");
  const runtimeFiles=[
    "scripts/download-geodb.sh",
    "drizzle.config.ts",
    "client/index.html",
    "client/src/components/CookieConsent.tsx",
    "client/src/pages/Privacy.tsx",
    "server/services/audioAnalyzer.py",
    "server/services/imageAnalyzer.py",
    "server/services/audioSeparator.py",
    "server/services/frameGenerator.py",
    "server/services/diffusion/synthesizer.py",
    "server/services/autofix/DIRECTIVE.md",
    "server/auth.ts",
    "server/middleware/auth.ts",
    "server/security-system.ts",
  ];
  for(const file of runtimeFiles){
    const target=path.join(root,file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,"runtime dependency\n");
  }
  fs.writeFileSync(path.join(root,"server/services/ordinary-source.ts"),"manual recovery only\n");
  for(const [file,contents] of [
    ["server/services/diffusion/.env","DIFFUSION_SECRET=secret\n"],
    ["server/services/diffusion/credentials-prod.json","{\"private_key\":\"secret\"}\n"],
    ["server/services/diffusion/private.pem","private key material\n"],
    ["server/services/diffusion/memory.json","generated state\n"],
    ["server/services/diffusion/training_state.json","generated state\n"],
    ["server/services/diffusion/advanced_memory/shard.bin","generated shard\n"],
    ["server/services/diffusion/model.npz","generated weights\n"],
  ]){
    const target=path.join(root,file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,contents);
  }

  const result=run("source","source.pdim","fixture","scripts","server","client","shared","drizzle.config.ts");
  assert.equal(result.status,0,result.stderr);
  assert.equal(fs.existsSync(path.join(root,"fixture/source.ts")),false);
  assert.equal(fs.existsSync(path.join(root,"fixture/.env")),true);
  assert.equal(fs.existsSync(path.join(root,"fixture/identity.pem")),true);
  assert.equal(fs.existsSync(path.join(root,"fixture/service-account-prod.json")),true);
  assert.equal(fs.existsSync(path.join(root,"fixture/.netrc")),true);
  assert.equal(fs.existsSync(path.join(root,"fixture/id_rsa")),true);
  assert.equal(fs.existsSync(path.join(root,"server/services/ordinary-source.ts")),false);
  assert.equal(fs.existsSync(path.join(root,"scripts/boot-stub-server.mjs")),true);
  assert.equal(fs.existsSync(path.join(root,"scripts/startup-health.mjs")),true);
  assert.equal(fs.existsSync(path.join(root,"scripts/redis-supervisor.sh")),true);
  for(const file of runtimeFiles){
    assert.equal(fs.existsSync(path.join(root,file)),true,`runtime dependency must survive: ${file}`);
  }

  const manifest=JSON.parse(fs.readFileSync(path.join(root,"source.manifest.json")));
  assert.equal(manifest.capsule,"source.pdim");
  assert.equal(manifest.autoRestore,false);
  assert.equal(manifest.compression,"zstd-6");
  assert.equal(manifest.sha256,createHash("sha256").update(fs.readFileSync(path.join(root,"source.pdim"))).digest("hex"));
  const listing=spawnSync("tar",["--zstd","-tf","source.pdim"],{cwd:root,encoding:"utf8"});
  assert.equal(listing.status,0,listing.stderr);
  assert.match(listing.stdout,/fixture\/source\.ts/);
  assert.doesNotMatch(listing.stdout,/fixture\/\.env|identity\.pem|service-account|\.netrc|id_rsa|boot-stub-server|startup-health|redis-supervisor|diffusion\/synthesizer/);

  fs.copyFileSync(".dockerignore",path.join(root,".dockerignore"));
  const appMembers=computeRemainingAppMembers(root);
  for(const file of runtimeFiles){
    assert.ok(appMembers.includes(file),`runtime dependency must remain in app remainder: ${file}`);
  }
  for(const secret of ["fixture/.env","fixture/identity.pem","fixture/service-account-prod.json","fixture/.netrc","fixture/id_rsa"]){
    assert.ok(!appMembers.includes(secret),`credential must not ship in app remainder: ${secret}`);
  }
  for(const excluded of [
    "server/services/diffusion/.env",
    "server/services/diffusion/credentials-prod.json",
    "server/services/diffusion/private.pem",
    "server/services/diffusion/memory.json",
    "server/services/diffusion/training_state.json",
    "server/services/diffusion/advanced_memory/shard.bin",
    "server/services/diffusion/model.npz",
  ]){
    assert.ok(!appMembers.includes(excluded),`local secret/state must not ship in app remainder: ${excluded}`);
  }
});

test("source capsule excludes generated diffusion shards before archiving and records the exclusions", t => {
  const {root,run}=setup(t);
  fs.mkdirSync(path.join(root,"fixture/advanced_memory/nested"),{recursive:true});
  fs.writeFileSync(path.join(root,"fixture/advanced_memory/nested/shard.bin"),"generated shard");
  fs.writeFileSync(path.join(root,"fixture/nested-cache.npz"),"generated numpy archive");
  fs.writeFileSync(path.join(root,"fixture/runtime.py"),"print('runtime source')\n");
  const result=run("paths","source.pdim","fixture",
    "--exclude=fixture/**/advanced_memory",
    "--exclude=fixture/**/*.npz");
  assert.equal(result.status,0,result.stderr);
  assert.equal(fs.existsSync(path.join(root,"fixture/advanced_memory/nested/shard.bin")),true);
  assert.equal(fs.existsSync(path.join(root,"fixture/nested-cache.npz")),true);
  const manifest=JSON.parse(fs.readFileSync(path.join(root,"source.manifest.json")));
  assert.deepEqual(manifest.excludePaths,[
    "fixture/**/advanced_memory",
    "fixture/**/*.npz",
  ]);
  const listing=spawnSync("tar",["--zstd","-tf","source.pdim"],{cwd:root,encoding:"utf8"});
  assert.equal(listing.status,0,listing.stderr);
  assert.match(listing.stdout,/fixture\/runtime\.py/);
  assert.doesNotMatch(listing.stdout,/advanced_memory|nested-cache\.npz/);
});

test("source manifest finalization rejects a capsule checksum mismatch", t => {
  const {root,run}=setup(t);
  assert.equal(run("paths","source.pdim","fixture").status,0);
  const original=fs.readFileSync(path.join(root,"source.manifest.json"),"utf8");
  fs.appendFileSync(path.join(root,"source.pdim"),"tamper");
  const finalized=spawnSync(process.execPath,[
    path.resolve("script/lib/finalize-source-manifest.mjs"),"source.pdim","source.manifest.json",
  ],{cwd:root,encoding:"utf8"});
  assert.notEqual(finalized.status,0);
  assert.match(finalized.stderr,/checksum does not match/);
  assert.equal(fs.readFileSync(path.join(root,"source.manifest.json"),"utf8"),original);
  assert.equal(fs.existsSync(path.join(root,"fixture/data.txt")),true);
});

test("build.sh source phase reuses streamed hash and member-size metadata", t => {
  const {root}=setup(t);
  const state=path.join(root,"build-state");
  fs.mkdirSync(state);
  fs.copyFileSync("build.sh",path.join(root,"build.sh"));
  fs.mkdirSync(path.join(root,"script/lib"),{recursive:true});
  fs.copyFileSync("script/lib/finalize-source-manifest.mjs",
    path.join(root,"script/lib/finalize-source-manifest.mjs"));
  const helperBytes=fs.statSync(path.join(root,"script/lib/finalize-source-manifest.mjs")).size;
  const payload=Buffer.from("source capsule payload\n");
  fs.mkdirSync(path.join(root,"server"),{recursive:true});
  fs.writeFileSync(path.join(root,"server/source.ts"),payload);
  const result=spawnSync("bash",[path.join(root,"build.sh"),"--step","source"],
    {cwd:root,encoding:"utf8",timeout:30000,
      env:{...process.env,DEPLOY_STATE_DIR:state}});
  assert.equal(result.status,0,result.stderr+result.stdout);
  assert.equal(fs.existsSync(path.join(root,"server")),false);
  const manifest=JSON.parse(fs.readFileSync(path.join(root,"source.manifest.json")));
  assert.equal(manifest.rawSizeBytes,payload.length+helperBytes);
  assert.equal(manifest.packedSizeBytes,fs.statSync(path.join(root,"source.pdim")).size);
  assert.equal(manifest.memberCount,5);
  assert.deepEqual(manifest.excludePaths,[
    "server/services/diffusion/**/advanced_memory",
    "server/services/diffusion/**/__pycache__",
    "server/services/diffusion/**/*.npz",
  ]);
  assert.equal(manifest.sha256,
    createHash("sha256").update(fs.readFileSync(path.join(root,"source.pdim"))).digest("hex"));
});

test("build.sh preserves source when the source manifest is missing or corrupt", t => {
  const {root}=setup(t);
  const state=path.join(root,"build-state");
  fs.mkdirSync(state);
  fs.copyFileSync("build.sh",path.join(root,"build.sh"));
  fs.mkdirSync(path.join(root,"script/lib"),{recursive:true});
  fs.copyFileSync("script/lib/finalize-source-manifest.mjs",
    path.join(root,"script/lib/finalize-source-manifest.mjs"));
  fs.mkdirSync(path.join(root,"dist"),{recursive:true});
  fs.writeFileSync(path.join(root,"dist/publish-capsules.mjs"),`
    import fs from "node:fs";
    fs.writeFileSync("source.pdim","unverified");
    fs.writeFileSync("source.manifest.json",JSON.stringify({
      rawBytes:9,memberCount:1,sha256:"${"0".repeat(64)}",compression:"zstd-19"
    }));
  `);
  fs.mkdirSync(path.join(root,"server"),{recursive:true});
  fs.writeFileSync(path.join(root,"server/source.ts"),"retained");
  const result=spawnSync("bash",[path.join(root,"build.sh"),"--step","source"],
    {cwd:root,encoding:"utf8",timeout:30000,
      env:{...process.env,DEPLOY_STATE_DIR:state}});
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/checksum does not match/);
  assert.equal(fs.readFileSync(path.join(root,"server/source.ts"),"utf8"),"retained");
});

test("compressor failure retains source and the previous archive", t => {
  const {root}=setup(t);
  fs.writeFileSync(path.join(root,"fixture.pdim"),"previous");
  const bin=path.join(root,"bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin,"zstd"),"#!/bin/sh\nexit 23\n",{mode:0o755});
  const result=spawnSync(process.execPath,["dist/publish-capsules.mjs","directory","fixture.pdim","fixture"],
    {cwd:root,encoding:"utf8",env:{...process.env,PATH:bin+":"+process.env.PATH}});
  assert.notEqual(result.status,0);
  assert.equal(fs.readFileSync(path.join(root,"fixture.pdim"),"utf8"),"previous");
  assert.equal(fs.existsSync(path.join(root,"fixture/data.txt")),true);
});

test("both publishing paths use shared deployment packing while retaining adaptive app-capsule generation", () => {
  const shell=fs.readFileSync("build.sh","utf8"), build=fs.readFileSync("script/build.ts","utf8");
  assert.match(shell,/script\/build-capsule\.ts/);
  assert.match(shell,/script\/publish-capsules\.ts\s+\\\s*--bundle/);
  assert.match(shell,/node dist\/publish-capsules\.mjs directory/);
  assert.match(shell,/PUBLISH_SHELL_PACKS_CAPSULES=1 npm run build/);
  assert.match(build,/await publishCapsule/);
  assert.match(build,/const legacyShellPackerOwnsCapsules = process\.env\.PUBLISH_SHELL_PACKS_CAPSULES === "1"/);
  assert.match(build,/!legacyShellPackerOwnsCapsules &&\s+isPublishingEnvironment/);
  assert.doesNotMatch(build,/gzip -1/);
  const source = fs.readFileSync("script/build-capsule.ts","utf8");
  assert.match(source,/compressionCodec: adaptiveCapsuleCodec/);
  assert.match(source,/loader.load\(metadata.id, OUTPUT_DIR, adaptiveCapsuleCodec\)/);
});

test("adaptive application capsule is verified by a fresh reader; legacy gzip pockets remain readable", t => {
  const {root}=setup(t);
  const platform=pathToFileURL(path.resolve("external/pdim/artifacts/api-server/src/pocket-dimension/platform-capsule.ts")).href;
  const core=pathToFileURL(path.resolve("external/pdim/artifacts/api-server/src/pocket-dimension/index.ts")).href;
  const adapter=pathToFileURL(path.resolve("script/lib/adaptiveCapsuleCodec.ts")).href;
  const result=spawnSync(process.execPath,["--import","tsx","--input-type=module","-e",`
    import assert from 'node:assert/strict';
    process.chdir(${JSON.stringify(root)});
    const {PlatformCapsuleBuilder,PlatformCapsuleLoader}=await import(${JSON.stringify(platform)});
    const {PocketDimension}=await import(${JSON.stringify(core)});
    const {adaptiveCapsuleCodec}=await import(${JSON.stringify(adapter)});
    let calls=0;
    const codec={...adaptiveCapsuleCodec,compress:async data=>{
      calls++; const packed=await adaptiveCapsuleCodec.compress(data);
      assert.equal(packed.subarray(0,4).toString(),'PDCF'); return packed;
    }};
    const builder=new PlatformCapsuleBuilder(${JSON.stringify(path.join(root,"fixture"))});
    const storagePath=${JSON.stringify(path.join(root,"capsules"))};
    const meta=await builder.build({version:'test',platformName:'Fixture',storagePath,compressionCodec:codec,encrypt:false});
    assert.ok(calls>0);
    const reader=new PlatformCapsuleLoader();
    await reader.load(meta.id,storagePath,adaptiveCapsuleCodec);
    assert.equal(await reader.verify(),true);
    const legacy=new PocketDimension({id:'legacy',name:'legacy',storagePath});
    await legacy.open(); await legacy.write('sample',Buffer.from('legacy payload')); await legacy.close();
    const reopened=new PocketDimension({id:'legacy',name:'legacy',storagePath,compressionCodec:adaptiveCapsuleCodec});
    await reopened.open(); assert.equal((await reopened.read('sample')).toString(),'legacy payload'); await reopened.close();
    console.log('ADAPTIVE_AND_LEGACY_VERIFIED');
  `],{cwd:process.cwd(),encoding:"utf8",timeout:120000,maxBuffer:1024*1024});
  assert.equal(result.status,0,result.stderr + result.stdout);
  assert.match(result.stdout,/ADAPTIVE_AND_LEGACY_VERIFIED/);
});
