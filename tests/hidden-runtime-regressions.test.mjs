// Regressions that `npm run check` could not see: the affected files carried
// @ts-nocheck, or the call was hidden behind an `as any` cast.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";
import { build } from "esbuild";
import ts from "typescript";
import { findUndefinedNames, neutralizeNoCheck } from "../scripts/check-undefined-names.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = await mkdtemp(path.join(tmpdir(), "hidden-regressions-"));
after(() => rm(outputDir, { recursive: true, force: true }));

/** Bundle one source file, replacing the named imports with stub modules. */
async function load(entry, stubs = {}) {
  const outfile = path.join(
    outputDir,
    `${createHash("sha256").update(entry).digest("hex").slice(0, 12)}.mjs`,
  );
  const match = (specifier) =>
    Object.keys(stubs).find((key) => specifier === key || specifier.endsWith(`/${key}`));
  await build({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    logLevel: "silent",
    alias: { "@": path.join(root, "client/src"), "@shared": path.join(root, "shared") },
    plugins: [
      {
        name: "stubs",
        setup(ctx) {
          ctx.onResolve({ filter: /.*/ }, (args) => {
            if (args.kind === "entry-point") return;
            const key = match(args.path.replace(/\.js$/, ""));
            return key ? { path: key, namespace: "stub" } : undefined;
          });
          ctx.onLoad({ filter: /.*/, namespace: "stub" }, ({ path: key }) => ({
            contents: stubs[key],
            loader: "js",
          }));
        },
      },
    ],
  });
  return import(pathToFileURL(outfile).href);
}

const source = (file) => readFile(path.join(root, file), "utf8");

// ── Guard itself ────────────────────────────────────────────────────────────

test("the undefined-name guard sees through @ts-nocheck and keeps positions", () => {
  const text = "// @ts-nocheck\nexport const f = () => { use(later); let later = 1; return missing; };\nfunction use(_: unknown) {}\n";
  assert.equal(neutralizeNoCheck(text).length, text.length);
  const options = { noEmit: true, strict: true, noLib: false, target: ts.ScriptTarget.ES2022, types: [] };
  const host = ts.createCompilerHost(options, true);
  const read = host.readFile.bind(host);
  const exists = host.fileExists.bind(host);
  host.readFile = (name) => (name === "/virtual.ts" ? text : read(name));
  host.fileExists = (name) => name === "/virtual.ts" || exists(name);
  const { problems } = findUndefinedNames({ rootNames: ["/virtual.ts"], options, host });
  assert.deepEqual(problems.map((p) => p.code).sort(), [2304, 2448]);
  assert.ok(problems.every((p) => p.line === 2));
});

// ── Studio ──────────────────────────────────────────────────────────────────

test("studio undo and redo restore the value they recorded", async () => {
  const { createCommand, CommandHistory } = await load("client/src/lib/daw/CommandSystem.ts");
  const core = await source("client/src/lib/daw/DAWCore.ts");
  // createCommand hands the callback the recorded value, never a wrapper.
  const applied = [];
  const history = new CommandHistory();
  history.execute(createCommand("volume", { before: 1, after: 2 }, (v) => applied.push(v)));
  history.undo();
  history.redo();
  assert.deepEqual(applied, [2, 1, 2]);
  assert.doesNotMatch(core, /data\?\.(?:after|before|trackId)/);
});

test("the studio store adapter exposes every method and field the DAW uses", async () => {
  const daw = await source("client/src/components/studio/StudioOneDAW.tsx");
  const adapter = await source("client/src/stores/unifiedStoreAdapter.ts");
  const returned = adapter.slice(adapter.indexOf("  return {\n    tracks,"), adapter.indexOf("export function useLegacyStoreSync"));
  const used = new Set([...daw.matchAll(/\bstore\.(\w+)/g)].map((m) => m[1]));
  const missing = [...used].filter((name) => !new RegExp(`\\b${name}\\b`).test(returned));
  assert.deepEqual(missing, []);
  const transport = adapter.slice(adapter.indexOf("export interface UnifiedTransport {"), adapter.indexOf("export interface UnifiedStoreState"));
  const fields = new Set([...daw.matchAll(/\btransport\.(\w+)/g)].map((m) => m[1]));
  // `parsed.transport` and `snapshot.transport` are saved data, not the store.
  const live = [...fields].filter((name) => new RegExp(`(?<![.\\w])transport\\.${name}\\b`).test(daw));
  assert.deepEqual(live.filter((name) => !transport.includes(`${name}:`)), []);
});

