import { describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { classifyReadiness } from "../../server/middleware/healthCheck.js";
import { ensureDnsApiSchemaReady } from "../../dns-os/services/dns-api/src/db/schema.js";

describe("readiness classification: core serving vs optional external awareness", () => {
  it("reports both coreServing and externalAwareness ready when everything is ok", () => {
    const result = classifyReadiness(
      [
        { name: "database", status: "ok" },
        { name: "redis", status: "ok" },
        { name: "routes", status: "ok" },
        { name: "audit", status: "ok" },
        { name: "automation", status: "ok" },
        { name: "maxcore", status: "ok" },
      ],
      { ready: true },
    );

    expect(result).toEqual({
      coreServing: {
        ready: true,
        degradedSubsystems: [],
        downSubsystems: [],
      },
      externalAwareness: {
        ready: true,
        degradedOnly: false,
      },
    });
  });

  it("identifies optional external awareness degradation when all core subsystems are healthy", () => {
    const result = classifyReadiness(
      [
        { name: "database", status: "ok" },
        { name: "redis", status: "ok" },
        { name: "routes", status: "ok" },
        { name: "audit", status: "unknown" },
        { name: "automation", status: "ok" },
        { name: "maxcore", status: "degraded" },
      ],
      { ready: false },
    );

    expect(result.coreServing.ready).toBe(true);
    expect(result.externalAwareness.ready).toBe(false);
    expect(result.externalAwareness.degradedOnly).toBe(true);
  });

  it("does not mark coreServing ready when a core subsystem is degraded or down", () => {
    const result = classifyReadiness(
      [
        { name: "database", status: "down" },
        { name: "redis", status: "ok" },
        { name: "routes", status: "ok" },
        { name: "maxcore", status: "degraded" },
      ],
      { ready: false },
    );

    expect(result.coreServing.ready).toBe(false);
    expect(result.coreServing.downSubsystems).toEqual(["database"]);
    expect(result.externalAwareness.degradedOnly).toBe(false);
  });

  it("does not mark externalAwareness.degradedOnly when maxcore itself is down", () => {
    const result = classifyReadiness(
      [
        { name: "database", status: "ok" },
        { name: "redis", status: "ok" },
        { name: "routes", status: "ok" },
        { name: "maxcore", status: "down" },
      ],
      { ready: false },
    );

    expect(result.coreServing.ready).toBe(true);
    expect(result.externalAwareness.degradedOnly).toBe(false);
  });
});

describe("DNS API safe isolated schema auto-migration", () => {
  it("refuses to auto-migrate the public schema", async () => {
    const fakePool = { connect: vi.fn() } as unknown as Pool;
    await expect(
      ensureDnsApiSchemaReady({ pool: fakePool, schema: "public" }),
    ).rejects.toMatchObject({ code: "DNS_API_SCHEMA_INVALID" });
    expect(fakePool.connect).not.toHaveBeenCalled();
  });

  it("refuses when conflicting public DNS API tables exist and releases the lock", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
      if (sql.includes("FROM pg_class")) {
        return { rows: [{ schema_name: "public", relation_name: "zones" }] };
      }
      return { rows: [] };
    });
    const release = vi.fn();
    const fakePool = {
      connect: vi.fn(async () => ({ query, release })),
    } as unknown as Pool;

    await expect(
      ensureDnsApiSchemaReady({ pool: fakePool, schema: "dns_os" }),
    ).rejects.toMatchObject({ code: "DNS_API_SCHEMA_CONFLICT" });
    expect(query).toHaveBeenCalledWith("SELECT pg_advisory_unlock($1, $2)", [1_977_008_800, 5]);
    expect(release).toHaveBeenCalledOnce();
  });

  it("initializes dns_os and applies Fabric migration 0096 cleanly against a real isolated PostgreSQL instance", async () => {
    const hasPg =
      spawnSync("which", ["initdb"]).status === 0 &&
      spawnSync("which", ["pg_ctl"]).status === 0 &&
      spawnSync("which", ["psql"]).status === 0;
    if (!hasPg) return;

    const dir = fs.mkdtempSync(path.join("/dev/shm", "dns-fabric-test-"));
    const dataDir = path.join(dir, "data");
    const socketDir = path.join(dir, "socket");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(socketDir, { recursive: true });
    let started = false;
    let pool: Pool | null = null;
    try {
      const init = spawnSync(
        "initdb",
        ["-D", dataDir, "-U", "fixture", "--auth=trust", "--no-locale", "--encoding=UTF8"],
        { encoding: "utf8", timeout: 30_000 },
      );
      expect(init.status, init.stderr).toBe(0);

      const start = spawnSync(
        "pg_ctl",
        ["-D", dataDir, "-l", path.join(dir, "pg.log"), "-o", `-h '' -k ${socketDir}`, "-w", "start"],
        { encoding: "utf8", timeout: 30_000 },
      );
      expect(start.status, start.stderr).toBe(0);
      started = true;

      const dbUrl = `postgresql://fixture@/postgres?host=${socketDir}`;
      pool = new Pool({ connectionString: dbUrl, max: 2 });

      // 1. DnsApi schema auto-migration initializes dns_os cleanly and is idempotent.
      await ensureDnsApiSchemaReady({ pool, schema: "dns_os" });
      await ensureDnsApiSchemaReady({ pool, schema: "dns_os" });

      const reg = await pool.query(
        "SELECT to_regclass('dns_os.tenants') AS tenants, to_regclass('dns_os.zones') AS zones, " +
          "to_regclass('dns_os.records') AS records, to_regclass('dns_os.audit_log') AS audit_log",
      );
      expect(Object.values(reg.rows[0]).every((v) => v !== null)).toBe(true);

      // 2. Fabric migration 0096 seeds fabric_catalog_fence('root-catalog') so DeletionOutbox lock succeeds.
      await pool.query(`
        CREATE TABLE fabric_chunks (id text PRIMARY KEY);
        CREATE TABLE fabric_objects (id varchar PRIMARY KEY, chunk_ids jsonb NOT NULL DEFAULT '[]'::jsonb);
      `);
      const mig = spawnSync(
        "psql",
        [dbUrl, "-v", "ON_ERROR_STOP=1", "-f", path.resolve(process.cwd(), "migrations/0096_fabric_deletion_journals.sql")],
        { encoding: "utf8", timeout: 30_000 },
      );
      expect(mig.status, mig.stderr).toBe(0);

      const fence = await pool.query(
        "UPDATE public.fabric_catalog_fence SET generation=generation+1 WHERE id='root-catalog' RETURNING generation::text AS generation",
      );
      expect(fence.rows).toEqual([{ generation: "1" }]);
    } finally {
      await pool?.end().catch(() => undefined);
      if (started) {
        spawnSync("pg_ctl", ["-D", dataDir, "-m", "immediate", "-w", "stop"], {
          encoding: "utf8",
          timeout: 15_000,
        });
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
