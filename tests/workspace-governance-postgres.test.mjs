// Runs the real SSO, SCIM, approval, royalty-import, anomaly and insight code
// against a private PostgreSQL built from migration 0107. The identity provider,
// DNS and notifications are in-process fakes; token signatures are real.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after, before, beforeEach } from "node:test";
import { build } from "esbuild";
import { startDisposablePostgres } from "./payment-processing/helpers-database-postgres.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let database, scratch, app, pool;
process.env.SOCIAL_CREDENTIAL_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");

before(async () => {
  database = await startDisposablePostgres();
  pool = globalThis.__governancePool = database.pool;
  // The shapes these tables had before 0107.
  await pool.query(`
    CREATE TABLE users (id varchar PRIMARY KEY, email text UNIQUE NOT NULL, role text DEFAULT 'user', first_name text);
    CREATE TABLE workspaces (id varchar PRIMARY KEY, owner_id varchar NOT NULL);
    CREATE TABLE workspace_members (id varchar PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id varchar NOT NULL, user_id varchar NOT NULL, role text DEFAULT 'member', role_id varchar, status text DEFAULT 'active');
    CREATE TABLE workspace_roles (id varchar PRIMARY KEY, workspace_id varchar NOT NULL);
    CREATE TABLE workspace_audit_log (id varchar PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id varchar NOT NULL, user_id varchar NOT NULL, action text NOT NULL, resource_type text, resource_id varchar, new_values jsonb, created_at timestamp DEFAULT now());
    CREATE TABLE sso_configs (id varchar PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id varchar NOT NULL, provider text NOT NULL, entity_id text, sso_url text, certificate_fingerprint text, oidc_client_id text, oidc_issuer text, is_active boolean DEFAULT false, metadata jsonb, created_at timestamp DEFAULT now());
    CREATE TABLE approval_workflows (id varchar PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id varchar NOT NULL, name text NOT NULL, resource_type text NOT NULL, steps jsonb, is_active boolean DEFAULT true, created_at timestamp DEFAULT now());
    CREATE TABLE approval_requests (id varchar PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id varchar NOT NULL, requester_id varchar NOT NULL, approver_id varchar, resource_type text NOT NULL, resource_id varchar NOT NULL, status text DEFAULT 'pending', notes text, approved_at timestamp, rejected_at timestamp, created_at timestamp DEFAULT now());
    CREATE TABLE approval_steps (id varchar PRIMARY KEY DEFAULT gen_random_uuid(), request_id varchar NOT NULL, step_order integer DEFAULT 1, approver_id varchar NOT NULL, status text DEFAULT 'pending', comment text, action_taken_at timestamp, created_at timestamp DEFAULT now());
    CREATE TABLE posts (id varchar PRIMARY KEY DEFAULT gen_random_uuid(), user_id varchar NOT NULL, platform text NOT NULL, status text, scheduled_at timestamp, published_at timestamp);
    CREATE TABLE analytics (id varchar PRIMARY KEY DEFAULT gen_random_uuid(), user_id varchar NOT NULL, date timestamp NOT NULL, streams integer, revenue real, total_listeners integer, metadata jsonb);
  `);
  const migration = await readFile(path.join(root, "migrations/0107_workspace_identity_approvals_imports.sql"), "utf8");
  await pool.query(migration);
  await pool.query(migration); // applying it again must change nothing
  await pool.query(await readFile(path.join(root, "migrations/0022_integrations_distribution_submissions.sql"), "utf8"));

  scratch = await mkdtemp(path.join(tmpdir(), "governance-"));
  await symlink(path.join(root, "node_modules"), path.join(scratch, "node_modules"), "dir");
  const stubs = {
    db: "export const pool = globalThis.__governancePool;",
    logger: "const f=()=>{};export const logger={info:f,warn:f,error:f,debug:f};",
    notificationService: "export const notificationService={send:async()=>{}};",
    safeUrlFetch: "export const assertPublicHttpUrl=u=>new URL(u);export const safeRequestJson=async()=>{throw Error('network')};",
  };
  const outfile = path.join(scratch, "bundle.mjs");
  await build({
    stdin: { resolveDir: root, loader: "ts", contents: [
      ["SSOService", "ssoService"], ["ScimService", "scimService"], ["ApprovalWorkflowService", "approvalWorkflowService"],
      ["RoyaltiesCSVImportService, parseAmount, parsePeriod", "royaltiesCSVImportService"],
      ["AnalyticsAnomalyService, detectLatest", "analyticsAnomalyService"],
      ["analyzePerformance", "performanceInsights"], ["checkBulkPosts, summarizeBatch", "bulkPostValidation"],
      ["submitDistributionOnce", "distributionSubmissionRepository"],
    ].map(([names, file]) => `export { ${names} } from "./server/services/${file}.ts";`).join("\n") },
    outfile, bundle: true, format: "esm", platform: "node", packages: "external", logLevel: "silent",
    plugins: [{ name: "stubs", setup(ctx) {
      ctx.onResolve({ filter: /^\./ }, (args) => {
        const name = path.basename(args.path).replace(/\.js$/, "");
        if (Object.hasOwn(stubs, name)) return { path: name, namespace: "stub" };
        if (/^(storageService|queueService)$/.test(name)) return { path: args.path, external: true };
      });
      ctx.onLoad({ filter: /.*/, namespace: "stub" }, ({ path: name }) => ({ contents: stubs[name], loader: "js" }));
    } }],
  });
  app = await import(pathToFileURL(outfile).href);
});
after(async () => {
  await database?.stop();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});
