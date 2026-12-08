#!/usr/bin/env node
/**
 * Configuration history audit for Max Booster.
 *
 * Answers one question: did any feature ever have a better configuration in
 * this repository's history than it has today?
 *
 * Three analyses:
 *   1. summary        — history shape (how many source files actually have history)
 *   2. env-defaults   — value timeline of every `process.env.X || default` tunable
 *   3. snapshot <ref> — literal configuration deltas between a historical
 *                       tree (commit, ref, or directory) and HEAD
 *
 * Usage:
 *   node scripts/audit/config-history.mjs summary
 *   node scripts/audit/config-history.mjs env-defaults
 *   node scripts/audit/config-history.mjs snapshot 89e8b6c8^
 *   node scripts/audit/config-history.mjs snapshot reports/fix-all/.snapshots/ts-server-1786102456133
 *   node scripts/audit/config-history.mjs all
 *
 * Writes `reports/config-history/<date>/<analysis>.{json,md}` and prints a
 * summary. Read-only: never modifies tracked files.
 */
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const SOURCE_DIRS = [
  "server",
  "shared",
  "client/src",
  "scripts",
  "dns-node/src",
];
const SOURCE_RE = /\.(ts|tsx|mts|js|mjs|cjs)$/;
const SKIP_RE =
  /(node_modules|\.task123|reports\/|__tests__|\.test\.|\.spec\.|dist\/)/;

const git = (...args) =>
  execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });

const today = new Date().toISOString().slice(0, 10);
const OUT_DIR = join(ROOT, "reports", "config-history", today);

function write(name, json, markdown) {
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, `${name}.json`), JSON.stringify(json, null, 2));
  writeFileSync(join(OUT_DIR, `${name}.md`), markdown);
  console.log(`wrote reports/config-history/${today}/${name}.{json,md}`);
}

function trackedSourceFiles() {
  return git("ls-files", ...SOURCE_DIRS)
    .split("\n")
    .filter((f) => f && SOURCE_RE.test(f) && !SKIP_RE.test(f));
}

// ─── 1. History shape ────────────────────────────────────────────────────────

function summary() {
  const files = trackedSourceFiles();
  const counts = new Map();
  for (const f of files) {
    let n;
    try {
      n = Number(git("rev-list", "--count", "HEAD", "--", f).trim());
    } catch {
      continue;
    }
    counts.set(f, n);
  }
  const one = [...counts.values()].filter((n) => n === 1).length;
  const multi = [...counts.entries()].filter(([, n]) => n > 1);
  multi.sort((a, b) => b[1] - a[1]);

  const roots = git("rev-list", "--max-parents=0", "HEAD").trim().split("\n");
  const commits = Number(git("rev-list", "--count", "HEAD").trim());

  const data = {
    generatedAt: new Date().toISOString(),
    commits,
    roots,
    sourceFiles: files.length,
    singleCommitFiles: one,
    multiCommitFiles: multi.length,
    mostRevised: multi
      .slice(0, 25)
      .map(([file, revisions]) => ({ file, revisions })),
  };

  const md = [
    "# Configuration history — repository shape",
    "",
    `- Commits reachable from HEAD: **${commits}**`,
    `- Root commits: ${roots.map((r) => `\`${r.slice(0, 8)}\``).join(", ")}`,
    `- Source files scanned: **${files.length}**`,
    `- Files with exactly one commit: **${one}** (${((one / files.length) * 100).toFixed(1)}%)`,
    `- Files with more than one commit: **${multi.length}**`,
    "",
    "A file with a single commit was introduced once and never changed. Its",
    "configuration has no history to compare against. The most-revised files:",
    "",
    "| File | Commits |",
    "| --- | ---: |",
    ...multi.slice(0, 25).map(([file, n]) => `| \`${file}\` | ${n} |`),
    "",
  ].join("\n");

  write("summary", data, md);
  return data;
}

// ─── 2. Env-default timeline ────────────────────────────────────────────────

