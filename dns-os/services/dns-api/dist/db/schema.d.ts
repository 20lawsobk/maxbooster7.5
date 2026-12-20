import type { Pool } from "pg";
/**
 * Safely initializes the isolated DNS API schema (e.g. `dns_os`) when the
 * database has been bootstrapped without running `npm run dns-api:migrate`.
 * Mirrors `scripts/migrate-dns-api-schema.mjs`: uses an advisory lock, refuses
 * to touch `public` or unledgered objects, and applies 001_init + 002_audit
 * idempotently inside transactions.
 */
export declare function ensureDnsApiSchemaReady({ pool, schema, }: {
    pool: Pool;
    schema: string;
}): Promise<void>;
//# sourceMappingURL=schema.d.ts.map