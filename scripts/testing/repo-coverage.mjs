#!/usr/bin/env node
/**
 * Whole-repository line coverage: every tracked code file under the root is in
 * the denominator, whether or not any test loads it.
 *
 *   node scripts/testing/repo-coverage.mjs [--node] [--istanbul coverage-final.json]
 *        [--python coverage.json] [--output reports/test-verification/repo-coverage]
 *
 * --node runs every Node test file and records which source lines execute.
 * The other inputs come from the Vitest and Python coverage runs. A line counts
 * as covered when any of them executed it. A test file that fails still
 * contributes the lines it ran, and is listed.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SourceMap } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import ts from "typescript";
import { isGeneratedCopy, languageOf, repositoryCodeFiles } from "./coverage-scope.mjs";

const root = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."));

/** Lines on which an executable statement starts. Types and imports erase. */
export function executableScriptLines(text, file) {
  const kind = /\.[jt]sx$/.test(file) ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, kind);
  const lines = new Set();
  const visit = (node) => {
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isImportDeclaration(node)) return;
    if (ts.canHaveModifiers(node) && node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) return;
    const statement = (ts.isStatement(node) && !ts.isBlock(node) && !ts.isFunctionDeclaration(node) &&
      !ts.isExportDeclaration(node) && !ts.isEmptyStatement(node)) ||
      (ts.isArrowFunction(node) && !ts.isBlock(node.body));
    if (statement) {
      const at = ts.isArrowFunction(node) ? node.body : node;
      lines.add(source.getLineAndCharacterOfPosition(at.getStart(source)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return lines;
}

/** Non-blank, non-comment lines, for languages with no collector here. */
export function plainCodeLines(text, language) {
  const hash = language === "Shell" || language === "Tcl" || language === "Nix" || language === "Python";
  const body = hash ? text : text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
  const comment = hash ? /^\s*#/ : language === "SQL" ? /^\s*--/ : /^\s*\/\//;
  const lines = new Set();
  body.split("\n").forEach((line, i) => { if (line.trim() && !comment.test(line)) lines.add(i + 1); });
  return lines;
}

/** Line start offsets, so an offset can be turned into a line and back. */
function lineStarts(lengths) {
  const starts = [0];
  for (const length of lengths) starts.push(starts.at(-1) + length + 1);
  return starts;
}

/** Execution count at any offset: the innermost V8 range wins. */
export function countAt(functions, length) {
  const ranges = functions.flatMap((f) => f.ranges)
    .sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
  const edges = [];
  const stack = [];
  const closeUntil = (offset) => {
    while (stack.length && stack.at(-1).endOffset <= offset) {
      const { endOffset } = stack.pop();
      edges.push([endOffset, stack.at(-1)?.count ?? 0]);
    }
  };
  for (const range of ranges) {
    closeUntil(range.startOffset);
    edges.push([range.startOffset, range.count]);
    stack.push(range);
  }
  closeUntil(length);
  return (offset) => {
    let low = 0, high = edges.length;
    while (low < high) { const mid = (low + high) >> 1; if (edges[mid][0] <= offset) low = mid + 1; else high = mid; }
    return low ? edges[low - 1][1] : 0;
  };
}

/** Add the original source lines one V8 script executed to `hits`. */
export function addScript(hits, script, cached, known, readLines) {
  const cover = (file, line) => { if (known.has(file)) (hits.get(file) ?? hits.set(file, new Set()).get(file)).add(line); };
  const own = fileURLToPath(script.url);
  if (cached?.data) {
    const starts = lineStarts(cached.lineLengths);
    const at = countAt(script.functions, starts.at(-1));
    const base = cached.url?.startsWith("file:") ? cached.url : script.url;
    const names = new Map();
    const map = new SourceMap(cached.data);
    const seen = new Set();
    // Ask for every generated column where a mapping can begin.
    cached.lineLengths.forEach((length, line) => {
      let column = 0;
      while (column <= length) {
        const entry = map.findEntry(line, column);
        if (entry.originalSource && entry.generatedLine === line) {
          const key = `${entry.generatedLine}:${entry.generatedColumn}`;
          if (!seen.has(key)) {
            seen.add(key);
            if (at(starts[line] + entry.generatedColumn) > 0) {
              if (!names.has(entry.originalSource)) {
                let file = "";
                try { file = path.relative(root, fileURLToPath(new URL(entry.originalSource, base))); } catch { /* virtual module */ }
                names.set(entry.originalSource, file);
              }
              cover(names.get(entry.originalSource), entry.originalLine + 1);
            }
          }
        }
        column += 1;
      }
    });
    return;
  }
  const file = path.relative(root, own);
  if (!known.has(file) || /\.[cm]?tsx?$/.test(file)) return;
  const text = readLines(file);
  const starts = lineStarts(text.map((line) => line.length));
  const at = countAt(script.functions, starts.at(-1));
  text.forEach((line, i) => {
    if (at(starts[i] + (line.length - line.trimStart().length)) > 0) cover(file, i + 1);
  });
}

async function runNodeSuites(hits, known, files) {
  const readLines = (file) => fs.readFileSync(path.join(root, file), "utf8").split("\n");
  const suites = files.filter((file) => !isGeneratedCopy(file) && /\.(?:[cm]js)$/.test(file) &&
    /(?:^|\/)tests?\/|\.test\./.test(file) && /["']node:test["']/.test(fs.readFileSync(path.join(root, file), "utf8")));
  const outcomes = [];
  const queue = [...suites];
  const worker = async () => {
    for (let suite = queue.shift(); suite; suite = queue.shift()) {
      const raw = fs.mkdtempSync(path.join(os.tmpdir(), "repo-coverage-"));
      const result = await new Promise((resolve) => {
        const child = spawn(process.execPath, ["--enable-source-maps", "--import", "tsx",
          "--import", pathToFileURL(path.join(root, "scripts/testing/coverage-sourcemaps.mjs")).href, "--test", "--test-reporter=tap", suite],
        { cwd: root, env: { ...process.env, NODE_V8_COVERAGE: raw }, detached: true, stdio: ["ignore", "pipe", "ignore"] });
        let output = "";
        child.stdout.on("data", (chunk) => { output += chunk; });
        // Only this suite's own process group is ever signalled.
        const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }, 90_000);
        child.on("close", (code) => { clearTimeout(timer); resolve({ code, output }); });
      });
      let unreadable = 0;
      for (const name of fs.readdirSync(raw)) {
        try {
          const report = JSON.parse(fs.readFileSync(path.join(raw, name), "utf8"));
          for (const script of report.result) {
            if (!script.url.startsWith("file:") || script.url.includes("/node_modules/")) continue;
            const cached = report["source-map-cache"]?.[script.url];
            if (cached || script.url.startsWith(pathToFileURL(root).href)) addScript(hits, script, cached, known, readLines);
          }
        } catch { unreadable++; }
      }
      fs.rmSync(raw, { recursive: true, force: true });
      const count = (key) => Number(result.output.match(new RegExp(`^# ${key} (\\d+)`, "m"))?.[1] ?? 0);
      outcomes.push({ suite, exitCode: result.code, passed: count("pass"), failed: count("fail"), unreadable });
      process.stderr.write(`${outcomes.length}/${suites.length} ${result.code === 0 ? "ok" : "not ok"} ${suite}\n`);
    }
  };
  await Promise.all([worker(), worker()]);
  return outcomes.sort((a, b) => a.suite.localeCompare(b.suite));
}

export function summarize(rows) {
  const total = (list) => {
    const lines = list.reduce((sum, r) => sum + r.lines, 0), covered = list.reduce((sum, r) => sum + r.covered, 0);
    return { files: list.length, lines, covered, percent: lines ? Math.round((covered / lines) * 10000) / 100 : 0 };
  };
  const group = (list, key) => Object.fromEntries([...new Set(list.map(key))].sort()
    .map((name) => [name, total(list.filter((r) => key(r) === name))]));
  const source = rows.filter((r) => !r.generatedCopy);
  return {
    everything: total(rows),
    source: total(source),
    measurableSource: total(source.filter((r) => r.collector)),
    generatedCopies: total(rows.filter((r) => r.generatedCopy)),
    byLanguage: group(source, (r) => r.language),
    byArea: group(source, (r) => (r.file.includes("/") ? r.file.split("/")[0] : "(root)")),
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    node: { type: "boolean" }, istanbul: { type: "string", multiple: true }, python: { type: "string", multiple: true },
    output: { type: "string", default: "reports/test-verification/repo-coverage" },
  } });
  // Read every input first: a bad path should fail now, not after the suites.
  const read = (input) => JSON.parse(fs.readFileSync(input, "utf8"));
  const istanbul = (values.istanbul ?? []).map(read), python = (values.python ?? []).map(read);
  const files = repositoryCodeFiles(root).filter((file) => fs.lstatSync(path.join(root, file), { throwIfNoEntry: false })?.isFile());
  const known = new Set(files), hits = new Map(), statements = new Map();
  const local = (file) => path.relative(root, path.resolve(root, file));
  const outcomes = values.node ? await runNodeSuites(hits, known, files) : [];
  const add = (file, lines) => { if (known.has(file)) { const set = hits.get(file) ?? new Set(); lines.forEach((l) => set.add(l)); hits.set(file, set); } };
  for (const report of istanbul)
    for (const entry of Object.values(report))
      add(local(entry.path), Object.entries(entry.s).filter(([, n]) => n > 0).map(([id]) => entry.statementMap[id].start.line));
  for (const report of python)
    for (const [file, entry] of Object.entries(report.files)) {
      add(local(file), entry.executed_lines);
      if (entry.missing_lines) statements.set(local(file), new Set([...entry.executed_lines, ...entry.missing_lines]));
    }

  const unparsed = [];
  const rows = files.map((file) => {
    const language = languageOf(file), text = fs.readFileSync(path.join(root, file), "utf8");
    let lines = statements.get(file);
    if (!lines && language === "TypeScript/JavaScript") {
      try { lines = executableScriptLines(text, file); } catch (error) { unparsed.push({ file, error: error.message }); }
    }
    lines ??= plainCodeLines(text, language);
    const hit = hits.get(file);
    let covered = 0;
    if (hit) for (const line of lines) if (hit.has(line)) covered++;
    const collector = language === "TypeScript/JavaScript" || language === "Python";
    return { file, language, generatedCopy: isGeneratedCopy(file), collector, lines: lines.size, covered };
  });
  const summary = summarize(rows);
  const output = path.resolve(root, values.output);
  fs.mkdirSync(output, { recursive: true });
  const inputs = { node: Boolean(values.node), istanbul: values.istanbul ?? [], python: values.python ?? [] };
  fs.writeFileSync(path.join(output, "repo-coverage.json"), JSON.stringify({ generatedAt: new Date().toISOString(), inputs, summary, nodeSuites: outcomes, unparsed, files: rows }) + "\n");
  const table = (title, group) => [`| ${title} | Files | Lines | Covered | % |`, "|---|---:|---:|---:|---:|",
    ...Object.entries(group).sort((a, b) => b[1].lines - a[1].lines).map(([k, v]) => `| ${k} | ${v.files} | ${v.lines} | ${v.covered} | ${v.percent} |`)].join("\n");
  fs.writeFileSync(path.join(output, "repo-coverage.md"), [
    "# Whole-repository line coverage", "",
    `Generated ${new Date().toISOString()}. Inputs: ${JSON.stringify(inputs)}.`, "",
    table("Scope", { "Every tracked code file": summary.everything, "All source": summary.source,
      "Source with a line collector (TS/JS, Python)": summary.measurableSource, "Generated copies and snapshots": summary.generatedCopies }), "",
    table("Language (source)", summary.byLanguage), "", table("Area (source)", summary.byArea), "",
    `Node test files: ${outcomes.length} run, ${outcomes.filter((o) => o.exitCode === 0).length} fully passed.`, "",
  ].join("\n"));
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
