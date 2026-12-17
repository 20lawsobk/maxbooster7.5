import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {spawn, spawnSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {once} from "node:events";
const helper = path.resolve("script/deployment/publishing-context.sh");
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"publishing-boundary-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return {cwd:root,env:{PATH:process.env.PATH,HOME:root},encoding:"utf8"};
}
test("publishing owns authorization and isolates every child cache before cleanup",t=>{
  const options=fixture(t);
  const result=spawnSync("bash",["-eu","-c",`
    source "$1"; prepare_publishing_context
    tools=$(mktemp -d /tmp/deployment-tools.XXXXXX)
    trap 'rm -rf -- "$tools"' EXIT
    isolate_publishing_caches
    test "$PUBLISH_BUILD_ROOT" = "$PWD"
    test "$DEPLOY_PACK:$PUBLISH_PAYLOAD_CLEANUP:$PUBLISH_SHELL_PACKS_CAPSULES" = 1:1:1
    for key in XDG_CACHE_HOME npm_config_cache NPM_CONFIG_CACHE NODE_COMPILE_CACHE BOOSTERSTATE_CARGO_HOME PIP_CACHE_DIR UV_CACHE_DIR; do
      [[ "\${!key}" == "$tools"/cache/* ]]
    done
  `,"fixture",helper],options);
  assert.equal(result.status,0,result.stderr);
});
test("conflicting inherited authorization fails before publishing",t=>{
  const options=fixture(t);
  for(const env of [{DEPLOY_PACK:"0"},{PUBLISH_PAYLOAD_CLEANUP:"0"},{PUBLISH_BUILD_ROOT:"/other"}]){
    const result=spawnSync("bash",["-eu","-c",'source "$1"; prepare_publishing_context',"fixture",helper],
      {...options,env:{...options.env,...env}});
    assert.equal(result.status,1);
    assert.match(result.stderr,/Conflicting inherited/);
  }
});
test("overlapping publishing is rejected; normal exit releases the lock",async t=>{
  const options=fixture(t);
  fs.mkdirSync(path.join(options.cwd,"scripts"));
  fs.copyFileSync("scripts/build-production.mjs",path.join(options.cwd,"scripts/build-production.mjs"));
  const first=spawn("bash",["-eu","-c",'source "$1"; prepare_publishing_context; echo locked; read -r release',"fixture",helper],
    {...options,stdio:["pipe","pipe","pipe"]});
  t.after(()=>first.kill());
  await once(first.stdout,"data");
  const run=()=>spawnSync("bash",["-eu","-c",'source "$1"; prepare_publishing_context',"fixture",helper],options);
  const second=run();
  assert.equal(second.status,73);
  assert.match(second.stderr,/refusing overlapping/);
  const ordinary=spawnSync(process.execPath,["scripts/build-production.mjs"],options);
  assert.equal(ordinary.status,73);
  assert.match(ordinary.stderr,/no compilation started/);
  const exited=once(first,"exit");
  first.stdin.end("release\n");
  await exited;
  assert.equal(run().status,0);
});

// Copies the real build.sh and its helpers into the fixture root; build.sh
// resolves its own directory, so the lock and every path belong to the fixture.
function installBuild(options, files) {
  for (const file of files) {
    const target = path.join(options.cwd, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file, target);
  }
}

