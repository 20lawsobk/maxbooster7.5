import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import vm from "node:vm";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { transformSync } from "esbuild";
import { validateBuild, writeBuildContract, readBuildInputs } from "../scripts/start-production.mjs";
import { configuredPortSpecs } from "../scripts/wait-configured-ports.mjs";

test("production build aliases do not invoke missing fixers or prune the workspace", () => {
  const { scripts } = JSON.parse(fs.readFileSync("package.json", "utf8"));
  assert.equal(scripts["build:full"], "npm run security:audit && npm run build");
  assert.equal(scripts["build:prod"], "npm run build");
  assert.equal(scripts["security-fix"], undefined);
});

test("Replit preview runs the documented development workflow while deployment stays production-only", () => {
  const repl = fs.readFileSync(".replit", "utf8");
  const deploymentDocs = fs.readFileSync("docs/DEPLOYMENT.md", "utf8");
  assert.match(repl, /^run = "npm run dev"$/m);
  // Module order in .replit is not semantic, and Replit's editor rewrites the
  // array when modules are toggled (it last did so on 2026-12-03). Assert the
  // required module set instead of one specific serialization.
  const declaredModules = repl.match(/^modules = \[([^\]]*)\]$/m)?.[1]
    ?.split(",")
    .map((entry) => entry.trim().replace(/^"|"$/g, ""))
    .sort();
  assert.deepEqual(declaredModules, ["nodejs-24", "python-3.12", "web"]);
  assert.match(repl, /^runButton = "Start application"$/m);
  assert.doesNotMatch(repl, /name = "Project"/);
  assert.match(repl, /name = "Start application"[\s\S]*?args = "npm run dev"[\s\S]*?waitForPort = 5000/);
  assert.match(repl, /name = "Max Booster production build verification"[\s\S]*?npm ci --ignore-scripts[\s\S]*?npm ci --prefix dns-os --ignore-scripts --no-audit --no-fund[\s\S]*?npm ci --prefix tls-proxy --ignore-scripts --no-audit --no-fund[\s\S]*?pnpm install --frozen-lockfile --ignore-scripts[\s\S]*?bash script\/sync-subsystem-dependencies\.sh/);
  assert.match(repl, /\[deployment\][\s\S]*?run = \["bash", "deploy\/start\.sh"\]/);
  assert.match(deploymentDocs, /configured Node 24 runtime/);
});

