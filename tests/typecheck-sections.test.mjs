import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = process.cwd();

function recursiveTypeScriptFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return recursiveTypeScriptFiles(file);
    return entry.isFile() && file.endsWith(".ts") && !file.endsWith(".test.ts") ? [file] : [];
  });
}

test("route typecheck sections partition every s-z route and API source once", () => {
  const output = execFileSync("bash", ["scripts/typecheck-sections.sh", "list"], {
    cwd: root,
    encoding: "utf8",
  });
  const assignments = output.split(/\r?\n/).filter(Boolean).map(line => {
    const separator = line.indexOf("\t");
    assert.notEqual(separator, -1, `malformed section listing: ${line}`);
    return { section: line.slice(0, separator), file: line.slice(separator + 1) };
  }).filter(item => item.section.startsWith("routes-c-") && item.file.startsWith("server/routes/"));

  const actual = assignments.map(item => item.file);
  const expectedTopLevel = fs.readdirSync(path.join(root, "server/routes"))
    .filter(name => /^[s-z].*\.ts$/.test(name))
    .map(name => path.join("server/routes", name));
  const expectedApi = recursiveTypeScriptFiles(path.join(root, "server/routes/api"))
    .map(file => path.relative(root, file));
  const expected = [...expectedTopLevel, ...expectedApi].sort();

  assert.equal(new Set(actual).size, actual.length, "a route source must not be checked twice");
  assert.deepEqual(actual.sort(), expected, "every s-z route and API source must be checked");
  assert.deepEqual(
    [...new Set(assignments.map(item => item.section))].sort(),
    ["routes-c-s-rest", "routes-c-social", "routes-c-studio", "routes-c-tz"],
  );
});