// ── Payments and delivery ───────────────────────────────────────────────────

test("a held royalty payout is recorded and later collaborators are still paid", async () => {
  const splits = ["risky", "safe"].map((id) => ({
    id, userId: id, collaboratorId: id, collaboratorEmail: `${id}@example.test`,
    collaboratorName: id, percentage: 50, status: "active", stripeAccountId: `acct_${id}`, totalPaid: 0,
  }));
  globalThis.__royalty = { splits, transfers: [], inserts: [] };
  const table = (name) => `new Proxy({ __t: "${name}" }, { get: (t, k) => t[k] ?? k })`;
  const { royaltySplitsDispatcher } = await load("server/services/royaltySplitsDispatcher.ts", {
    "stripeClient": `export const getStripeSecretKey = () => "sk_test_x";
      export const createStripeClient = () => ({ transfers: { create: async (t) => { globalThis.__royalty.transfers.push(t.destination); return { id: "tr_1" }; } } });`,
    "db": `const rows = (t) => t.__t === "royaltySplits" ? globalThis.__royalty.splits : [];
      export const db = {
        select: () => ({ from: (t) => ({ where: async () => rows(t) }) }),
        insert: () => ({ values: async (v) => { globalThis.__royalty.inserts.push(v); } }),
        update: () => ({ set: () => ({ where: async () => {} }) }),
      };`,
    "@shared/schema": `export const royaltySplits = ${table("royaltySplits")}, splitPayments = ${table("splitPayments")}, royaltyTransactions = ${table("royaltyTransactions")};`,
    "drizzle-orm": "export const eq = () => {}, and = () => {}, inArray = () => {};",
    "logger": "export const logger = { info() {}, warn() {}, error() {}, debug() {} };",
    "notificationService": "export const notificationService = { send: async () => {} };",
    "suspiciousPayoutDetector": `export const checkPayoutRisk = async ({ collaboratorId }) =>
      collaboratorId === "risky" ? { risk: "high", score: 99, reason: "test" } : { risk: "low", score: 1, reason: "" };`,
  });
  const result = await royaltySplitsDispatcher.dispatch({ beatId: "b", orderId: "o", grossAmountCents: 10_000 });
  assert.deepEqual(result.splits.map((s) => s.status), ["failed", "transferred"]);
  assert.match(result.splits[0].error, /^HELD/);
  assert.deepEqual(globalThis.__royalty.transfers, ["acct_safe"]);
});

test("a delivery failure handler can read whether a guest receipt is outstanding", async () => {
  const service = await source("server/services/marketplaceService.ts");
  const method = service.slice(service.indexOf("  async _deliverSaleNotifications("));
  const declaration = method.indexOf("let guestReceiptFailure = false;");
  assert.ok(declaration > 0 && declaration < method.indexOf("    try {"));
});

// ── Permissions ─────────────────────────────────────────────────────────────

test("workspace permissions survive storage and unreadable data denies access", async () => {
  const p = await load("server/services/workspacePermissions.ts");
  const permissions = [
    { resource: "catalog", actions: ["create", "read"] },
    { resource: "billing", actions: [] },
  ];
  const stored = p.encodePermissions(permissions);
  assert.deepEqual(stored, ["catalog:create", "catalog:read"]);
  assert.deepEqual(p.decodePermissions(stored), [permissions[0]]);
  for (const bad of [null, "catalog:create", ["[object Object]"], ["catalog:own"], ["root:read"], ["a:b:c"], [{}]]) {
    assert.deepEqual(p.decodePermissions(bad), []);
  }
  assert.equal(p.hasUnreadablePermissions(["[object Object]"]), true);
  assert.equal(p.hasUnreadablePermissions([]), false);
});