function extractEnvDefaults(src) {
  const found = new Map();
  const add = (key, value) => {
    if (!key) return;
    const clean = String(value).trim().replace(/\s+/g, " ");
    if (!clean || clean.length > 160) return;
    if (!found.has(key)) found.set(key, new Set());
    found.get(key).add(clean);
  };

  for (const m of src.matchAll(
    /process\.env\.([A-Z][A-Z0-9_]{2,})\s*(?:\|\||\?\?)\s*("[^"]*"|'[^']*'|`[^`]*`|-?\d+(?:\.\d+)?|true|false)/g,
  ))
    add(m[1], m[2].replace(/^['"`]|['"`]$/g, ""));

  for (const m of src.matchAll(
    /\b(?:parseEnvInt|parseEnvBool|parseEnvFloat|envInt|envNumber|envBool|getEnvInt|getEnvNumber|getEnvBool)\(\s*"([A-Z][A-Z0-9_]{2,})"\s*,\s*/g,
  )) {
    const start = m.index + m[0].length;
    let depth = 0;
    let end = start;
    for (let i = start; i < src.length; i++) {
      const c = src[i];
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") {
        if (depth === 0) break;
        depth--;
      }
      end = i + 1;
    }
    add(m[1], src.slice(start, end));
  }

  for (const m of src.matchAll(
    /\b([A-Z][A-Z0-9_]{2,})\s*:\s*z\.[\s\S]{0,200}?\.default\(\s*("[^"]*"|'[^']*'|-?\d+(?:\.\d+)?|true|false)\s*\)/g,
  ))
    add(m[1], m[2].replace(/^['"]|['"]$/g, ""));

  return found;
}

function fileTimeline(file) {
  const log = git(
    "log",
    "--reverse",
    "--format=%H%x1f%ad%x1f%s",
    "--date=short",
    "--",
    file,
  )
    .split("\n")
    .filter(Boolean);
  const commits = log.map((line) => {
    const [sha, date, subject] = line.split("\x1f");
    return { sha, date, subject };
  });
  const MAX = 80;
  const trimmed =
    commits.length <= MAX
      ? commits
      : [...commits.slice(0, 10), ...commits.slice(-70)];

  const out = [];
  for (const c of trimmed) {
    let blob;
    try {
      blob = git("show", `${c.sha}:${file}`);
    } catch {
      continue;
    }
    out.push({ ...c, defaults: extractEnvDefaults(blob) });
  }
  return out;
}

function envDefaults() {
  const timeline = new Map();
  const current = new Map();

  for (const file of trackedSourceFiles()) {
    let src;
    try {
      src = git("show", `HEAD:${file}`);
    } catch {
      continue;
    }
    if (!src.includes("process.env.")) continue;
    const head = extractEnvDefaults(src);
    if (head.size === 0) continue;
    for (const [k, vals] of head) current.set(k, [...vals]);

    for (const rev of fileTimeline(file)) {
      for (const [k, vals] of rev.defaults) {
        if (!timeline.has(k)) timeline.set(k, []);
        timeline.get(k).push({
          date: rev.date,
          sha: rev.sha.slice(0, 8),
          subject: rev.subject,
          file,
          values: [...vals],
        });
      }
    }
  }

  const keys = [];
  for (const [key, entries] of timeline) {
    entries.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const points = [];
    let prev = null;
    for (const e of entries) {
      const sig = e.values.join(" | ");
      if (sig !== prev) {
        points.push(e);
        prev = sig;
      }
    }
    if (points.length < 2) continue;
    keys.push({
      key,
      changePoints: points.map((p) => ({
        date: p.date,
        sha: p.sha,
        subject: p.subject,
        file: p.file,
        values: p.values,
      })),
      currentValues: current.get(key) ?? [],
    });
  }
  keys.sort((a, b) => a.key.localeCompare(b.key));

  const data = {
    generatedAt: new Date().toISOString(),
    keysWithMoreThanOneValue: keys.length,
    keys,
  };
  const md = [
    "# Environment-tunable value timeline",
    "",
    `Tunables whose default changed at least once: **${keys.length}**`,
    "",
    ...keys.flatMap((k) => [
      `## \`${k.key}\``,
      ...k.changePoints.map(
        (p) =>
          `- \`${p.date}\` \`${p.sha}\` ${p.values.map((v) => `\`${v}\``).join(" / ")} — ${p.subject.slice(0, 110)}`,
      ),
      "",
    ]),
  ].join("\n");

  write("env-defaults", data, md);
  return data;
}

// ─── 3. Snapshot literal deltas ─────────────────────────────────────────────

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx|json)$/.test(p)) out.push(p);
  }
  return out;
}

function extractLiterals(src) {
  const map = new Map();
  for (const m of src.matchAll(
    /^(?:export )?const ([A-Z][A-Z0-9_]{2,})\s*(?::[^=\n]+)?=\s*(-?\d+(?:\.\d+)?|"[^"\n]{0,80}"|'[^'\n]{0,80}'|true|false)\s*;/gm,
  ))
    map.set(`const:${m[1]}`, m[2].replace(/^['"]|['"]$/g, ""));
  for (const m of src.matchAll(
    /^ {2,}([a-zA-Z_][a-zA-Z0-9_]{1,})\s*:\s*(-?\d+(?:\.\d+)?|"[^"\n]{0,80}"|'[^'\n]{0,80}'|true|false),?\s*$/gm,
  )) {
    const k = `prop:${m[1]}`;
    if (!map.has(k)) map.set(k, m[2].replace(/^['"]|['"]$/g, ""));
  }
  return map;
}

/** Historical tree may be a git ref or a directory snapshot, optionally under a path prefix. */
function readHistoricalTree(ref, prefix = "") {
  const isDirectory = (() => {
    try {
      return statSync(join(ROOT, ref)).isDirectory();
    } catch {
      return false;
    }
  })();

  if (!isDirectory) {
    const files = git("ls-tree", "-r", "--name-only", ref, prefix || ".")
      .split("\n")
      .filter(
        (f) =>
          f &&
          f.startsWith(prefix) &&
          /\.(ts|tsx|json)$/.test(f) &&
          !SKIP_RE.test(f),
      );
    return files.map((f) => ({
      path: f.slice(prefix.length),
      read: () => git("show", `${ref}:${f}`),
    }));
  }
  return walk(ref).map((p) => ({
    path: relative(ref, p).replaceAll("\\", "/"),
    read: () => readFileSync(p, "utf8"),
  }));
}

function snapshot(ref, prefix = "") {
  const rows = [];
  let compared = 0;
  for (const entry of readHistoricalTree(ref, prefix)) {
    let cur;
    try {
      cur = readFileSync(join(ROOT, entry.path), "utf8");
    } catch {
      continue;
    }
    compared++;
    const before = extractLiterals(entry.read());
    const now = extractLiterals(cur);
    for (const [name, value] of before) {
      if (!now.has(name) || now.get(name) === value) continue;
      const from = Number(value);
      const to = Number(now.get(name));
      rows.push({
        file: entry.path,
        name,
        from: value,
        to: now.get(name),
        numeric:
          value !== "" &&
          now.get(name) !== "" &&
          Number.isFinite(from) &&
          Number.isFinite(to),
        direction:
          Number.isFinite(from) && Number.isFinite(to)
            ? to < from
              ? "reduced"
              : to > from
                ? "raised"
                : "same"
            : "changed",
      });
    }
  }

  const reduced = rows.filter((r) => r.direction === "reduced");
  const raised = rows.filter((r) => r.direction === "raised");
  const changed = rows.filter((r) => r.direction === "changed");
  const data = {
    generatedAt: new Date().toISOString(),
    ref,
    compared,
    deltas: rows,
  };
  const md = [
    `# Configuration deltas: \`${ref}${prefix ? `/${prefix}` : ""}\` → HEAD`,
    "",
    `Files compared: **${compared}**; literals changed: **${rows.length}**`,
    "",
    `Numeric reductions: **${reduced.length}**, numeric increases: **${raised.length}**, non-numeric: **${changed.length}**`,
    "",
    "## Numeric reductions",
    "",
    ...(reduced.length
      ? reduced.map((r) => `- \`${r.file}\` \`${r.name}\`: ${r.from} → ${r.to}`)
      : ["- none"]),
    "",
    "## Numeric increases",
    "",
    ...(raised.length
      ? raised.map((r) => `- \`${r.file}\` \`${r.name}\`: ${r.from} → ${r.to}`)
      : ["- none"]),
    "",
    "## Non-numeric changes",
    "",
    ...changed.map(
      (r) => `- \`${r.file}\` \`${r.name}\`: \`${r.from}\` → \`${r.to}\``,
    ),
    "",
  ].join("\n");

  write(`snapshot-${ref.replaceAll(/[^a-zA-Z0-9._-]/g, "_")}`, data, md);
  return data;
}

// ─── CLI ────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const command = args[0];
const positional = args.slice(1).filter((a) => !a.startsWith("--"));
const prefixArg =
  args.find((a) => a.startsWith("--prefix="))?.slice("--prefix=".length) ?? "";
const argument = positional[0];

try {
  if (command === "summary") summary();
  else if (command === "env-defaults") envDefaults();
  else if (command === "snapshot" && argument) snapshot(argument, prefixArg);
  else if (command === "all") {
    summary();
    envDefaults();
  } else {
    console.error(
      readFileSync(new URL(import.meta.url), "utf8").split("*/")[0],
    );
    process.exit(1);
  }
} catch (error) {
  console.error(
    `config-history failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
