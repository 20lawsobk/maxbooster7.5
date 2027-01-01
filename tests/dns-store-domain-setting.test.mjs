/**
 * The built-in DNS system serves one store domain, and that domain is a
 * setting (STOREFRONT_SUBDOMAIN in the app, written "*.domain", with
 * BASE_DOMAIN behind it): the app, the TLS proxy, the zone seed and the deploy
 * script all take it from there. No domain is written into any of them, so
 * moving the stores to another domain is one setting and nothing is left
 * pointing at a domain the business may no longer manage.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

// Domains this project used before; neither may decide anything any more.
const FORMER = /max-booster\??\.com|maxboostermusic\.com/i;
const PARTS = ["server", "shared", "client/src", "tls-proxy/src", "tls-proxy/.env.example", "tls-proxy/package.json", "dns-node/src",
  "dns-os/services", "dns-os/db", "dns-os/infra", "dns-os/README.md", "deploy-gcp.sh", "scripts/download-geodb.sh"];
// Two tables still carry a column default from the former domain. Changing a
// default is a database update of its own; every insert names its nameservers.
const KEPT = { "shared/schema.ts": 4 };

function* files(entry) {
  const full = path.join(ROOT, entry);
  if (!fs.existsSync(full)) return;
  if (fs.statSync(full).isFile()) { yield entry; return; }
  for (const name of fs.readdirSync(full)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    yield* files(path.join(entry, name));
  }
}

test("no part of the DNS system names a domain of its own", () => {
  const found = {};
  for (const part of PARTS) for (const file of files(part)) {
    if (!/\.(?:ts|tsx|mjs|js|go|sql|sh|ya?ml|json|md|example)$/.test(file) || /package-lock\.json$/.test(file)) continue;
    const lines = read(file).split("\n").filter((line) => FORMER.test(line)).length;
    if (lines) found[file.replaceAll("\\", "/")] = lines;
  }
  assert.deepEqual(found, KEPT);
});

test("no machine address is built into the DNS system", () => {
  // Only "no address", this computer, public resolvers and the blocks set aside for examples and private networks.
  const harmless = /^(?:0\.0\.0\.0|127\.\d+\.\d+\.\d+|8\.8\.[48]\.[48]|1\.[01]\.[01]\.1|9\.9\.9\.9|203\.0\.113\.\d+|192\.0\.2\.\d+|198\.51\.100\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|100\.64\.\d+\.\d+|255\.255\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)$/;
  const found = {};
  for (const part of ["server/config", "server/routes/storefront.ts", "server/routes/storefrontDomains.ts", "server/routes/dnsManager.ts", "server/routes/dns.ts",
    "server/routes/domainRegistrar.ts", "server/modules/domains", "server/services/storefrontDnsService.ts", "server/services/dnsServer.ts", "server/services/geoDns.ts",
    "server/services/storeAddress.ts", "server/services/registrar", "server/services/domainRegistrarService.ts", "tls-proxy/src", "tls-proxy/deploy.sh", "tls-proxy/.env.example",
    "dns-node/src", "dns-os/db", "dns-os/infra", "deploy-gcp.sh", "scripts/download-geodb.sh"]) {
    for (const file of files(part)) {
      if (!/\.(?:ts|go|sql|sh|ya?ml|example)$/.test(file)) continue;
      const addresses = (read(file).match(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g) ?? []).filter((address) => !harmless.test(address));
      if (addresses.length) found[file.replaceAll("\\", "/")] = [...new Set(addresses)];
    }
  }
  assert.deepEqual(found, {});
  // The machine's address is one setting, read in one place.
  const address = read("server/config/appAddress.ts");
  assert.match(address, /export function platformAddress\(settings: Settings = process\.env\): string \| null/);
  assert.match(address, /read\(settings, "DNS_SERVER_IP"\)/);
  for (const file of ["server/services/storefrontDnsService.ts", "server/services/dnsServer.ts", "server/services/geoDns.ts", "server/routes/storefront.ts",
    "server/routes/storefrontDomains.ts", "server/routes/dnsManager.ts", "server/modules/domains/domain.controller.ts"]) {
    assert.doesNotMatch(read(file), /process\.env\.DNS_SERVER_IP/, file);
    assert.match(read(file), /platformAddress(?:OrNone)?\(\)/, file);
  }
  // A domain counts as pointing at the platform only when the platform has an address.
  assert.match(read("server/services/storefrontDnsService.ts"), /platformAddress\(\) !== null && aRecords\.includes\(DNS_SERVER_IP\)/);
  assert.match(read("server/routes/storefront.ts"), /PLATFORM_IP !== null && addresses\?\.includes\(PLATFORM_IP\)/);
  // The steps that send an artist's own domain to the machine are refused without it.
  const guarded = (file, route) => assert.ok(read(file).includes(`router.post("${route}", requirePlatformMachine,`), `${file} ${route}`);
  guarded("server/routes/storefrontDomains.ts", "/custom/request");
  guarded("server/routes/storefrontDomains.ts", "/storefront/:storefrontId/attach-domain");
  guarded("server/routes/dnsManager.ts", "/zones");
  guarded("server/routes/dnsManager.ts", "/zones/:zoneId/verify");
  guarded("server/routes/dnsManager.ts", "/zones/:zoneId/use-as-storefront");
  guarded("server/routes/dns.ts", "/provision-wildcard");
  guarded("server/routes/dns.ts", "/activate-persist-validation");
  guarded("server/routes/storefrontDomains.ts", "/platform/check");
  guarded("server/routes/storefrontDomains.ts", "/platform/claim");
  // One route claims both kinds of name. A name on the store domain is the
  // store's own address and needs only the store domain; any other domain is
  // refused without the address, and without a registry that registers it.
  const claim = read("server/routes/domainRegistrar.ts");
  const ownDomain = claim.slice(claim.indexOf("if (!platformAddress()) {", claim.indexOf('router.post("/claim", async')));
  assert.match(ownDomain, /^if \(!platformAddress\(\)\) \{\s+return res\.status\(503\)\.json\(\{ ok: false, error: DOMAIN_MACHINE_OFF, code: "PLATFORM_ADDRESS_OFF" \}\);/);
  assert.ok(ownDomain.indexOf("registrar.registerDomain(") > ownDomain.indexOf('code: "REGISTRATION_OFF"'));
  // The standalone nameserver is told the machine's address by the deploy script.
  assert.match(read("deploy-gcp.sh"), /Environment="DNS_SERVER_IP=\$\{GCP_IP\}"/);
  assert.match(read("tls-proxy/deploy.sh"), /GCP_IP is required/);
});

test("the app reads the store domain from STOREFRONT_SUBDOMAIN, then BASE_DOMAIN, and nowhere else", () => {
  const address = read("server/config/appAddress.ts");
  assert.match(address, /export function platformDomain\(settings: Settings = process\.env\): string \| null/);
  // One list says which settings, in which order; one function reads a value ("*.domain" or "domain").
  assert.match(address, /export const STORE_DOMAIN_SETTINGS = \["STOREFRONT_SUBDOMAIN", "BASE_DOMAIN"\] as const;/);
  assert.match(address, /for \(const setting of STORE_DOMAIN_SETTINGS\) \{\s+const domain = storeDomainIn\(read\(settings, setting\)\);\s+if \(domain\) return domain;/);
  // The launch script reads them the same way: same list, same rule for a value.
  const launch = read("scripts/launch/lib.mjs");
  assert.match(launch, /export const STORE_DOMAIN_SETTINGS = \["STOREFRONT_SUBDOMAIN", "BASE_DOMAIN"\];/);
  for (const piece of [String.raw`.replace(/^https?:\/\//, "").replace(/[./]+$/, "").replace(/^\*\./, "")`,
    String.raw`/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(name)`,
    String.raw`!/(?:^|\.)(?:replit\.(?:app|dev)|repl\.co|invalid)$/.test(name)`]) {
    assert.ok(address.includes(piece), `the app: ${piece}`);
    assert.ok(launch.includes(piece), `the launch script: ${piece}`);
  }
  // Nothing else in the app reads the new setting for itself.
  for (const file of files("server")) {
    if (file.replaceAll("\\", "/") === "server/config/appAddress.ts" || !/\.ts$/.test(file)) continue;
    assert.doesNotMatch(read(file), /process\.env\.STOREFRONT_SUBDOMAIN|read\(settings, "STOREFRONT_SUBDOMAIN"\)/, file);
  }
  // The services take it from there, not from a name of their own.
  for (const file of ["server/services/dnsServer.ts", "server/services/storefrontDnsService.ts", "server/routes/dnsManager.ts",
    "server/routes/storefrontDomains.ts", "server/modules/domains/domain.controller.ts", "server/nameserver.ts"]) {
    assert.match(read(file), /= platformZone\(\)/, file);
  }
  assert.match(read("server/services/domainRegistrarService.ts"), /export const PLATFORM_DOMAIN = platformZone\(\)/);
  // The shared validators are handed the domain by their caller.
  const validators = read("shared/domainValidation.ts");
  assert.doesNotMatch(validators, /export const PLATFORM_(?:DOMAIN|NS\d)/);
  assert.match(validators, /export function toPlatformFQDN\(handle: string, storeDomain: string\)/);
});

test("the TLS proxy serves the BASE_DOMAIN it is given and refuses to start without one", () => {
  const store = read("tls-proxy/src/certStore.ts");
  assert.doesNotMatch(store, /process\.env\.BASE_DOMAIN\s*\|\|/);
  assert.match(store, /export function storeDomain\(/);
  assert.match(store, /const BASE_DOMAIN = storeDomain\(\) \?\? "stores\.invalid"/);
  const start = read("tls-proxy/src/index.ts");
  assert.match(start, /BASE_DOMAIN is required/);
  assert.match(start, /requests would loop back through this proxy/);
  // A request with no Host is refused, not sent to a domain the proxy made up.
  assert.match(read("tls-proxy/src/sniProxy.ts"), /res\.writeHead\(400/);
});

test("the zone seed is named when it is run", () => {
  assert.equal(fs.existsSync(path.join(ROOT, "dns-os/db/migrations/003_max_booster_zone.sql")), false);
  const seed = read("dns-os/db/migrations/003_platform_zone.sql");
  const statements = seed.split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n");
  // The only names in it are built from the zone handed in.
  const names = new Set(statements.match(/\b[a-z0-9-]+\.(?:com|net|org|shop|app|io|example)\b/gi) ?? []);
  assert.deepEqual([...names], ["letsencrypt.org"]);
  assert.match(statements, /lower\(:'zone'\)/);
  assert.match(statements, /:'address'/);
  for (const needed of ["'SOA'", "'NS'", "'ns1'", "'ns2'", "'*'", "'CAA'", "_validation-persist", "'*.' || zone"]) assert.ok(statements.includes(needed), needed);
  // Run without a zone or an address it stops before writing anything.
  assert.ok(statements.indexOf("\\if :{?zone}") < statements.indexOf("BEGIN;"));
  assert.ok(statements.indexOf("\\if :{?address}") < statements.indexOf("BEGIN;"));
});

test("the deploy script needs the machine's address, the store domain and the app's own address, and refuses a loop", { skip: process.platform === "win32" }, () => {
  const script = read("deploy-gcp.sh");
  // No machine address is built in: only the example, "every interface" and a public resolver to check with.
  const addresses = new Set(script.match(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g) ?? []);
  assert.deepEqual([...addresses].sort(), ["0.0.0.0", "203.0.113.10", "8.8.8.8"]);
  assert.match(script, /-v zone="\$\{BASE_DOMAIN\}" -v address="\$\{GCP_IP\}"/);
  assert.match(script, /Environment="BASE_DOMAIN=\$\{BASE_DOMAIN\}"/);
  const go = (args, env) => spawnSync("bash", [path.join(ROOT, "deploy-gcp.sh"), ...args],
    { env: { PATH: process.env.PATH, ...env }, encoding: "utf8", timeout: 20_000 });
  const given = { DATABASE_URL: "postgresql://unused", MAIN_APP_URL: "https://app.example" };
  const noAddress = go([], { ...given, BASE_DOMAIN: "stores.example" });
  assert.equal(noAddress.status, 1);
  assert.match(noAddress.stdout, /public IPv4 address is required/);
  for (const domain of [undefined, "", "stores", "not a domain"]) {
    const noDomain = go(["203.0.113.10"], { ...given, ...(domain === undefined ? {} : { BASE_DOMAIN: domain }) });
    assert.equal(noDomain.status, 1, String(domain));
    assert.match(noDomain.stdout, /the store domain is required/);
  }
  // Where the app itself answers is asked for too: the DNS system has no host's address built in.
  for (const app of [undefined, "", "app.example", "http://app.example", "https://not a host"]) {
    const noApp = go(["203.0.113.10"], { DATABASE_URL: "postgresql://unused", BASE_DOMAIN: "stores.example", ...(app === undefined ? {} : { MAIN_APP_URL: app }) });
    assert.equal(noApp.status, 1, String(app));
    assert.match(noApp.stdout, /MAIN_APP_URL is required/, String(app));
  }
  assert.doesNotMatch(script.replace(/^#.*$/gm, ""), /replit/i);
  const loop = go(["203.0.113.10"], { ...given, BASE_DOMAIN: "Shop.Stores.Example", BACKEND_HOST: "app.shop.stores.example" });
  assert.equal(loop.status, 1);
  assert.match(loop.stdout, /is on the store domain/);
  // The store domain is read the way the app reads it: STOREFRONT_SUBDOMAIN ("*.domain") first, BASE_DOMAIN behind it.
  const pattern = go(["203.0.113.10"], { ...given, STOREFRONT_SUBDOMAIN: " *.Shop.Stores.Example ", BASE_DOMAIN: "other.example", BACKEND_HOST: "app.shop.stores.example" });
  assert.equal(pattern.status, 1);
  assert.match(pattern.stdout, /app\.shop\.stores\.example\) is on the store domain/);
  const behind = go(["203.0.113.10"], { ...given, STOREFRONT_SUBDOMAIN: "artist-store", BASE_DOMAIN: "stores.example", BACKEND_HOST: "app.stores.example" });
  assert.equal(behind.status, 1);
  assert.match(behind.stdout, /is on the store domain/);
  // The machine and the app know each other by one shared secret: the nameserver fetches its records with it and
  // the front door signs each visitor's store name with it. Without a real one the script does not start.
  for (const secret of [undefined, "", "short", "has spaces in it, which a service file would mangle!!"]) {
    const noSecret = go(["203.0.113.10"], { ...given, BASE_DOMAIN: "stores.example", ...(secret === undefined ? {} : { DNS_SYNC_SECRET: secret }) });
    assert.equal(noSecret.status, 1, String(secret));
    assert.match(noSecret.stdout, /DNS_SYNC_SECRET is required/, String(secret));
  }
  assert.equal(script.split('Environment="DNS_SYNC_SECRET=${DNS_SYNC_SECRET}"').length - 1, 2, "the nameserver and the front door both get the secret");
  // With nothing else named, the app's own host is where requests are passed on, and it may not be on the store domain either.
  const ownHost = go(["203.0.113.10"], { DATABASE_URL: "postgresql://unused", BASE_DOMAIN: "stores.example", MAIN_APP_URL: "https://app.stores.example" });
  assert.equal(ownHost.status, 1);
  assert.match(ownHost.stdout, /is on the store domain/);
});