test("old default roles recover, custom roles do not, and updates cannot move a role", async () => {
  globalThis.__role = { id: "r", workspaceId: "w1", name: "Editors", permissions: ["social:read"], isDefault: false, description: null, priority: 10 };
  const rbac = await load("server/services/rbacService.ts", {
    "db": `export const db = {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [globalThis.__role] }) }) }),
      update: () => ({ set: (v) => { globalThis.__set = v; return { where: () => ({ returning: async () => [{ ...globalThis.__role, ...v }] }) }; } }),
    };`,
    "@shared/schema": "export const workspaceRoles = {}, workspaceMembers = {}, workspaces = {};",
    "drizzle-orm": "export const eq = () => {}, and = () => {}, desc = () => {}, sql = () => {};",
    "logger": "export const logger = { info() {}, warn() {} };",
  });
  const legacy = { ...globalThis.__role, name: "Owner", permissions: ["[object Object]"], priority: null };
  const owner = rbac.toRoleView(legacy);
  assert.equal(owner.isSystem, true);
  assert.ok(owner.permissions.some((x) => x.resource === "catalog" && x.actions.includes("create")));
  assert.deepEqual(rbac.toRoleView({ ...legacy, name: "Custom" }).permissions, []);

  const updated = await rbac.rbacService.updateRole("r", { name: "New", workspaceId: "w2", isDefault: true });
  assert.equal(updated.success, true);
  assert.deepEqual(Object.keys(globalThis.__set).sort(), ["description", "name", "permissions", "priority"]);
  assert.deepEqual(globalThis.__set.permissions, ["social:read"]);
});

test("promotional tools only act on releases the caller owns", async () => {
  const promo = await source("server/services/promotionalToolsService.ts");
  assert.doesNotMatch(promo, /where: eq\(releases\.id, releaseId\)/);
  assert.equal(promo.match(/eq\(releases\.userId, userId\)/g).length, 3);
  const scheduler = await source("server/services/releaseScheduler.ts");
  const method = scheduler.slice(scheduler.indexOf("async createPreSaveCampaign("), scheduler.indexOf("async getCountdown("));
  assert.match(method, /eq\(releases\.userId, request\.userId\)/);
});

// ── Promo cards ─────────────────────────────────────────────────────────────

test("promo card text is escaped, colours are validated and long titles stay inside", async () => {
  const card = await load("server/services/promoCardSvg.ts");
  for (const [width, height] of [[1080, 1080], [1080, 1920], [1500, 500], [1200, 675]]) {
    const svg = card.buildPromoCardSvg(
      {
        width, height, artistName: "A & <B>", trackTitle: "Very Long Title ".repeat(12),
        customText: '"]]><script>alert(1)</script>\u0000', releaseDate: "1/1/2027",
        backgroundColor: '"/><script>', textColor: "#fff", accentColor: "#4ecdc4",
      },
      { hasArtwork: false },
    );
    assert.doesNotMatch(svg, /<script|\u0000|NaN|undefined/);
    assert.match(svg, /fill="#1a1a2e"/);
    const baselines = [...svg.matchAll(/<text x="[\d.]+" y="([\d.]+)"/g)].map((m) => Number(m[1]));
    assert.ok(Math.max(...baselines) <= height, `${width}x${height}`);
    const box = card.promoCardArtworkBox(width, height);
    assert.ok(box.left >= 0 && box.left + box.size <= width && box.top + box.size <= height);
  }
});

// ── Database contract ───────────────────────────────────────────────────────

test("every storage method called by live auto-posting code exists", async () => {
  const storage = await source("server/storage.ts");
  for (const file of ["autoPostGenerator.ts", "autoPostingService.ts", "personalizationService.ts"]) {
    const text = await source(`server/services/${file}`);
    for (const [, name] of text.matchAll(/(?:\bstorage|\(storage as any\))\??\.(\w+)\(/g)) {
      assert.match(storage, new RegExp(`^  async ${name}\\(`, "m"), `${file} calls storage.${name}`);
    }
  }
});

test("the certificate settings table is declared and migrated", async () => {
  const schema = await source("shared/schema.ts");
  assert.match(schema, /pgTable\("platform_settings", \{\s*key: text\("key"\)\.primaryKey\(\)/);
  const migration = await source("migrations/0105_platform_settings_key_value.sql");
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS platform_settings_key_unique/);
  assert.doesNotMatch(migration, /\b(?:DROP|DELETE|TRUNCATE)\b/i);
});

// ── MaxCore ─────────────────────────────────────────────────────────────────

test("live learning imports the architecture it records for public content", async () => {
  const text = await source("external/maxcore/artifacts/ai-training-server/ai_model/training/live_learning.py");
  assert.match(text, /^from ai_model\.training\.public_curriculum import .*\bPEAK_ARCHITECTURE\b/m);
  const proxy = await source("server/services/diffusion/api_server_v4.py");
  assert.match(proxy, /^from fastapi import .*\bRequest\b/m);
});
