#!/usr/bin/env tsx
/**
 * Port-contract drift detector.
 *
 * The shell launcher (scripts/port-contract.sh), the Node runtime
 * (server/config/ports.ts), and the Replit workspace config (.replit) all
 * describe the same set of listeners independently. A future edit to any one
 * of them can silently drift out of sync with the others — e.g. a new
 * internal service picks a port another service already owns, or someone
 * adds a `.replit` port mapping that exposes an internal-only service on the
 * public HTTP port. This check catches that before a restart takes the app
 * down.
 *
 * It verifies, using the SAME env vars the app itself resolves ports from:
 *   1. Every internal service port is distinct (delegates to
 *      server/config/ports.ts, which throws on collision).
 *   2. The public app port (PORT) does not collide with any internal port.
 *   3. `.replit`'s [[ports]] table has exactly one external mapping:
 *      `runtimePorts.app` to Replit's public HTTP port (80).
 *   4. Every other port entry omits `externalPort`, keeping the listener
 *      private. This is stricter than checking only known app-side services:
 *      an unknown/system port must not become public by accident.
 *   5. `.replit`'s [[ports]] table itself has no duplicate `localPort` or
 *      duplicate `externalPort` entries.
 *
 * Exit codes:
 *   0 — contract holds
 *   1 — drift or invalid configuration detected (diagnostic printed to stderr)
 */

import { readFileSync, existsSync } from "fs";
import { resolve } from "path";

const REPLIT_DEFAULT_EXTERNAL_PORT = 80;

function fail(message: string): never {
  console.error(`[PortContract] FATAL: ${message}`);
  process.exit(1);
}

// ── 1 & 2. Internal + public port uniqueness ────────────────────────────────
// Importing server/config/ports.ts runs its own `assertUniquePorts` guard
// (throws on any collision, including invalid non-numeric values) using the
// real process.env, so we get that validation for free by importing it.
let runtimePorts: Record<string, number>;
let dnsNodeLocalHealthPort: number;
try {
  ({ runtimePorts, dnsNodeLocalHealthPort } = await import("../server/config/ports.js"));
} catch (err) {
  fail(
    `runtime port contract failed to load: ${
      err instanceof Error ? err.message : String(err)
    }`,
  );
}

console.log("[PortContract] ✅ all internal service ports are distinct");
console.log(
  `[PortContract]    ${Object.entries(runtimePorts)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ")}`,
);

// ── 3, 4 & 5. Cross-check against the selected runtime [[ports]] table ─────
const developmentMapping = resolve(process.cwd(), ".replit");
const productionMapping = resolve(process.cwd(), "dist/deployment/ports.replit");
// The packed image uses a dedicated production map because DNS binds to
// privileged port 53 there, while the unprivileged development workflow uses
// port 1053. Never let an included workspace config override the runtime mode.
const isDevelopment = process.env.MAXBOOSTER_DEV_PORTS === "1";
const replitPath = isDevelopment ? developmentMapping : productionMapping;
if (!existsSync(replitPath)) {
  fail(`${replitPath} does not exist; cannot verify the ${isDevelopment ? "development" : "production"} port mapping`);
}

const replitText = readFileSync(replitPath, "utf8");

// .replit's [[ports]] entries are simple two-key TOML tables:
//   [[ports]]
//   localPort = 5000
//   externalPort = 80
// Parse them without a full TOML parser by scanning line-by-line for
// `[[ports]]` blocks and extracting their integer keys.
interface PortMapping {
  localPort: number;
  externalPort?: number;
  exposeLocalhost?: boolean;
  line: number;
}

