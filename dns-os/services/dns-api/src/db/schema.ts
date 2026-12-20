import type { Pool } from "pg";

const API_TABLES = ["tenants", "zones", "records", "audit_log"] as const;
const LOCK_KEY = [1_977_008_800, 5] as const;

const MIGRATION_001_INIT = `
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE IF NOT EXISTS tenants (
  id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  name       TEXT NOT NULL,
  api_key    TEXT NOT NULL UNIQUE DEFAULT gen_random_uuid()::text,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS zones (
  id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name       CITEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending','active','disabled')),
  serial     BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

CREATE INDEX IF NOT EXISTS idx_zones_tenant ON zones(tenant_id);
CREATE INDEX IF NOT EXISTS idx_zones_name   ON zones(name);

CREATE TABLE IF NOT EXISTS records (
  id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  zone_id    UUID NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
  name       CITEXT NOT NULL,
  type       TEXT NOT NULL,
  ttl        INTEGER NOT NULL DEFAULT 3600 CHECK (ttl >= 60 AND ttl <= 604800),
  priority   INTEGER,
  weight     INTEGER,
  port       INTEGER,
  data       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_records_zone_name_type
  ON records(zone_id, name, type);

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS zones_updated_at ON zones;
CREATE TRIGGER zones_updated_at   BEFORE UPDATE ON zones   FOR EACH ROW EXECUTE FUNCTION set_updated_at();
DROP TRIGGER IF EXISTS records_updated_at ON records;
CREATE TRIGGER records_updated_at BEFORE UPDATE ON records FOR EACH ROW EXECUTE FUNCTION set_updated_at();
`;

const MIGRATION_002_AUDIT = `
CREATE TABLE IF NOT EXISTS audit_log (
  id         BIGSERIAL PRIMARY KEY,
  tenant_id  UUID,
  zone_id    UUID,
  actor      TEXT,
  action     TEXT NOT NULL,
  payload    JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_tenant ON audit_log(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_zone   ON audit_log(zone_id,   created_at DESC);

CREATE OR REPLACE FUNCTION bump_zone_serial(p_zone_id UUID)
RETURNS BIGINT LANGUAGE plpgsql AS $$
DECLARE
  v_serial BIGINT;
BEGIN
  UPDATE zones
  SET serial = serial + 1, updated_at = now()
  WHERE id = p_zone_id
  RETURNING serial INTO v_serial;
  RETURN v_serial;
END;
$$;
`;

const ISOLATED_MIGRATIONS = [
  { version: "001_init", sql: MIGRATION_001_INIT },
  { version: "002_audit", sql: MIGRATION_002_AUDIT },
] as const;

function codedError(message: string, code: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

/**
 * Safely initializes the isolated DNS API schema (e.g. `dns_os`) when the
 * database has been bootstrapped without running `npm run dns-api:migrate`.
 * Mirrors `scripts/migrate-dns-api-schema.mjs`: uses an advisory lock, refuses
 * to touch `public` or unledgered objects, and applies 001_init + 002_audit
 * idempotently inside transactions.
 */
export async function ensureDnsApiSchemaReady({
  pool,
  schema,
}: {
  pool: Pool;
  schema: string;
}): Promise<void> {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema) || schema === "public") {
    throw codedError(
      "Auto-migration is restricted to a non-public isolated schema",
      "DNS_API_SCHEMA_INVALID",
    );
  }

  const client = await pool.connect();
  let lockHeld = false;
  try {
    const lock = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock($1, $2) AS acquired",
      [...LOCK_KEY],
    );
    if (!lock.rows[0]?.acquired) {
      throw codedError(
        "Another DNS OS migration holds the namespace lock",
        "DNS_API_MIGRATION_LOCKED",
      );
    }
    lockHeld = true;

    const catalog = await client.query<{ schema_name: string; relation_name: string }>(
      "SELECT n.nspname AS schema_name, c.relname AS relation_name " +
        "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace " +
        "WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p', 'v', 'm')",
      [["public", schema]],
    );
    const existingNames = new Set(
      catalog.rows.map((row) => `${row.schema_name}.${row.relation_name}`),
    );
    const publicConflicts = API_TABLES.filter((name) => existingNames.has(`public.${name}`));
    if (publicConflicts.length) {
      throw codedError(
        "Existing public DNS API tables were found; refusing to auto-migrate",
        "DNS_API_SCHEMA_CONFLICT",
      );
    }
    const hasLedger = existingNames.has(`${schema}.schema_migrations`);
    const existingDnsObjects = [...existingNames].filter(
      (name) =>
        name.startsWith(`${schema}.`) &&
        name !== `${schema}.schema_migrations`,
    );
    if (!hasLedger && existingDnsObjects.length) {
      throw codedError(
        "DNS OS schema objects exist without a migration ledger",
        "DNS_API_SCHEMA_UNLEDGERED",
      );
    }

    await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await client.query(
      `CREATE TABLE IF NOT EXISTS ${schema}.schema_migrations (` +
        "version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
    );

    for (const migration of ISOLATED_MIGRATIONS) {
      await client.query("BEGIN");
      try {
        const applied = await client.query(
          `SELECT 1 FROM ${schema}.schema_migrations WHERE version = $1`,
          [migration.version],
        );
        if (applied.rowCount) {
          await client.query("COMMIT");
          continue;
        }
        await client.query(`SET LOCAL search_path TO ${schema}, public`);
        await client.query(migration.sql);
        await client.query(
          `INSERT INTO ${schema}.schema_migrations (version) VALUES ($1)`,
          [migration.version],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    }
  } finally {
    if (lockHeld) {
      await client.query("SELECT pg_advisory_unlock($1, $2)", [...LOCK_KEY]).catch(() => undefined);
    }
    client.release();
  }
}
