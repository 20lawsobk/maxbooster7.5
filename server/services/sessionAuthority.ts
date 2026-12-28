/** Durable authentication epoch. No caches or availability fallback are permitted. */
export interface AuthorityDatabase {
  query(text: string, values: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

const GENERATION = /^[1-9]\d*$/;

/** The same rule as `validate`, for a row that was just read. */
export function isCurrentAuthority(row: { generation: string | null; status: string | null } | undefined, generation: unknown): boolean {
  return row !== undefined && typeof generation === "string" && GENERATION.test(generation) && row.generation === generation &&
    row.status !== "suspended" && row.status !== "banned";
}

/** Set only while the session store hands a freshly checked session to its request. */
export const justRead: { session: { userId: string; generation: unknown } | null } = { session: null };

export function createSessionAuthority(database: AuthorityDatabase) {
  return {
    async validateBearer(userId: string, issuedAt: unknown): Promise<boolean> {
      if (typeof issuedAt !== "number" || !Number.isSafeInteger(issuedAt) || issuedAt <= 0) return false;
      const result = await database.query(
        `SELECT (sess::jsonb->>'revokedBefore')::bigint AS cutoff
         FROM pg_sessions WHERE sid = $1`, [`bearer-revocation:${userId}`]);
      return !result.rows.length || issuedAt > Number(result.rows[0].cutoff);
    },
    async issue(userId: string): Promise<string> {
      const result = await database.query(
        `INSERT INTO auth_session_epochs (user_id, generation)
         SELECT id, 1 FROM users WHERE id = $1 AND subscription_status IS DISTINCT FROM 'suspended' AND subscription_status IS DISTINCT FROM 'banned'
         ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
         RETURNING generation::text`, [userId]);
      if (!result.rows[0]) throw new Error("Authentication account does not exist");
      return String(result.rows[0].generation);
    },
    async validate(userId: string, generation: unknown): Promise<boolean> {
      if (typeof generation !== "string" || !GENERATION.test(generation)) return false;
      const result = await database.query(
        `SELECT 1 FROM auth_session_epochs e JOIN users u ON u.id = e.user_id
         WHERE e.user_id = $1 AND e.generation = $2::bigint
         AND u.subscription_status IS DISTINCT FROM 'suspended'
         AND u.subscription_status IS DISTINCT FROM 'banned'`, [userId, generation]);
      return result.rows.length === 1;
    },
    async revoke(userId: string): Promise<void> {
      await database.query(
        `INSERT INTO auth_session_epochs (user_id, generation)
         SELECT id, 2 FROM users WHERE id = $1
         ON CONFLICT (user_id) DO UPDATE SET generation = auth_session_epochs.generation + 1`,
        [userId]);
    },
  };
}

// Lazy load: importing the factory in isolated tests never initializes a database.
export async function sessionAuthority() {
  const { pool } = await import("../db.js");
  return createSessionAuthority(pool);
}