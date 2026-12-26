import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { countAt, executableScriptLines, plainCodeLines, summarize } from "../scripts/testing/repo-coverage.mjs";
import { isGeneratedCopy, languageOf, repositoryCodeFiles } from "../scripts/testing/coverage-scope.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the scope holds every tracked code file, with no folder left out", () => {
  const tracked = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 2 ** 28 }).stdout.split("\0");
  const scope = new Set(repositoryCodeFiles(root));
  const missing = tracked.filter((file) => /\.(?:[cm]?[jt]s|[jt]sx|py|sh|sql|go|rs)$/.test(file) && !scope.has(file));
  assert.deepEqual(missing, []);
  for (const folder of ["client/", "server/", "tests/", "scripts/", "external/", "dns-os/", "electron/", "reports/", "dist/"])
    assert.ok([...scope].some((file) => file.startsWith(folder)), folder);
});

test("only executable lines count", () => {
  const text = 'import a from "a";\ninterface X { y: number }\n// note\nfunction f() {\n  return 1;\n}\nconst g = () =>\n  f();\n';
  assert.deepEqual([...executableScriptLines(text, "a.ts")].sort(), [5, 7, 8]);
  assert.deepEqual([...plainCodeLines("-- c\nSELECT 1;\n\n", "SQL")], [2]);
});

test("an uncalled function inside executed code counts as not run", () => {
  const at = countAt([{ ranges: [{ startOffset: 0, endOffset: 100, count: 1 }] }, { ranges: [{ startOffset: 20, endOffset: 50, count: 0 }] }], 100);
  assert.deepEqual([at(5), at(30), at(60)], [1, 0, 1]);
});

test("generated copies are reported apart, not dropped", () => {
  assert.ok(isGeneratedCopy("dist/a.js") && isGeneratedCopy("reports/x/a.ts") && !isGeneratedCopy("server/a.ts"));
  assert.equal(languageOf("a.cu"), "C/C++/CUDA");
  const row = (file, generatedCopy, lines, covered) => ({ file, generatedCopy, lines, covered, language: "Python", collector: true });
  const s = summarize([row("server/a.py", false, 10, 5), row("dist/a.py", true, 10, 0)]);
  assert.deepEqual([s.everything.percent, s.source.percent, s.generatedCopies.lines], [25, 50, 10]);
});

test("lines run through a bundled copy are credited to the original source", async () => {
  const { mkdtemp, readdir, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { addScript } = await import("../scripts/testing/repo-coverage.mjs");
  const raw = await mkdtemp(path.join(tmpdir(), "bundle-map-"));
  const env = { ...process.env, NODE_V8_COVERAGE: raw };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ["--enable-source-maps", "--import", "tsx",
    "--import", path.join(root, "scripts/testing/coverage-sourcemaps.mjs"), "--test", "tests/autonomous-updates.test.mjs"],
  { cwd: root, env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout);
  const file = "server/services/evolutionEvidence.ts", hits = new Map();
  for (const name of await readdir(raw)) {
    const report = JSON.parse(await readFile(path.join(raw, name), "utf8"));
    for (const script of report.result)
      if (script.url.startsWith("file:") && report["source-map-cache"]?.[script.url])
        addScript(hits, script, report["source-map-cache"][script.url], new Set([file]), () => []);
  }
  await rm(raw, { recursive: true, force: true });
  const text = await readFile(path.join(root, file), "utf8");
  const lines = executableScriptLines(text, file);
  const covered = [...lines].filter((line) => hits.get(file)?.has(line)).length;
  assert.ok(covered / lines.size > 0.8, `${covered}/${lines.size}`);
  // The catch branch for an invalid URL never runs in that suite.
  const unrun = text.split("\n").findIndex((line, i, all) => line.includes('return "";') && all[i - 1].includes("catch")) + 1;
  assert.ok(unrun > 0 && !hits.get(file).has(unrun));
});