test("production bootstrap packages the production port map, not the editor profile", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "production-port-map-"));
  try {
    const write = (relative, content) => {
      const target = path.join(root, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };
    const productionMap = [
      "# production map",
      "[[ports]]",
      "localPort = 53",
      "exposeLocalhost = false",
      "",
      "[[ports]]",
      "localPort = 5000",
      "externalPort = 80",
      "",
    ].join("\n");
    write(".replit", "[[ports]]\nlocalPort = 1053\n\n[[ports]]\nlocalPort = 5000\nexternalPort = 80\n");
    write("scripts/deployment/ports.replit", productionMap);
    write("scripts/port-contract.sh", "#!/bin/sh\n");
    write("scripts/boot-stub-server.mjs", "export {};\n");
    write("script/deployment/image-size-gate.sh", "#!/bin/sh\n");
    write("script/deployment/capacity.mjs", "export {};\n");
    write("script/deployment/restore-one.mjs", "export {};\n");
    write("scripts/check-port-contract.ts", "export const fixture = true;\n");

    const entry = path.resolve("script/lib/serverBundles.ts");
    const script = `const { buildDeploymentBootstrap } = await import(${JSON.stringify(pathToFileURL(entry).href)}); await buildDeploymentBootstrap(${JSON.stringify(root)}, ${JSON.stringify(path.join(root, "dist"))});`;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(fs.readFileSync(path.join(root, "dist/deployment/ports.replit"), "utf8"), productionMap);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("development startup launches the app before repository completion analysis", () => {
  const { scripts } = JSON.parse(fs.readFileSync("package.json", "utf8"));
  assert.equal(scripts.dev, "bash scripts/start-dev.sh");
  assert.equal(scripts.prod, "node scripts/start-production.mjs");
  assert.equal(scripts.start, scripts.prod);
  assert.equal(scripts["deployment:start"], "bash start.sh");
  assert.equal(scripts["completion:execute"], "node scripts/testing/repository-verification.mjs execute");
  assert.equal(scripts["completion:loop"], "node scripts/testing/completion-loop.mjs");
  const devLauncher = fs.readFileSync("scripts/start-dev.sh", "utf8");
  assert.match(devLauncher, /dev_acquire_instance_lock/);
  assert.match(devLauncher, /NEON_DATABASE_URL test database is required for development/);
  assert.match(devLauncher, /NEON_PRIMARY_URL="\$NEON_DATABASE_URL"/);
  assert.match(devLauncher, /Recovery test mode: scheduled automation and legacy sidecars are disabled/);
  assert.match(devLauncher, /_PORT_TIMEOUT_MS=900000/);
  assert.match(devLauncher, /trap cleanup EXIT/);
  assert.match(devLauncher, /trap 'exit 0' INT TERM/);
  assert.doesNotMatch(devLauncher, /trap cleanup EXIT INT TERM/);
  assert.ok(devLauncher.indexOf('if [[ "$_READINESS_STATUS" != "0" ]]') <
    devLauncher.indexOf("node scripts/testing/repository-verification.mjs dev &"));
  assert.match(devLauncher, /wait -n -p _EXITED_PID/);
  assert.match(scripts["verify:repository"], /repository-verification\.mjs full/);
});

test("ordinary production startup runs a bounded readiness report before launching services", () => {
  const production = fs.readFileSync("scripts/start-production.mjs", "utf8");
  const gate = fs.readFileSync("scripts/testing/production-readiness.mjs", "utf8");
  assert.match(production, /runProductionStartupReadiness\([\s\S]*?validateBuild/);
  assert.match(production, /ProductionReadiness.*READY/);
  assert.match(gate, /Bounded, read-only preflight/);
  assert.match(gate, /validateBuild\(root\)/);
  assert.doesNotMatch(gate, /repository-verification\.mjs|completion-loop\.mjs|spawn\(|spawnSync\(/);
  assert.match(gate, /Publishing must retain its capsule-aware build\.sh\/start\.sh path/);
  const start = fs.readFileSync("start.sh", "utf8");
  const build = fs.readFileSync("build.sh", "utf8");
  assert.match(start, /MAXBOOSTER_DEV_PORTS=0.*check-port-contract\.mjs/);
  assert.match(build, /scripts\/deployment\/ports\.replit \\\n(?:\s+\S+ \\\n)*\s+dist\/deployment\//);
});

test("development startup watches the application process during configured listener readiness", () => {
  const source = fs.readFileSync("scripts/start-dev.sh", "utf8");
  assert.match(source, /node scripts\/wait-configured-ports\.mjs --timeout-ms="\$_PORT_TIMEOUT_MS" --watch-pid="\$_APP_PID"/);
  assert.match(source, /main application process \(PID \$\{_FAILED_APP_PID\}\) exited before configured listeners were ready/);
  assert.match(source, /node --max-old-space-size="\$\{NODE_MAX_OLD_SPACE_SIZE:-4096\}" --import tsx server\/index\.ts &/);
  assert.match(source, /node --import tsx server\/diffusion-gateway\/index\.ts/);
  assert.match(source, /_wait_http "MaxCore diffusion gateway" "\$VIDEO_DIFFUSION_PORT" "\$_DIFFUSION_PID"/);
  assert.match(source, /_wait_http "MaxCore proxy sidecar" "\$PYTHON_AI_PORT" "\$_AI_SIDECAR_PID"/);
  assert.match(source, /Sidecar liveness only:[\s\S]*?proxy can return 503 until the main app/);
});

test("recovery test mode waits only for the application, durable PDIM, and local MaxCore", () => {
  const ports = configuredPortSpecs({
    NODE_ENV: "development",
    MAXBOOSTER_DEV_PORTS: "1",
    MAXBOOSTER_RECOVERY_TEST_MODE: "1",
  });
  assert.deepEqual(ports.map(({ name }) => name), [
    "web application",
    "PDIM",
    "MaxCore API",
    "MaxCore model API",
    "MaxCore model health",
  ]);
});

test("recovery test mode suppresses autonomous startup while preserving development-only DB fencing", () => {
  const server = fs.readFileSync("server/index.ts", "utf8");
  const python = fs.readFileSync("external/maxcore/artifacts/ai-training-server/server.py", "utf8");
  const autoPosting = fs.readFileSync("server/services/autoPostingService.ts", "utf8");
  const publisher = fs.readFileSync("server/services/autopilotPublisher.ts", "utf8");
  const launcher = fs.readFileSync("scripts/start-dev.sh", "utf8");
  const portWaiter = fs.readFileSync("scripts/wait-configured-ports.mjs", "utf8");
  assert.match(server, /NEON_PRIMARY_URL !== process\.env\.NEON_DATABASE_URL/);
  assert.match(server, /MAXBOOSTER_RECOVERY_TEST_MODE/);
  assert.match(server, /Scheduled post recovery, backups, and batch jobs suppressed/);
  assert.match(server, /Deferred automation and external services suppressed/);
  assert.match(python, /Data pulling, training, watchdog, and ingestion workers suppressed/);
  assert.match(python, /Existing generation-job recovery suppressed/);
  assert.match(autoPosting, /Auto-posting queue processor suppressed/);
  assert.match(publisher, /Autopilot publishing scheduler suppressed/);
  assert.match(portWaiter, /api\/boot-status/);
  assert.match(launcher, /completion analysis is skipped/);
  assert.match(launcher, /skipping diffusion and legacy AI sidecars/);
});

test("development proxy liveness accepts HTTP 503 before its upstream starts", async t => {
  const server = http.createServer((_req, res) => { res.writeHead(503); res.end("upstream not started"); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const source = fs.readFileSync("scripts/start-dev.sh", "utf8");
  const start = source.indexOf("_http_responds() {");
  const helper = source.slice(start, source.indexOf("\n}\n", start) + 3);
  const result = await new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", helper + '\n_http_responds "$CHECK_PORT"'], {
      env: { PATH: process.env.PATH, CHECK_PORT: String(server.address().port) },
      stdio: "ignore",
    });
    child.once("error", reject);
    child.once("exit", resolve);
  });
  assert.equal(result, 0);
});

test("legacy production shell delegates to the validated npm start path", () => {
  const source = fs.readFileSync("scripts/start-production.sh", "utf8");
  assert.match(source, /exec npm run start/);
  assert.doesNotMatch(source, /dist\/(?:cluster|index)\.mjs/);
});

test("release CI preserves PostgreSQL fixtures, builds through npm, and validates restored hashes", () => {
  const ci = fs.readFileSync(".github/workflows/ci.yml", "utf8");
  assert.match(ci, /Prepare private PostgreSQL fixture binaries/);
  const buildStart = ci.indexOf("\n  build:\n");
  const testStart = ci.indexOf("\n  test:\n");
  const integrationStart = ci.indexOf("\n  test-integration:\n");
  const summaryStart = ci.indexOf("\n  ci-summary:\n");
  assert.ok(testStart >= 0 && buildStart > testStart && integrationStart > buildStart && summaryStart > integrationStart);
  const unitJob = ci.slice(testStart, buildStart);
  const buildJob = ci.slice(buildStart, integrationStart);
  const integrationJob = ci.slice(integrationStart, summaryStart);
  assert.match(unitJob, /uses: pnpm\/action-setup@v4[\s\S]*?version: 10\.26\.1\s+run_install: false/);
  assert.match(unitJob, /Reconcile locked MaxCore and PDIM dependencies[\s\S]*?scripts\/reconcile-nested-dependencies\.mjs --apply --online/);
  const nix = fs.readFileSync("replit.nix", "utf8");
  const subsystemSync = fs.readFileSync("script/sync-subsystem-dependencies.sh", "utf8");
  assert.match(nix, /pkgs\.pnpm_10/);
  assert.match(buildJob, /uses: pnpm\/action-setup@v4[\s\S]*?version: 10\.26\.1\s+run_install: false/);
  assert.match(buildJob, /test "\$\(cd external\/maxcore && pnpm --version\)" = "10\.26\.1"/);
  assert.doesNotMatch(buildJob, /npm exec --yes --package=pnpm@/);
  assert.match(subsystemSync, /PNPM_VERSION="\$\{PNPM_VERSION:-10\.26\.1\}"/);
  assert.match(buildJob, /- name: Build release capsules through the production npm launcher[\s\S]*?run: npm run deployment:build\s+env:\s+NODE_ENV: production\s+DEPLOY_PACK: "1"/);
  assert.match(buildJob, /test "\$\(cd external\/maxcore && pnpm --version\)" = "10\.26\.1"/);
  assert.match(buildJob, /- name: Restore app remainder for source validation[\s\S]*?restoreAppRemainderCapsule[\s\S]*?app_remainder\.pdim[\s\S]*?\.pdim-restored-app[\s\S]*?- name: Restore release capsules with the shipped runtime[\s\S]*?- name: Restore source capsule for post-build validation[\s\S]*?restoreAppRemainderCapsule[\s\S]*?source\.pdim[\s\S]*?\.pdim-restored-source[\s\S]*?- name: Validate source and artifact hashes after restore/);
  assert.match(buildJob, /- name: Validate source and artifact hashes after restore[\s\S]*?validateBuild\(process\.cwd\(\)\)/);
  assert.match(buildJob, /- name: Verify build output/);
  assert.match(buildJob, /- name: Ensure capsule codec[\s\S]*?if ! command -v zstd[\s\S]*?sudo apt-get install -y zstd/);
  assert.match(integrationJob, /uses: pnpm\/action-setup@v4[\s\S]*?version: 10\.26\.1\s+run_install: false/);
  assert.match(integrationJob, /- name: Ensure capsule codec[\s\S]*?if ! command -v zstd[\s\S]*?sudo apt-get install -y zstd/);
  assert.match(integrationJob, /Reconcile locked MaxCore and PDIM dependencies[\s\S]*?scripts\/reconcile-nested-dependencies\.mjs --apply --online/);
  assert.match(integrationJob, /- name: Build application for integration tests\s+run: npm run build\s+env:\s+NODE_ENV: production\s+DEPLOY_PACK: "1"/);
  assert.match(integrationJob, /- name: Restore release capsules for source integration tests\s+run: node dist\/pdim-restore\.mjs all/);
  assert.match(integrationJob, /Prepare private PostgreSQL fixture binaries[\s\S]*?initdb[\s\S]*?pg_ctl[\s\S]*?\$GITHUB_PATH/);
  assert.match(integrationJob, /Run isolated HTTP integration tests[\s\S]*?env -i[\s\S]*?MAXBOOSTER_TEST_ACCESS_PROFILE=public[\s\S]*?scripts\/testing\/integration-browser\.mjs/);
  assert.match(integrationJob, /Upload integration test results[\s\S]*?reports\/test-verification\/integration-browser\/http/);
  const integrationRunner = fs.readFileSync("scripts/testing/integration-browser.mjs", "utf8");
  assert.match(integrationRunner, /PASSWORD:\s*fixturePassword/);
  assert.match(integrationRunner, /MAXBOOSTER_ISOLATED_FIXTURE_TOKEN:\s*fixtureToken/);
});

test("a late build failure invalidates its completion marker", () => {
  const source = fs.readFileSync("script/build.ts", "utf8");
  const start = source.indexOf("main().catch((err) => {");
  assert.ok(start >= 0);
  const handler = source.slice(start + "main().catch((err) => {".length, source.lastIndexOf("});"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "failed-build-"));
  const failure = new Error("fixture packing failure");
  const exits = [];
  const logged = [];
  try {
    fs.mkdirSync(path.join(root, "dist"));
    fs.writeFileSync(path.join(root, "dist/build-complete.json"), "{}");
    vm.runInNewContext(handler, { fs, path, root, err: failure,
      console: { error: (...args) => logged.push(args) },
      process: { exit: code => exits.push(code) } });
    assert.equal(fs.existsSync(path.join(root, "dist/build-complete.json")), false);
    assert.deepEqual(exits, [1]);
    assert.equal(logged[0][1], failure);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Python provisioning fails closed without deleting the existing runtime", () => {
  const source = fs.readFileSync("script/build.ts", "utf8");
  assert.match(source, /import \{ provisionPortablePython \} from "\.\/lib\/provisionPortablePython\.mjs"/);
  assert.match(source, /provisionPortablePython\(root\);/);
  assert.ok(source.indexOf("provisionPortablePython(root)") < source.indexOf("const capsuleTargets"));
  assert.doesNotMatch(source, /curl[^\n]*\|\s*tar/);
  const start = source.indexOf("} catch (e) {") + "} catch (e) {".length;
  const end = source.indexOf("\n    }\n  }", start);
  assert.ok(start > 12 && end > start);
  const failure = new Error("fixture provisioning failure");
  const code = transformSync(source.slice(start, end), { loader: "ts" }).code;
  assert.throws(() => vm.runInNewContext(code, { e: failure }), error =>
    error.message.includes("Required portable Python runtime provisioning failed") &&
    error.cause === failure);
});

test("DNS shutdown immediately signals its owned process group and cancels restart", () => {
  const source = fs.readFileSync("server/services/dnsNodeLocalSupervisor.ts", "utf8");
  const stop = source.slice(source.indexOf("export function stopDnsNodeLocal"));
  const signals = [];
  const cleared = [];
  const context = {
    shuttingDown: false, lastReady: true, lastReadyCheck: 10, restartTimer: 7,
    child: { pid: 321, kill() { throw new Error("Must not signal only the launcher"); } },
    logger: { info() {}, warn() {} },
    process: { kill(pid, signal) { signals.push([pid, signal]); } },
    clearTimeout(id) { cleared.push(id); },
    setTimeout() { return { unref() {} }; },
  };
  vm.runInNewContext(transformSync(stop.replace("export ", ""), { loader: "ts" }).code +
    "\nstopDnsNodeLocal(); stopDnsNodeLocal();", context);
  assert.deepEqual(signals, [[-321, "SIGTERM"]]);
  assert.deepEqual(cleared, [7]);
  assert.equal(context.child, null);
  assert.equal(context.shuttingDown, true);
});

test("DNS production startup uses a compiled entry, not tsx", () => {
  const supervisor = fs.readFileSync("server/services/dnsNodeLocalSupervisor.ts", "utf8");
  const bundles = fs.readFileSync("script/lib/serverBundles.ts", "utf8");
  assert.match(bundles, /"dns-node": "dns-node\/src\/index.ts"/);
  assert.match(supervisor, /production \? process.execPath : TSX_BIN/);
  assert.match(supervisor, /production \? path.resolve\(DNS_NODE_DIR, "\.\.\/dist\/dns-node.mjs"\) : "src\/index.ts"/);
});

test("production Python build pins urllib3 to the version recorded in uv.lock", () => {
  const lock = fs.readFileSync("uv.lock", "utf8");
  const match = lock.match(/\[\[package\]\]\s+name = "urllib3"\s+version = "([^"]+)"/);
  assert.ok(match, "uv.lock must contain a locked urllib3 package");
  const project = fs.readFileSync("pyproject.toml", "utf8");
  const installer = fs.readFileSync("script/lib/installPortablePythonDependencies.py", "utf8");
  assert.match(project, /"urllib3>=2\.8\.0,<3"/, "the security floor must not be lowered");
  assert.match(installer, /def locked_urllib3_requirement\(root\)/);
  assert.match(installer, /requirements\.add\(locked_urllib3_requirement\(root\)\)/,
    `production Python installer must pin lockfile urllib3 ${match[1]}`);
});

test("embedded production MaxCore has a compiled entry and excludes the dashboard", () => {
  const build = fs.readFileSync("script/build.ts", "utf8");
  const supervisor = fs.readFileSync("server/services/maxcoreLocalSupervisor.ts", "utf8");
  const app = fs.readFileSync("external/maxcore/artifacts/api-server/src/app.ts", "utf8");
  assert.match(build, /external\/maxcore\/artifacts\/api-server/);
  assert.match(supervisor, /production \? process\.execPath : tsxBin!/);
  assert.match(supervisor, /production \? "production" : "development"/);
  assert.match(supervisor, /MAXBOOSTER_EMBEDDED: "1"/);
  assert.match(supervisor, /MAXBOOSTER_PYTHON: process\.env\.MAXBOOSTER_PYTHON/);
  assert.match(supervisor, /path\.resolve\(process\.cwd\(\), "python_runtime", "bin", "python3"\)/);
  const start = supervisor.slice(supervisor.indexOf("export async function startMaxcoreLocal"));
  assert.ok(start.indexOf('if (process.env.NODE_ENV === "production")') < start.indexOf("if (resolveTsxBin())"));
  assert.match(start, /Never attempt network installation/);
  assert.match(app, /NODE_ENV === "production" && process\.env\.MAXBOOSTER_EMBEDDED !== "1"/);
});

test("production startup rejects missing, altered and stale build output", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "npm-build-contract-"));
  try {
    assert.throws(() => validateBuild(root), /Run npm run build/);
    fs.mkdirSync(path.join(root, "dist/public"), { recursive: true });
    fs.mkdirSync(path.join(root, "external/maxcore/artifacts/api-server/dist"), { recursive: true });
    fs.mkdirSync(path.join(root, "scripts/deployment"), { recursive: true });
    for (const file of ["package.json", "package-lock.json", "vite.config.ts", "start.sh",
      "scripts/deployment/ports.replit",
      "dist/index.mjs", "dist/cluster.mjs", "dist/gateway.mjs", "dist/compute-sizing.mjs", "dist/dns-node.mjs", "dist/dns-api.mjs",
      "dist/retained-pdim-recovery-worker.mjs", "dist/public/index.html",
      "external/maxcore/artifacts/api-server/dist/index.mjs"]) {
      fs.writeFileSync(path.join(root, file), "fixture");
    }
    writeBuildContract(root);
    assert.doesNotThrow(() => validateBuild(root));
    for (const file of ["client/src/theme.css", "client/public/icon.svg"]) {
      const input = path.join(root, file);
      fs.mkdirSync(path.dirname(input), { recursive: true });
      fs.writeFileSync(input, "original");
      assert.throws(() => validateBuild(root), /Source file list changed since build/);
      writeBuildContract(root);
      fs.writeFileSync(input, "changed");
      assert.throws(() => validateBuild(root), /Changed since build/);
      writeBuildContract(root);
    }
    // An unexpected file added after compilation must invalidate the asset contract.
    fs.writeFileSync(path.join(root, "dist/public/untracked.html"), "unexpected");
    assert.throws(() => validateBuild(root), /Public build asset list changed/);
    fs.rmSync(path.join(root, "dist/public/untracked.html"));
    assert.doesNotThrow(() => validateBuild(root));
    // Windows hosts may forbid symlink creation without developer mode.
    if (process.platform !== "win32") {
      // Reject symlinks; they must never bypass the public asset inventory.
      fs.symlinkSync("index.html", path.join(root, "dist/public/alias.html"));
      assert.throws(() => validateBuild(root), /Unsupported public build asset/);
      fs.rmSync(path.join(root, "dist/public/alias.html"));
      assert.doesNotThrow(() => validateBuild(root));
    }
    fs.mkdirSync(path.join(root, "client"), { recursive: true });
    fs.writeFileSync(path.join(root, "client/index.html"), "<html></html>");
    assert.throws(() => validateBuild(root), /Source file list changed since build \(added: client\/index.html; removed: none\)/);
    writeBuildContract(root);
    fs.rmSync(path.join(root, "client/index.html"));
    assert.throws(() => validateBuild(root), /Source file list changed since build \(added: none; removed: client\/index.html\)/);
    fs.writeFileSync(path.join(root, "client/index.html"), "<html></html>");
    assert.doesNotThrow(() => validateBuild(root));
    fs.writeFileSync(path.join(root, "client/index.html"), "<html>changed</html>");
    assert.throws(() => validateBuild(root), /Changed since build/);
    writeBuildContract(root);
    fs.rmSync(path.join(root, "dist/dns-node.mjs"));
    assert.throws(() => validateBuild(root), /Production build is missing/);
    fs.writeFileSync(path.join(root, "dist/dns-node.mjs"), "fixture");
    assert.doesNotThrow(() => validateBuild(root));
    fs.rmSync(path.join(root, "dist/dns-api.mjs"));
    assert.throws(() => validateBuild(root), /Production build is missing/);
    fs.writeFileSync(path.join(root, "dist/dns-api.mjs"), "fixture");
    assert.doesNotThrow(() => validateBuild(root));
    fs.writeFileSync(path.join(root, "dist/index.mjs"), "modified");
    assert.throws(() => validateBuild(root), /Changed since build/);
    writeBuildContract(root);
    fs.mkdirSync(path.join(root, "server"));
    fs.writeFileSync(path.join(root, "server/new.ts"), "// new source");
    assert.throws(() => validateBuild(root), /Source file list changed/);
    assert.throws(() => writeBuildContract(root, {}), /changed during compilation/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

 test("build input identity ignores nested dependency caches but tracks imported source", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "build-input-cache-"));
  const portablePythonInputs = [
    "script/lib/installPortablePythonDependencies.py",
    "script/lib/verifyPortablePython.py",
    "pyproject.toml",
    "uv.lock",
    "external/maxcore/artifacts/ai-training-server/pyproject.toml",
    "server/services/diffusion/requirements.txt",
  ];
  try {
    for (const file of [
      "package.json",
      "package-lock.json",
      "vite.config.ts",
      "start.sh",
      "scripts/deployment/ports.replit",
      ...portablePythonInputs,
    ]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), "fixture");
    }
    fs.mkdirSync(path.join(root, "server/services"), { recursive: true });
    fs.writeFileSync(path.join(root, "server/services/ai_content_sidecar.py"), "print('sidecar')");
    fs.writeFileSync(path.join(root, "server/services/secure_http.py"), "def request(): pass");
    const lib = path.join(root, "external/maxcore/lib/api-spec");
    fs.mkdirSync(path.join(lib, "node_modules/.cache/jiti"), { recursive: true });
    fs.writeFileSync(path.join(lib, "index.ts"), "export const version = 1;");
    const before = readBuildInputs(root);
    assert.ok(Object.hasOwn(before, "server/services/ai_content_sidecar.py"));
    assert.ok(Object.hasOwn(before, "server/services/secure_http.py"));
    assert.ok(Object.hasOwn(before, "scripts/deployment/ports.replit"));
    for (const file of portablePythonInputs) assert.ok(Object.hasOwn(before, file), `${file} is not attested`);
    const cache = path.join(lib, "node_modules/.cache/jiti/generated.mjs");
    fs.writeFileSync(cache, "export default 1;");
    assert.deepEqual(readBuildInputs(root), before);
    fs.rmSync(cache);
    assert.deepEqual(readBuildInputs(root), before);
    fs.writeFileSync(path.join(lib, "index.ts"), "export const version = 2;");
    assert.notDeepEqual(readBuildInputs(root), before);
    fs.writeFileSync(path.join(lib, "added.ts"), "export default 1;");
    assert.ok(Object.hasOwn(readBuildInputs(root), "external/maxcore/lib/api-spec/added.ts"));
    fs.writeFileSync(path.join(root, "scripts/deployment/ports.replit"), "changed");
    assert.notDeepEqual(readBuildInputs(root), before);
    fs.writeFileSync(path.join(root, "uv.lock"), "updated lock");
    assert.notDeepEqual(readBuildInputs(root), before);
    fs.writeFileSync(path.join(root, "server/services/ai_content_sidecar.py"), "print('updated sidecar')");
    assert.notDeepEqual(readBuildInputs(root), before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("generated MaxCore library dist declarations do not invalidate source attestation", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "maxcore-library-dist-contract-"));
  const generatedDeclarations = [
    "external/maxcore/lib/api-client-react/dist/custom-fetch.d.ts",
    "external/maxcore/lib/api-client-react/dist/generated/api.d.ts",
    "external/maxcore/lib/api-client-react/dist/generated/api.schemas.d.ts",
    "external/maxcore/lib/api-client-react/dist/index.d.ts",
    "external/maxcore/lib/db/dist/index.d.ts",
  ];
  const required = [
    "dist/index.mjs", "dist/cluster.mjs", "dist/gateway.mjs", "dist/dns-api.mjs", "dist/compute-sizing.mjs",
    "dist/dns-node.mjs", "dist/retained-pdim-recovery-worker.mjs", "dist/public/index.html",
    "external/maxcore/artifacts/api-server/dist/index.mjs",
  ];
  try {
    for (const file of [
      "package.json", "package-lock.json", "vite.config.ts", "start.sh",
      "scripts/deployment/ports.replit",
      "external/maxcore/lib/api-client-react/src/index.ts",
      "external/maxcore/lib/api-client-react/src/contracts.d.ts",
    ]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), "fixture source");
    }
    for (const file of required) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), "fixture artifact");
    }
    for (const file of generatedDeclarations) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), "generated declaration");
    }

    const inputs = readBuildInputs(root);
    assert.ok(Object.hasOwn(inputs, "external/maxcore/lib/api-client-react/src/index.ts"));
    assert.ok(Object.hasOwn(inputs, "external/maxcore/lib/api-client-react/src/contracts.d.ts"));
    for (const file of generatedDeclarations) assert.equal(Object.hasOwn(inputs, file), false, file);

    writeBuildContract(root);
    const contractPath = path.join(root, "dist/build-complete.json");
    const legacyContract = JSON.parse(fs.readFileSync(contractPath, "utf8"));
    for (const file of generatedDeclarations) {
      legacyContract.inputs[file] = createHash("sha256").update(fs.readFileSync(path.join(root, file))).digest("hex");
    }
    fs.writeFileSync(contractPath, JSON.stringify(legacyContract));
    assert.doesNotThrow(() => validateBuild(root));

    // A regenerated or changed ignored dist declaration is not a source change.
    fs.writeFileSync(path.join(root, generatedDeclarations[0]), "regenerated declaration");
    assert.doesNotThrow(() => validateBuild(root));

    // Actual package source and production entrypoints remain attested.
    fs.writeFileSync(path.join(root, "external/maxcore/lib/api-client-react/src/index.ts"), "changed source");
    assert.throws(() => validateBuild(root), /Changed since build/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("startup sidecar reuse probes the configured health listener", async t => {
  let status = 200;
  const server = http.createServer((_req, res) => { res.writeHead(status); res.end("ok"); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const source = fs.readFileSync("start.sh", "utf8");
  const start = source.indexOf("service_healthy() {");
  const helper = source.slice(start, source.indexOf("\n}\n", start) + 3);
  const probe = () => new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", helper + '\nservice_healthy "$CHECK_PORT"'], {
      env: { PATH: process.env.PATH, NODE_BIN: process.execPath, CHECK_PORT: String(server.address().port) },
      stdio: "ignore",
    });
    child.once("error", reject); child.once("exit", resolve);
  });
  assert.equal(await probe(), 0);
  status = 503;
  assert.equal(await probe(), 1);
});