test("build.sh waits for its running step to stop before the root lock releases", async (t) => {
  const options = fixture(t);
  installBuild(options, ["build.sh", "script/deployment/publishing-context.sh"]);
  const ready = path.join(options.cwd, "step.ready");
  const stopped = path.join(options.cwd, "step.stopped");
  const rootHash = createHash("sha256").update(fs.realpathSync(options.cwd)).digest("hex");
  const lock = path.join(os.tmpdir(), `maxbooster-publishing-${rootHash}.lock`);
  t.after(() => fs.rmSync(lock, { force: true }));

  const script = `
    source ./build.sh
    source script/deployment/publishing-context.sh
    prepare_publishing_context
    tools=$(mktemp -d /tmp/deployment-tools.XXXXXX)
    STEPS=(slow)
    step_slow() {
      trap 'sleep 0.3; printf stopped > "$STOPPED_FILE"; exit 0' TERM
      printf ready > "$READY_FILE"
      while :; do sleep 0.1; done
    }
    install_runner_traps
    run_steps
  `;
  const build = spawn("bash", ["-eu", "-c", script], {
    cwd: options.cwd,
    env: { ...options.env, READY_FILE: ready, STOPPED_FILE: stopped },
    stdio: "ignore",
  });
  t.after(() => {
    if (build.exitCode === null) build.kill("SIGKILL");
  });

  for (let attempt = 0; attempt < 100 && !fs.existsSync(ready); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(fs.existsSync(ready), "the step should start");
  const midway = spawnSync("flock", ["-n", lock, "-c", "true"], { encoding: "utf8" });
  assert.notEqual(midway.status, 0, "the lock is held while the step runs");

  build.kill("SIGTERM");
  let timeout;
  const [code] = await Promise.race([
    once(build, "exit"),
    new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("build did not wait for its step to stop")), 8000);
    }),
  ]).finally(() => clearTimeout(timeout));

  assert.equal(code, 143);
  assert.ok(fs.existsSync(stopped), "the signal must reach the step before build.sh exits");
  const lockCheck = spawnSync("flock", ["-n", lock, "-c", "true"], { encoding: "utf8" });
  assert.equal(lockCheck.status, 0, "a replacement build may claim the lock only after cleanup finishes");
});

test("actual build.sh runs its steps once with isolated caches and publishing authorization", { timeout: 90000 }, t => {
  const options = fixture(t);
  installBuild(options, [
    "build.sh",
    "script/deployment/publishing-context.sh",
    "script/deployment/toolchain.sh",
    "script/deployment/capacity.mjs",
    "script/lib/deploymentPackRecovery.mjs",
  ]);
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  fs.writeFileSync(path.join(options.cwd, "package.json"), JSON.stringify({ packageManager: pkg.packageManager }));

  // The real context, toolchain resolution and runner execute. Only the step
  // list is replaced by an assertion fixture; it is not a complete build.
  const buildPath = path.join(options.cwd, "build.sh");
  const probe = `
step_probe() {
  node --input-type=module -e '
    import assert from "node:assert/strict";
    import fs from "node:fs";
    assert.equal(process.env.PUBLISH_BUILD_ROOT, process.cwd());
    assert.equal(process.env.PUBLISH_SHELL_PACKS_CAPSULES, "1");
    assert.equal(process.env.DEPLOY_PACK, "1");
    for (const key of ["NODE_COMPILE_CACHE", "npm_config_cache", "PIP_CACHE_DIR", "UV_CACHE_DIR", "BOOSTERSTATE_PORTABLE_RUST_DIR"]) {
      assert.ok(process.env[key].startsWith(process.env.DEPLOY_BOOTSTRAP_DIR + "/cache/"), key);
      fs.mkdirSync(process.env[key], { recursive: true });
      fs.writeFileSync(process.env[key] + "/write", "isolated");
    }
    assert.ok(fs.statSync(process.env.DEPLOY_STATE_DIR).isDirectory());
    console.log("isolated build step verified");
  '
}
`;
  const source = fs.readFileSync(buildPath, "utf8")
    .replace(/^STEPS=\([\s\S]*?^\)/m, "STEPS=(probe)")
    .replace(/^main\(\) \{/m, `${probe}\nmain() {`);
  assert.match(source, /^STEPS=\(probe\)/m);
  fs.writeFileSync(buildPath, source);

  const result = spawnSync("bash", ["build.sh"], { ...options, timeout: 85000 });
  assert.equal(result.status, 0, result.stderr + "\n" + result.stdout);
  assert.equal(result.stdout.split("isolated build step verified").length - 1, 1);
  assert.match(result.stdout, /All 1 steps finished/);
});
