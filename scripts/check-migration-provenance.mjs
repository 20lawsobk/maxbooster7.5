import { readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

// Filesystem only: journaled Drizzle migrations and standalone operator SQL
// have separate inventories; neither inventory proves database application.
const root = resolve(process.argv[2] ?? "migrations");
const journal = JSON.parse(await readFile(resolve(root, "meta/_journal.json"), "utf8"));
const standalone = JSON.parse(await readFile(resolve(root, "meta/_standalone.json"), "utf8"));
const known = new Set(journal.entries.map(entry => `${entry.tag}.sql`));
const standaloneByName = new Map(standalone.entries.map(entry => [entry.name, entry]));
const files = (await readdir(root)).filter(name => name.endsWith(".sql")).sort();
const artifacts = [];
const hashMismatches = [];
for (const name of files) {
  const body = await readFile(resolve(root, name));
  const sha256 = createHash("sha256").update(body).digest("hex");
  const standaloneEntry = standaloneByName.get(name);
  if (standaloneEntry && standaloneEntry.sha256 !== sha256) {
    hashMismatches.push(name);
  }
  artifacts.push({
    name,
    sha256,
    classification: known.has(name) ? "drizzle" : standaloneEntry ? "standalone" : "unclassified",
    applied: "unverified",
  });
}
const missingFiles = [...known].filter(name => !files.includes(name));
const staleStandaloneEntries = [...standaloneByName.keys()].filter(name => !files.includes(name));
const journalOverlap = [...standaloneByName.keys()].filter(name => known.has(name));
const unclassifiedFiles = artifacts.filter(item => item.classification === "unclassified").map(item => item.name);
const inventoryComplete = (
  standalone.schema === 1
  && standalone.databaseState === "unverified"
  && missingFiles.length === 0
  && staleStandaloneEntries.length === 0
  && journalOverlap.length === 0
  && unclassifiedFiles.length === 0
  && hashMismatches.length === 0
);
console.log(JSON.stringify({
  artifacts,
  inventory: {
    drizzleCount: artifacts.filter(item => item.classification === "drizzle").length,
    standaloneCount: artifacts.filter(item => item.classification === "standalone").length,
    unclassifiedFiles,
    missingFiles,
    staleStandaloneEntries,
    journalOverlap,
    hashMismatches,
    complete: inventoryComplete,
  },
  databaseApplication: {
    state: "unverified",
    productionReleaseReady: false,
    note: "A filesystem inventory is not evidence that migrations were applied to the current database.",
  },
}, null, 2));
if (!inventoryComplete) {
  console.error("Migration source inventory is incomplete or changed; reconcile the Drizzle journal and standalone SQL manifest.");
  process.exitCode = 1;
}