test("startup detects an occupied sidecar port independently of its health result", async t => {
  const server = http.createServer((_req, res) => { res.writeHead(503); res.end("not ready"); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const source = fs.readFileSync("start.sh", "utf8");
  const start = source.indexOf("tcp_port_open() {");
  const helper = source.slice(start, source.indexOf("\n}\n", start) + 3);
  const probe = () => new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", helper + '\ntcp_port_open "$CHECK_PORT"'], {
      env: { PATH: process.env.PATH, NODE_BIN: process.execPath, CHECK_PORT: String(port) },
      stdio: "ignore",
    });
    child.once("error", reject); child.once("exit", resolve);
  });
  try {
    assert.equal(await probe(), 0);
    await new Promise(resolve => server.close(resolve));
    assert.equal(await probe(), 1);
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
});

test("production Python sidecar ownership is determined by its configured listener", () => {
  const source = fs.readFileSync("start.sh", "utf8");
  const start = source.indexOf("start_legacy_ai_sidecar() {");
  const end = source.indexOf("\n}\n", start);
  assert.ok(start >= 0 && end > start);
  const sidecarBlock = source.slice(start, end);
  assert.doesNotMatch(sidecarBlock, /pgrep/);
  assert.match(sidecarBlock, /service_healthy "\$PYTHON_AI_PORT"/);
  assert.match(sidecarBlock, /tcp_port_open "\$PYTHON_AI_PORT"/);
  assert.match(sidecarBlock, /configured Python AI port/);
});