const mappings: PortMapping[] = [];
const lines = replitText.split("\n");
for (let i = 0; i < lines.length; i++) {
  if (lines[i].trim() !== "[[ports]]") continue;

  const blockLine = i + 1;
  let localPort: number | undefined;
  let externalPort: number | undefined;
  let exposeLocalhost: boolean | undefined;
  for (let j = i + 1; j < lines.length; j++) {
    const line = lines[j].trim();
    if (line.startsWith("[[ports]]")) {
      i = j - 1; // let outer loop re-check this line
      break;
    }
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("[") && !line.startsWith("[[ports]]")) break;

    const localMatch = line.match(/^localPort\s*=\s*(\d+)\s*(?:#.*)?$/);
    const externalMatch = line.match(/^externalPort\s*=\s*(\d+)\s*(?:#.*)?$/);
    const exposeMatch = line.match(/^exposeLocalhost\s*=\s*(true|false)\s*(?:#.*)?$/);
    if (line.startsWith("externalPort") && !externalMatch) fail(`Invalid externalPort at line ${j + 1}`);
    if (line.startsWith("exposeLocalhost") && !exposeMatch) fail(`Invalid exposeLocalhost at line ${j + 1}`);
    if (localMatch) localPort = Number(localMatch[1]);
    if (externalMatch) externalPort = Number(externalMatch[1]);
    if (exposeMatch) exposeLocalhost = exposeMatch[1] === "true";
  }

  if (localPort === undefined) {
    fail(
      `Port table block starting at line ${blockLine} is missing localPort`,
    );
  }
  mappings.push({ localPort, externalPort, exposeLocalhost, line: blockLine });
}

if (mappings.length === 0) {
  fail(`Port table has no [[ports]] entries; expected a mapping for the app port`);
}

if (process.env.PORT_CONTRACT_REQUIRE_ALL === "1") {
  const required = new Set(Object.values(runtimePorts));
  const allowed = new Set([...required, dnsNodeLocalHealthPort]);
  const configured = new Set(mappings.map((mapping) => mapping.localPort));
  const missing = [...required].filter((port) => !configured.has(port));
  const unexpected = [...configured].filter((port) => !allowed.has(port));
  if (missing.length || unexpected.length) {
    fail(
      `strict port contract mismatch; missing mappings: ${missing.join(", ") || "none"}; ` +
        `unexpected mappings: ${unexpected.join(", ") || "none"}`,
    );
  }
}

// 5a. No duplicate localPort entries.
const localOwners = new Map<number, number>();
for (const m of mappings) {
  const existingLine = localOwners.get(m.localPort);
  if (existingLine !== undefined) {
    fail(
      `Port table maps localPort ${m.localPort} more than once (line ${existingLine} and line ${m.line}); ` +
        "each local service must appear at most once in [[ports]]",
    );
  }
  localOwners.set(m.localPort, m.line);
}

// 5b. No duplicate externalPort entries.
const externalOwners = new Map<number, number>();
for (const m of mappings) {
  if (m.externalPort === undefined) continue;
  const existingLine = externalOwners.get(m.externalPort);
  if (existingLine !== undefined) {
    fail(
      `Port table maps externalPort ${m.externalPort} more than once (line ${existingLine} and line ${m.line}); ` +
        "two local ports cannot share one public external port",
    );
  }
  externalOwners.set(m.externalPort, m.line);
}

// 3 & 4. Every external mapping must be the app listener on port 80.
const unexpectedExternal = mappings.find(
  (m) =>
    m.externalPort !== undefined &&
    (m.localPort !== runtimePorts.app ||
      m.externalPort !== REPLIT_DEFAULT_EXTERNAL_PORT),
);
if (unexpectedExternal) {
  fail(
    `Port table exposes localPort ${unexpectedExternal.localPort} on externalPort ` +
      `${unexpectedExternal.externalPort} (line ${unexpectedExternal.line}); only ` +
      `localPort ${runtimePorts.app} on externalPort ${REPLIT_DEFAULT_EXTERNAL_PORT} is allowed. ` +
      "All other ports must omit externalPort.",
  );
}

const externalMappings = mappings.filter((m) => m.externalPort !== undefined);
if (externalMappings.length > 1) {
  fail(
    `Port table contains ${externalMappings.length} external port mappings; only the app listener ` +
      `(localPort ${runtimePorts.app} → externalPort ${REPLIT_DEFAULT_EXTERNAL_PORT}) may be public`,
  );
}

const publicMappings = mappings.filter(
  (m) => m.externalPort === REPLIT_DEFAULT_EXTERNAL_PORT,
);

if (publicMappings.length === 0) {
  fail(
    `Port table has no [[ports]] entry mapping to externalPort ${REPLIT_DEFAULT_EXTERNAL_PORT}; ` +
      `the app (localPort ${runtimePorts.app}) must be reachable on Replit's default public port`,
  );
}

if (publicMappings.length > 1) {
  fail(
    `Port table maps externalPort ${REPLIT_DEFAULT_EXTERNAL_PORT} from multiple local ports ` +
      `(${publicMappings.map((m) => `localPort ${m.localPort} at line ${m.line}`).join(", ")}); ` +
      "only the app listener may be exposed there",
  );
}

const [publicMapping] = publicMappings;
if (publicMapping.localPort !== runtimePorts.app) {
  fail(
    `Port table exposes localPort ${publicMapping.localPort} on the public default port ` +
      `${REPLIT_DEFAULT_EXTERNAL_PORT} (line ${publicMapping.line}), but the app listens on ` +
      `${runtimePorts.app} (PORT). The Replit public mapping must point at the app, not an ` +
      "internal service.",
  );
}

const internalPortSet = new Set(
  Object.entries(runtimePorts)
    .filter(([name]) => name !== "app")
    .map(([, port]) => port),
);
internalPortSet.add(dnsNodeLocalHealthPort);
// Redis/BullMQ is also an internal-only dependency even though it is selected
// by URL rather than server/config/ports.ts. Protect both its conventional
// local port and the effective configured loopback port from being moved to a
// different public externalPort.
internalPortSet.add(6379);
const nativeRedisUrl =
  process.env.REDIS_URL || process.env.NATIVE_REDIS_URL || "";
try {
  const redisUrl = new URL(nativeRedisUrl);
  const redisHost = redisUrl.hostname.toLowerCase();
  if (
    (redisUrl.protocol === "redis:" || redisUrl.protocol === "rediss:") &&
    ["127.0.0.1", "localhost", "::1"].includes(redisHost)
  ) {
    internalPortSet.add(Number(redisUrl.port || 6379));
  }
} catch {
  // URL validation belongs to the Redis client; a malformed URL cannot define
  // a trustworthy local port for this source-config check.
}
const leakedInternal = mappings.find(
  (m) =>
    m.externalPort !== undefined && internalPortSet.has(m.localPort),
);
if (leakedInternal) {
  fail(
    `Port table exposes internal-only localPort ${leakedInternal.localPort} on externalPort ` +
      `${leakedInternal.externalPort} (line ${leakedInternal.line}); internal services must ` +
      "remain private and omit externalPort",
  );
}
const discoverableInternal = mappings.find(
  (m) => internalPortSet.has(m.localPort) && m.exposeLocalhost === true,
);
if (discoverableInternal) {
  fail(`Port table enables exposeLocalhost for internal-only localPort ${discoverableInternal.localPort}; set exposeLocalhost = false`);
}

// 6. Authoritative DNS and DNS API sidecars must bind to loopback unless public bind is explicitly enabled.
const LOOPBACK_BIND_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const rawDnsBindHost = process.env.DNS_BIND_HOST?.trim();
const allowPublicDnsBind =
  process.env.DNS_ALLOW_PUBLIC_BIND === "1" ||
  process.env.DNS_ALLOW_PUBLIC_BIND?.toLowerCase() === "true";
if (
  rawDnsBindHost &&
  !LOOPBACK_BIND_HOSTS.has(rawDnsBindHost.toLowerCase()) &&
  !allowPublicDnsBind
) {
  fail(
    `DNS_BIND_HOST=${rawDnsBindHost} binds internal DNS authority (port ${runtimePorts.dnsAuthority}) ` +
      "outside loopback without DNS_ALLOW_PUBLIC_BIND=1; private sidecars must bind to 127.0.0.1 by default",
  );
}

const rawDnsApiHost = process.env.DNS_API_HOST?.trim();
const allowPublicDnsApiBind =
  process.env.DNS_API_ALLOW_PUBLIC_BIND === "1" ||
  process.env.DNS_API_ALLOW_PUBLIC_BIND?.toLowerCase() === "true";
if (
  rawDnsApiHost &&
  !LOOPBACK_BIND_HOSTS.has(rawDnsApiHost.toLowerCase()) &&
  !allowPublicDnsApiBind
) {
  fail(
    `DNS_API_HOST=${rawDnsApiHost} binds internal DNS API (port ${runtimePorts.dnsApi}) ` +
      "outside loopback without DNS_API_ALLOW_PUBLIC_BIND=1; private sidecars must bind to 127.0.0.1 by default",
  );
}

console.log(
  `[PortContract] ✅ port table exposes only the app listener ` +
    `(localPort ${publicMapping.localPort} → externalPort ${REPLIT_DEFAULT_EXTERNAL_PORT})`,
);
console.log(
  `[PortContract] ✅ port table has ${mappings.length} entries with no duplicate local/external ports; ` +
    `${mappings.filter((m) => m.externalPort === undefined).length} private`,
);
console.log("[PortContract] port contract OK");