beforeEach(async () => {
  await pool.query(`TRUNCATE users, workspaces, workspace_members, workspace_roles, workspace_audit_log, sso_configs,
    workspace_scim_users, approval_workflows, approval_requests, approval_steps, posts, analytics, royalty_imports, integration_distribution_submissions CASCADE`);
  await pool.query(`
    INSERT INTO users (id, email, role) VALUES ('owner','owner@acme.com','user'),('ann','ann@acme.com','user'),('bob','bob@acme.com','user'),
      ('eve','eve@other.com','user'),('root','root@acme.com','admin');
    INSERT INTO workspaces VALUES ('w1','owner'),('w2','eve');
    INSERT INTO workspace_roles VALUES ('finance','w1'),('foreign','w2');
    INSERT INTO workspace_members (workspace_id,user_id,role,role_id) VALUES ('w1','owner','admin',NULL),('w1','ann','member',NULL),('w1','bob','member','finance'),('w2','eve','admin',NULL);`);
});
const one = async (text, values) => (await pool.query(text, values)).rows[0];

// ── Single sign-on ──────────────────────────────────────────────────────────
const issuer = "https://idp.acme.com";
const signer = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const stranger = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
function sign(claims, { key = signer.privateKey, header = { alg: "RS256", kid: "k1" } } = {}) {
  const body = `${b64(header)}.${b64(claims)}`;
  return `${body}.${crypto.sign("RSA-SHA256", Buffer.from(body), key).toString("base64url")}`;
}
async function sso({ email = "ann@acme.com", token = {}, signing, autoJoin = true, verify = true } = {}) {
  const records = {};
  let pending, sent;
  const request = async (url, form) => {
    if (url.endsWith("/openid-configuration"))
      return { status: 200, body: { issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/keys` } };
    if (url.endsWith("/keys")) return { status: 200, body: { keys: [{ ...signer.publicKey.export({ format: "jwk" }), kid: "k1", use: "sig" }] } };
    sent = form;
    const now = Math.floor(Date.now() / 1000);
    return { status: 200, body: { id_token: sign({ iss: issuer, aud: "client", sub: "s", email, nonce: pending.nonce, iat: now, exp: now + 300, ...token }, signing) } };
  };
  const service = new app.SSOService(pool, request, async (name) => records[name] ?? Promise.reject(Object.assign(new Error(), { code: "ENOTFOUND" })));
  const config = await service.configure("w1", { issuer, clientId: "client", clientSecret: "s3cret", autoJoin }, "owner");
  records["_maxbooster-sso.acme.com"] = [[config.domainVerification.value]];
  if (verify) { await service.verifyDomain("w1", "acme.com", "owner"); await service.setActive("w1", true, "owner"); }
  return { service, config, sent: () => sent, async signIn(change = {}) {
    ({ pending } = await service.beginSignIn("w1", "https://app/cb"));
    return service.completeSignIn(pending, { state: pending.state, code: "c", ...change }, "https://app/cb");
  } };
}

test("a member signs in with PKCE, and secrets stay out of the API and database", async () => {
  const flow = await sso();
  assert.deepEqual(await flow.signIn(), { userId: "ann", joined: false });
  assert.equal(flow.sent().client_secret, "s3cret");
  assert.ok(flow.sent().code_verifier.length >= 43);
  assert.ok(!JSON.stringify(await flow.service.getConfig("w1")).includes("s3cret"));
  assert.ok(!JSON.stringify(await one("SELECT metadata FROM sso_configs")).includes("s3cret"));
});

test("single sign-on cannot be switched on before a domain is proven", async () => {
  const { service } = await sso({ verify: false });
  await assert.rejects(service.setActive("w1", true, "owner"), /Verify at least one/);
  await assert.rejects(service.verifyDomain("w1", "gmail.com", "owner"), /Add a TXT record/);
  await assert.rejects(service.beginSignIn("w1", "https://app/cb"), /not enabled/);
});

test("a workspace's provider cannot open accounts outside its domain, or an administrator's", async () => {
  await assert.rejects((await sso({ email: "eve@other.com" })).signIn(), /domain_not_allowed/);
  await assert.rejects((await sso({ email: "root@acme.com" })).signIn(), /not_available_for_this_account/);
  await assert.rejects((await sso({ email: "new@acme.com" })).signIn(), /account_required/);
  assert.equal((await one("SELECT count(*)::int AS n FROM users")).n, 5);
});

test("forged, replayed and expired tokens are refused", async () => {
  const now = Math.floor(Date.now() / 1000);
  for (const [options, reason] of [
    [{ signing: { key: stranger.privateKey } }, /signature/],
    [{ signing: { header: { alg: "none" } } }, /algorithm/],
    [{ signing: { header: { alg: "HS256", kid: "k1" } } }, /algorithm/],
    [{ token: { aud: "someone-else" } }, /audience/],
    [{ token: { aud: ["client", "x"] } }, /another application/],
    [{ token: { iss: "https://evil.example" } }, /issuer/],
    [{ token: { nonce: "old" } }, /nonce/],
    [{ token: { exp: now - 3600 } }, /expired/],
    [{ token: { email_verified: false } }, /not verified/],
  ]) await assert.rejects((await sso(options)).signIn(), reason);
  await assert.rejects((await sso()).signIn({ state: "x".repeat(43) }), /invalid_state/);
});

test("joining follows the workspace setting, and a removed member stays out", async () => {
  await pool.query("DELETE FROM workspace_members WHERE user_id = 'ann'");
  await assert.rejects((await sso({ autoJoin: false })).signIn(), /not_a_member/);
  assert.deepEqual(await (await sso()).signIn(), { userId: "ann", joined: true });
  await pool.query("UPDATE workspace_members SET status = 'inactive' WHERE user_id = 'ann'");
  await assert.rejects((await sso()).signIn(), /not_a_member/);
});

test("changing the provider turns sign-on off until it is enabled again", async () => {
  const { service } = await sso();
  const changed = await service.configure("w1", { issuer, clientId: "other" }, "owner");
  assert.equal(changed.isActive, false);
  assert.equal(changed.hasClientSecret, false, "the old client's secret is not reused");
});

// ── SCIM ────────────────────────────────────────────────────────────────────
test("SCIM controls membership but never accounts, and its token is stored hashed", async () => {
  const { service } = await sso();
  const token = await service.issueScimToken("w1", "owner");
  assert.deepEqual(await service.authenticateScim("w1", token), ["acme.com"]);
  assert.equal(await service.authenticateScim("w2", token), null);
  assert.notEqual((await one("SELECT scim_token_hash AS h FROM sso_configs")).h, token);
  await service.issueScimToken("w1", "owner");
  assert.equal(await service.authenticateScim("w1", token), null, "rotation ends the old token");

  const scim = new app.ScimService(), domains = ["acme.com"];
  await pool.query("DELETE FROM workspace_members WHERE user_id = 'ann'");
  const created = await scim.create("w1", domains, { userName: "Ann@Acme.com", name: { givenName: "Ann" }, active: true });
  const status = () => one("SELECT status FROM workspace_members WHERE user_id = 'ann' AND workspace_id = 'w1'");
  assert.equal((await status()).status, "active");
  await assert.rejects(scim.create("w1", domains, { userName: "ann@acme.com" }), { status: 409 });
  await assert.rejects(scim.create("w1", domains, { userName: "eve@other.com" }), /verified domain/);
  await assert.rejects(scim.get("w2", created.id), { status: 404 });

  await scim.patch("w1", created.id, { Operations: [{ op: "Replace", path: "active", value: "False" }] });
  assert.equal((await status()).status, "inactive");
  await assert.rejects((await sso()).signIn(), /access_removed/);
  await assert.rejects(scim.patch("w1", created.id, { Operations: [{ op: "replace", value: { userName: "root@acme.com" } }] }), /cannot change/);
  const listed = await scim.list("w1", 'userName eq "ANN@acme.com"', 1, 10);
  assert.deepEqual([listed.totalResults, listed.Resources[0].active], [1, false]);

  const owner = await scim.create("w1", domains, { userName: "owner@acme.com" });
  await scim.remove("w1", owner.id);
  assert.equal((await one("SELECT status FROM workspace_members WHERE user_id = 'owner'")).status, "active");
  await scim.create("w1", domains, { userName: "new@acme.com" });
  assert.equal((await one("SELECT count(*)::int AS n FROM users")).n, 5, "no account is created");
});

// ── Approvals ───────────────────────────────────────────────────────────────
const step = (approverType, extra = {}) => ({ name: approverType, approverType, required: true, ...extra });
function approvals() {
  const sent = [];
  const service = new app.ApprovalWorkflowService(pool, undefined, async (n) => { sent.push(n); });
  return { service, sent };
}

test("a two-step request needs the right people in the right order", async () => {
  const { service, sent } = approvals();
  await service.createWorkflow("w1", { name: "Payout", trigger: "payout", steps: [step("role", { approverRoleId: "finance" }), step("any_admin")] }, "owner");
  const request = await service.submit("w1", "ann", { trigger: "payout", resourceId: "p1" });
  assert.deepEqual(sent.map((n) => n.userId), ["bob"]);
  await assert.rejects(service.submit("w1", "ann", { trigger: "payout", resourceId: "p1" }), { status: 409 });
  await assert.rejects(service.decide("w1", request.id, "ann", "approved"), { status: 403 });
  await assert.rejects(service.decide("w1", request.id, "owner", "approved"), { status: 403 });
  await assert.rejects(service.decide("w2", request.id, "eve", "approved"), { status: 404 });
  assert.equal((await service.listOpen("w1", "bob"))[0].canDecide, true);
  assert.equal((await service.listOpen("w1", "ann"))[0].canDecide, false);
  assert.equal((await service.decide("w1", request.id, "bob", "approved")).status, "in_progress");
  await assert.rejects(service.decide("w1", request.id, "bob", "approved"), { status: 403 });
  assert.equal((await service.decide("w1", request.id, "owner", "approved", "ok")).status, "approved");
  assert.equal(sent.at(-1).userId, "ann");
  await assert.rejects(service.decide("w1", request.id, "owner", "rejected"), { status: 409 });
  assert.deepEqual((await service.getWithSteps("w1", request.id)).steps.map((s) => s.decidedBy), ["bob", "owner"]);
});

test("two approvers acting at once decide a step only once", async () => {
  const { service } = approvals();
  await pool.query("UPDATE workspace_members SET role = 'admin' WHERE user_id = 'bob'");
  await service.createWorkflow("w1", { name: "R", trigger: "release", steps: [step("any_admin")] }, "owner");
  const request = await service.submit("w1", "ann", { trigger: "release", resourceId: "r1" });
  const results = await Promise.allSettled([service.decide("w1", request.id, "owner", "approved"), service.decide("w1", request.id, "bob", "rejected")]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
});

test("workflows only accept this workspace's people and roles, and open ones cannot be deleted", async () => {
  const { service } = approvals();
  const make = (steps) => service.createWorkflow("w1", { name: "X", trigger: "release", steps }, "owner");
  await assert.rejects(make([step("user", { approverId: "eve" })]), /active member/);
  await assert.rejects(make([step("role", { approverRoleId: "foreign" })]), /does not have/);
  await assert.rejects(make([step("any_admin", { required: false })]), /must be required/);
  const workflow = await make([step("user", { approverId: "bob" })]);
  await assert.rejects(service.updateWorkflow("w2", workflow.id, { name: "taken" }, "eve"), { status: 404 });
  const request = await service.submit("w1", "ann", { trigger: "release", resourceId: "r1" });
  await assert.rejects(service.deleteWorkflow("w1", workflow.id, "owner"), { status: 409 });
  await service.decide("w1", request.id, "bob", "rejected");
  await service.deleteWorkflow("w1", workflow.id, "owner");
  assert.equal(await service.submit("w1", "ann", { trigger: "contract", resourceId: "c1" }), null);
});

test("an overdue request goes to the named person, who can then decide it", async () => {
  const { service, sent } = approvals();
  await service.createWorkflow("w1", { name: "R", trigger: "release", steps: [step("user", { approverId: "bob" })],
    escalationPolicy: { enabled: true, timeoutHours: 1, escalateTo: "owner" } }, "owner");
  const request = await service.submit("w1", "ann", { trigger: "release", resourceId: "r1" });
  assert.equal(await service.escalateOverdue(), 0);
  await pool.query("UPDATE approval_requests SET due_at = now() - interval '1 hour'");
  assert.equal(await service.escalateOverdue(), 1);
  assert.equal(await service.escalateOverdue(), 0);
  assert.equal(sent.at(-1).userId, "owner");
  assert.equal((await service.decide("w1", request.id, "owner", "approved")).status, "approved");
});

// ── Royalty imports ─────────────────────────────────────────────────────────
const statement = Buffer.from(`Store Name,Sale Month,Earnings (USD),Track Title,ISRC,Quantity,Country
Spotify,2026-01,"1,234.567891",Song A,US-ABC-26-00001,1000,US
Apple Music,2026-01,(4.50),"Song, B",,-3,GB
Tidal,01/02/2026,5.00,Song C,,1,US
Deezer,2026-02,lots,Song D,,1,FR
`);

test("a statement imports its clear rows, explains the rest, and never becomes payable", async () => {
  const service = new app.RoyaltiesCSVImportService();
  const preview = await service.preview(statement, "ann");
  assert.deepEqual([preview.totalRows, preview.validRows, preview.rejectedRows], [4, 2, 2]);
  assert.match(preview.errors[0].errors[0], /01\/02\/2026/, "an ambiguous date is not guessed");
  const { id } = await one(`INSERT INTO royalty_imports (user_id, filename, file_hash, mapping) VALUES ('ann','s.csv',$1,$2) RETURNING id`,
    [crypto.createHash("sha256").update(statement).digest("hex"), JSON.stringify(preview.mapping)]);
  for (let run = 0; run < 2; run++)
    assert.deepEqual(await service.store(id, "ann", statement), { imported: 2, rejected: 2, total: 4 });
  const { rows } = await pool.query("SELECT source, amount::text, isrc, units, title FROM royalty_import_rows ORDER BY row_number");
  assert.deepEqual(rows[0], { source: "Spotify", amount: "1234.567891", isrc: "USABC2600001", units: "1000", title: "Song A" });
  assert.deepEqual([rows[1].amount, rows[1].units], ["-4.500000", "-3"]);
  assert.equal(rows.length, 2, "a retried job does not count money twice");
  await assert.rejects(service.store(id, "bob", statement), { status: 404 });
  assert.deepEqual(await service.summary("bob"), []);
  await assert.rejects(service.start(statement, "again.csv", "ann"), { status: 409 });
  await assert.rejects(service.remove(id, "bob"), { status: 404 });
  await service.remove(id, "ann");
  assert.equal((await one("SELECT count(*)::int AS n FROM royalty_import_rows")).n, 0);
});

test("money and dates that could be misread are refused", () => {
  assert.deepEqual(["12", "$1,000.5", "(3)", "-0.0000019"].map(app.parseAmount), ["12.000000", "1000.500000", "-3.000000", "-0.000001"]);
  for (const value of ["1.234,56", "1,23", "", "NaN", "1e9", "12,34,567"]) assert.equal(app.parseAmount(value), null, value);
  assert.deepEqual(["2026-01", "Jan 2026", "2024-02-29"].map(app.parsePeriod), ["2026-01-01", "2026-01-01", "2024-02-29"]);
  for (const value of ["2026-02-30", "03/04/2026", "2999-01", "soon"]) assert.equal(app.parsePeriod(value), null, value);
});

// ── Analytics ───────────────────────────────────────────────────────────────
const seed = (user, offset, streams, listeners = 0) => pool.query(
  "INSERT INTO analytics (user_id, date, streams, revenue, total_listeners) VALUES ($1, current_date - $2::int, $3, 0, $4)", [user, offset, streams, listeners]);

test("an unusual day is reported once, from recorded numbers only", async () => {
  for (let day = 8; day >= 2; day--) await seed("ann", day, 100 + (day % 2), 50);
  await seed("ann", 1, 900, 50);
  await seed("ann", 0, 1, 1); // today is incomplete and must not look like a drop
  const sent = [];
  const service = new app.AnalyticsAnomalyService(pool, async (n) => { sent.push(n); });
  assert.deepEqual(await service.usersToCheck(), ["ann"]);
  assert.deepEqual(await service.processAnomalyDetection({ userId: "ann", type: "anomaly-detection" }), { anomaliesFound: 1 });
  assert.deepEqual(await service.processAnomalyDetection({ userId: "ann", type: "anomaly-detection" }), { anomaliesFound: 0 });
  assert.equal(sent.length, 1);
  assert.match(sent[0].message, /^streams 900 against a 7-day average of 100 \(\+79\d%\)\.$/);
  assert.deepEqual(app.detectLatest([]), []);
});

test("insights compare periods only when both have enough days, and never forecast", async () => {
  await seed("ann", 1, 10);
  const thin = await app.analyzePerformance("ann", pool);
  assert.equal(thin.streams.changePercent, null);
  assert.match(thin.findings[0], /Not enough history/);
  for (let day = 2; day <= 56; day++) await seed("ann", day, day <= 28 ? 20 : 10);
  await pool.query(`INSERT INTO posts (user_id, platform, status, scheduled_at) VALUES ('ann','tiktok','failed',now()),('bob','tiktok','published',now())`);
  const full = await app.analyzePerformance("ann", pool);
  assert.ok(Math.abs(full.streams.changePercent - 96) < 5);
  assert.deepEqual(full.posts, [{ platform: "tiktok", published: 0, failed: 1 }]);
  assert.ok(!/predict|project|estimat|viral/i.test(JSON.stringify(full)));
});

// ── Bulk scheduling ─────────────────────────────────────────────────────────
test("bulk rows are checked one by one and progress comes from the posts themselves", () => {
  const now = Date.parse("2026-12-26T00:00:00Z");
  const { errors, warnings } = app.checkBulkPosts([
    { platform: "Twitter", content: "ok", scheduledAt: "2026-12-26T00:01:00Z" },
    { platform: "twitter", content: "x".repeat(281) },
    { platform: "constructor", content: " " },
    { platform: "tiktok", content: "a", scheduledAt: "2020-01-01" },
  ], now);
  assert.deepEqual(errors.map((e) => [e.index, e.field]), [[1, "content"], [2, "platform"], [2, "content"], [3, "scheduledAt"]]);
  assert.deepEqual(warnings.map((w) => w.index), [0]);
  assert.equal(app.summarizeBatch("processing", ["published", "failed"]).status, "completed");
  assert.equal(app.summarizeBatch("processing", ["published", "pending"]).status, "processing");
  assert.equal(app.summarizeBatch("cancelled", ["cancelled", "published"]).status, "cancelled");
});

test("a release sent for approval reaches the distributor only once approved", async () => {
  const approvals = new app.ApprovalWorkflowService(pool, undefined, async () => {});
  let sent = 0;
  const submit = (user, release) => app.submitDistributionOnce("toolost", user, release, { release }, async () => ({ id: ++sent }));
  const claims = async (release) =>
    (await pool.query("SELECT 1 FROM integration_distribution_submissions WHERE release_id = $1", [release])).rowCount;

  await submit("ann", "never-sent");
  assert.equal(sent, 1, "a release nobody sent for approval is unaffected");

  await approvals.createWorkflow("w1", { name: "Releases", trigger: "release",
    steps: [{ name: "Owner", approverType: "user", approverId: "owner", required: true }] }, "owner");
  const first = await approvals.submit("w1", "ann", { trigger: "release", resourceId: "r1" });
  await assert.rejects(submit("ann", "r1"), /Too Lost release blocked: .*waiting for workspace approval/);
  assert.equal(await claims("r1"), 0, "a blocked release leaves nothing to reconcile");

  await approvals.decide("w1", first.id, "owner", "rejected", "wrong artwork");
  await assert.rejects(submit("ann", "r1"), /waiting for workspace approval/);
  const second = await approvals.submit("w1", "ann", { trigger: "release", resourceId: "r1" });
  await approvals.decide("w1", second.id, "owner", "approved");
  await submit("ann", "r1");
  assert.equal(sent, 2);
  await submit("ann", "r1");
  assert.equal(sent, 2, "a repeat returns the stored receipt");

  await approvals.submit("w1", "bob", { trigger: "release", resourceId: "r2" });
  await submit("ann", "r2");
  assert.equal(sent, 3, "another member's request cannot hold up someone else's release");
  await pool.query("UPDATE workspace_members SET status = 'removed' WHERE user_id = 'bob'");
  await submit("bob", "r2");
  assert.equal(sent, 4, "a workspace the user left has no say");
});