test("startup session health probe uses the migrated millisecond-expiry table", () => {
  const source = fs.readFileSync("server/services/platformAutoFixer.ts", "utf8");
  assert.match(source, /SELECT 1 FROM pg_sessions WHERE expire > \$1 LIMIT 1/);
  assert.match(source, /relation "pg_sessions"/);
  assert.doesNotMatch(source, /SELECT 1 FROM session WHERE expire > NOW\(\)/);
});

test("load runner initializes isolated PostgreSQL and waits for an application route", () => {
  const workflow = fs.readFileSync(".github/workflows/test-runner.yml", "utf8");
  const start = workflow.indexOf("\n  load-tests:\n");
  const end = workflow.indexOf("\n  prelaunch-check:\n", start);
  assert.ok(start >= 0 && end > start);
  const loadJob = workflow.slice(start, end);
  assert.match(loadJob, /Initialize disposable PostgreSQL schema[\s\S]*?npm run db:push:force/);
  assert.match(loadJob, /READINESS_ISOLATED_PG:\s*"1"/);
  assert.match(loadJob, /READINESS_EGRESS_GUARD:\s*"1"/);
  assert.match(loadJob, /LOAD_TEST_MODE:\s*"true"/);
  assert.match(loadJob, /--import \.\/scripts\/readiness-egress-guard\.mjs dist\/index\.mjs/);
  assert.match(loadJob, /\/api\/marketplace\/beats/);
  assert.match(loadJob, /LOAD_BASE_URL:\s*http:\/\/127\.0\.0\.1:5000/);
  assert.doesNotMatch(loadJob, /TARGET_URL:/);
  assert.doesNotMatch(loadJob, /api\/health/);
});

test("the practice app always opens the linked Neon branch when there is one", () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "linked-branch-"));
  try {
    fs.mkdirSync(path.join(project, "scripts"));
    fs.copyFileSync("scripts/start-dev.sh", path.join(project, "scripts/start-dev.sh"));
    fs.writeFileSync(path.join(project, "scripts/start-neon-dev.mjs"), "console.log('opened the linked branch');");
    const start = (extra = {}) => {
      const result = spawnSync("bash", ["scripts/start-dev.sh"], { cwd: project, encoding: "utf8", env: { PATH: process.env.PATH, HOME: project, ...extra } });
      return result.stdout + result.stderr;
    };
    assert.match(start(), /Replit_storage_bucket_id is required/); // no link: the usual start-up
    fs.writeFileSync(path.join(project, ".env.local"), "DATABASE_URL=x\n");
    assert.match(start(), /opened the linked branch/);
    assert.match(start({ MAXBOOSTER_NEON_LINKED: "1" }), /Replit_storage_bucket_id is required/); // and only once
  } finally { fs.rmSync(project, { recursive: true, force: true }); }
});
