import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { hasDnsApiDatabaseConfiguration, pool, schema } from "./db/pool.js";
import { ensureDnsApiSchemaReady } from "./db/schema.js";
import tenantsRoutes from "./routes/tenants.js";
import zonesRoutes from "./routes/zones.js";
import recordsRoutes from "./routes/records.js";
const API_TOKEN = process.env.DNS_API_TOKEN || "";
const READY_TABLES = ["tenants", "zones", "records", "audit_log"];
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
/**
 * Resolve the interface address for the internal DNS API service.
 * Private sidecar listeners bind to 127.0.0.1 by default; binding to a
 * wildcard or non-loopback interface requires explicit DNS_API_ALLOW_PUBLIC_BIND=1.
 */
export function resolveDnsApiBindHost(env = process.env) {
    const allowPublic = env.DNS_API_ALLOW_PUBLIC_BIND === "1" ||
        env.DNS_API_ALLOW_PUBLIC_BIND?.toLowerCase() === "true";
    const rawHost = env.DNS_API_HOST?.trim();
    if (!rawHost) {
        return allowPublic ? "0.0.0.0" : "127.0.0.1";
    }
    const lower = rawHost.toLowerCase();
    if (LOOPBACK_HOSTS.has(lower)) {
        return lower === "localhost" ? "127.0.0.1" : rawHost;
    }
    return allowPublic ? rawHost : "127.0.0.1";
}
function tokenMatches(candidate, expected) {
    const actualBytes = Buffer.from(candidate);
    const expectedBytes = Buffer.from(expected);
    return actualBytes.length === expectedBytes.length &&
        timingSafeEqual(actualBytes, expectedBytes);
}
export async function dnsApiDatabaseReady() {
    if (!hasDnsApiDatabaseConfiguration())
        return false;
    const relations = READY_TABLES.map((table) => `${schema}.${table}`);
    const result = await pool.query("SELECT to_regclass($1) AS tenants, to_regclass($2) AS zones, " +
        "to_regclass($3) AS records, to_regclass($4) AS audit_log", relations);
    const row = result.rows[0];
    return Boolean(row && READY_TABLES.every((table) => row[table] !== null));
}
export function createDnsApiApp({ token = API_TOKEN, logger = process.env.NODE_ENV !== "test", } = {}) {
    if (Buffer.byteLength(token, "utf8") < 32) {
        throw new Error("DNS_API_TOKEN must contain at least 32 characters");
    }
    const app = Fastify({ logger });
    app.addHook("preHandler", async (request, reply) => {
        const route = request.routeOptions.url;
        if (route === "/health" || route === "/ready")
            return;
        const authorization = request.headers.authorization || "";
        const candidate = authorization.startsWith("Bearer ")
            ? authorization.slice("Bearer ".length)
            : "";
        if (!tokenMatches(candidate, token)) {
            return reply.code(401).send({ error: "unauthorized" });
        }
    });
    app.get("/health", async () => ({ ok: true, ts: new Date().toISOString() }));
    app.get("/status", async () => ({
        service: "dns-api",
        schema,
        managementAuthRequired: true,
    }));
    app.get("/ready", async (_request, reply) => {
        if (!hasDnsApiDatabaseConfiguration()) {
            return reply.code(503).send({ ok: false, reason: "database_not_configured" });
        }
        try {
            if (!await dnsApiDatabaseReady()) {
                return reply.code(503).send({ ok: false, reason: "schema_not_ready" });
            }
            return reply.send({ ok: true });
        }
        catch {
            return reply.code(503).send({ ok: false, reason: "database_unavailable" });
        }
    });
    app.register(tenantsRoutes, { prefix: "/tenants" });
    app.register(zonesRoutes, { prefix: "/zones" });
    app.register(recordsRoutes);
    return app;
}
export async function startDnsApi() {
    const app = createDnsApiApp();
    try {
        let ready = await dnsApiDatabaseReady();
        if (!ready && process.env.DNS_API_AUTO_MIGRATE === "1" && schema !== "public") {
            await ensureDnsApiSchemaReady({ pool, schema });
            ready = await dnsApiDatabaseReady();
        }
        if (!ready) {
            const err = new Error("DNS API schema is not ready; run npm run dns-api:migrate");
            err.code = "DNS_API_SCHEMA_NOT_READY";
            throw err;
        }
        const port = Number(process.env.DNS_API_PORT || process.env.PORT || 8080);
        if (!Number.isInteger(port) || port < 1 || port > 65_535) {
            throw new Error("DNS_API_PORT must be an integer from 1 to 65535");
        }
        await app.listen({
            port,
            host: resolveDnsApiBindHost(),
        });
        return app;
    }
    catch (error) {
        await app.close().catch(() => undefined);
        throw error;
    }
}
if (process.argv[1] &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const app = await startDnsApi();
        let stopping = false;
        const stop = async () => {
            if (stopping)
                return;
            stopping = true;
            await app.close().catch(() => undefined);
            await pool.end().catch(() => undefined);
        };
        process.once("SIGTERM", () => { void stop(); });
        process.once("SIGINT", () => { void stop(); });
    }
    catch (error) {
        const code = error?.code || "startup_failed";
        console.error(`[dns-api] startup failed (${String(code)}); database details omitted`);
        await pool.end().catch(() => undefined);
        process.exitCode = 1;
    }
}
//# sourceMappingURL=index.js.map