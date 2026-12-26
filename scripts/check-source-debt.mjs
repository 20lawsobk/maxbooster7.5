#!/usr/bin/env node
/**
 * Keeps two known debts from growing, and money code from waking up unreviewed.
 *
 *   node scripts/check-source-debt.mjs            compare with the ledger
 *   node scripts/check-source-debt.mjs --update   record the current state
 *
 * The ledger (scripts/source-debt.json) lists source files that nothing
 * reachable imports, and files with type checking switched off. New entries
 * fail. "fenced" files fail the other way: importing one from running code
 * would add a second path that moves or reports money.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ledgerFile = path.join(root, "scripts/source-debt.json");
const isSource = (file) =>
  /^(?:server|client\/src|shared)\/.*\.tsx?$/.test(file) &&
  !/\.d\.ts$|(?:^|\/)__tests__\/|\.(?:test|spec)\.tsx?$/.test(file);

export function sourceFiles() {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8", maxBuffer: 2 ** 28 });
  if (listed.status !== 0) throw new Error(listed.stderr);
  return [...new Set(listed.stdout.split("\0"))].filter((file) => isSource(file) && fs.existsSync(path.join(root, file))).sort();
}

/** Everything the server entry points and the browser app import, lazily or not. */
export async function reachableFiles() {
  const packages = { name: "packages", setup(ctx) {
    ctx.onResolve({ filter: /^[^./]/ }, (args) =>
      args.kind === "entry-point" || /^(?:@\/|@shared|@plugins)/.test(args.path) ? undefined : { path: args.path, external: true });
  } };
  const common = {
    absWorkingDir: root, bundle: true, write: false, metafile: true, outdir: "/unused", logLevel: "silent", format: "esm",
    plugins: [packages], jsx: "automatic",
    alias: { "@": path.join(root, "client/src"), "@shared": path.join(root, "shared"), "@plugins": path.join(root, "built-in plugins dsp") },
    loader: { ".png": "file", ".svg": "file", ".jpg": "file", ".webp": "file", ".wasm": "file", ".css": "empty" },
  };
  const entries = fs.readdirSync(path.join(root, "server")).filter((file) => /\.ts$/.test(file) && !/\.d\.ts$|\.test\.ts$/.test(file));
  const [server, client] = await Promise.all([
    build({ ...common, entryPoints: entries.map((file) => `server/${file}`), platform: "node" }),
    build({ ...common, entryPoints: ["client/src/main.tsx"], platform: "browser", splitting: true }),
  ]);
  return new Set([...Object.keys(server.metafile.inputs), ...Object.keys(client.metafile.inputs)]);
}

/** Pure comparison, so the rules can be tested without a build. */
export function compare(ledger, current) {
  const newIn = (list, known) => { const set = new Set(known); return list.filter((file) => !set.has(file)); };
  const reachable = new Set(current.reachable);
  return {
    newUnreachable: newIn(current.unreachable, ledger.unreachable),
    newUnchecked: newIn(current.unchecked, ledger.unchecked),
    wokenFenced: ledger.fenced.filter((file) => reachable.has(file)),
    settled: newIn(ledger.unreachable, current.unreachable).length + newIn(ledger.unchecked, current.unchecked).length,
  };
}

async function main() {
  const files = sourceFiles(), reachable = await reachableFiles();
  const current = {
    reachable: [...reachable],
    unreachable: files.filter((file) => !reachable.has(file)),
    unchecked: files.filter((file) => /^\s*\/\/\s*@ts-nocheck/m.test(fs.readFileSync(path.join(root, file), "utf8").slice(0, 2000))),
  };
  const ledger = JSON.parse(fs.readFileSync(ledgerFile, "utf8"));
  const result = compare(ledger, current);
  if (process.argv.includes("--update")) {
    if (result.wokenFenced.length) throw new Error(`Review and unfence first: ${result.wokenFenced.join(", ")}`);
    fs.writeFileSync(ledgerFile, JSON.stringify({ fenced: ledger.fenced, unreachable: current.unreachable, unchecked: current.unchecked }, null, 1) + "\n");
  }
  for (const [title, list] of [["Nothing reachable imports these new files", result.newUnreachable],
    ["Type checking was switched off in", result.newUnchecked], ["Fenced money code is now reachable", result.wokenFenced]])
    if (list.length) console.error(`${title}:\n  ${list.join("\n  ")}`);
  console.log(`[source-debt] unreachable ${current.unreachable.length}, unchecked ${current.unchecked.length}, settled since the ledger ${result.settled}`);
  if (!process.argv.includes("--update") && result.newUnreachable.length + result.newUnchecked.length + result.wokenFenced.length) process.exitCode = 1;
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
