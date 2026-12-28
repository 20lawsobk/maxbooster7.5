import session from "express-session";
import { db } from "../db.js";
import { sql } from "drizzle-orm";
import { isCurrentAuthority, justRead } from "../services/sessionAuthority.js";
import { batchedRead } from "../lib/freshRead.js";

const rowsOf = (result: unknown): Record<string, unknown>[] => {
  const rows = (result as any).rows ?? result;
  if (!Array.isArray(rows)) throw new Error("Invalid session database response");
  return rows;
};
const list = (values: string[]) => sql.join(values.map((value) => sql`${value}`), sql`, `);

// Two plain reads. Taking a session apart inside the database would let one
// damaged session fail the read for everybody who shares it.
const readSession = batchedRead(async (sids) => new Map(rowsOf(await db.execute(
  sql`SELECT sid, sess, expire FROM pg_sessions WHERE sid IN (${list(sids)}) AND expire>${Date.now()}`,
)).map((row) => [String(row.sid), { sess: String(row.sess), expire: Number(row.expire) }])));

const readAuthority = batchedRead(async (userIds) => new Map(rowsOf(await db.execute(
  sql`SELECT e.user_id, e.generation::text AS generation, u.subscription_status AS status
      FROM auth_session_epochs e JOIN users u ON u.id = e.user_id WHERE e.user_id IN (${list(userIds)})`,
)).map((row) => [String(row.user_id), { generation: row.generation as string, status: row.status as string | null }])));

/** Moving the expiry of a session on every click would be one write per click. */
const TOUCH_EVERY_MS = 5 * 60_000;
const lastExpiry = new Map<string, number>();
function rememberExpiry(sid: string, expire: number): void {
  if (lastExpiry.size >= 50_000 && !lastExpiry.has(sid)) lastExpiry.delete(lastExpiry.keys().next().value!);
  lastExpiry.set(sid, expire);
}

/** PG is the only read/write authority. No cache can resurrect a deleted SID. */
export class AuthoritativeSessionStore extends session.Store {
  get(sid: string, cb: (err: unknown, data?: session.SessionData | null) => void): void {
    readSession(sid).then(async row => {
      if (!row) return null;
      const data = JSON.parse(row.sess);
      if (!data || data.revoked === true) return null;
      rememberExpiry(sid, row.expire);
      const passportUser = data.passport?.user;
      const userId = data.userId ??
        (passportUser && typeof passportUser === "object" ? passportUser.id : passportUser);
      if (!userId) return data; // anonymous pre-login session
      return isCurrentAuthority(await readAuthority(String(userId)), data.authGeneration) ? data : null;
    }).then(data => {
      // The next step of this same request need not ask the database again.
      justRead.session = data?.userId ? { userId: String(data.userId), generation: data.authGeneration } : null;
      try { cb(null, data); } finally { justRead.session = null; }
    }, err => cb(err));
  }
  set(sid: string, data: session.SessionData, cb?: (err?: unknown) => void): void {
    const expires = data.cookie?.expires
      ? new Date(data.cookie.expires).getTime()
      : Date.now() + (data.cookie?.maxAge ?? 86_400_000);
    if (!Number.isFinite(expires)) { cb?.(new Error("Invalid session expiry")); return; }
    let serialized: string;
    try { serialized = JSON.stringify(data); } catch (err) { cb?.(err); return; }
    db.execute(sql`INSERT INTO pg_sessions(sid,sess,expire) VALUES(${sid},${serialized},${expires})
      ON CONFLICT(sid) DO UPDATE SET sess=(EXCLUDED.sess::jsonb ||
        jsonb_build_object('trusted',COALESCE(pg_sessions.sess::jsonb->'trusted','false'::jsonb)))::text,
        expire=EXCLUDED.expire
      WHERE pg_sessions.sess::jsonb->>'revoked' IS DISTINCT FROM 'true'`)
      .then(() => { rememberExpiry(sid, expires); cb?.(); }, err => cb?.(err));
  }
  destroy(sid: string, cb?: (err?: unknown) => void): void {
    db.execute(sql`INSERT INTO pg_sessions(sid,sess,expire)
      VALUES(${sid},'{"revoked":true}',9007199254740991)
      ON CONFLICT(sid) DO UPDATE SET sess=EXCLUDED.sess,expire=EXCLUDED.expire`)
      .then(() => cb?.(), err => cb?.(err));
  }
  touch(sid: string, data: session.SessionData, cb?: (err?: unknown) => void): void {
    const expires = data.cookie?.expires
      ? new Date(data.cookie.expires).getTime()
      : Date.now() + (data.cookie?.maxAge ?? 86_400_000);
    if (!Number.isFinite(expires)) { cb?.(new Error("Invalid session expiry")); return; }
    const known = lastExpiry.get(sid);
    if (known !== undefined && expires >= known && expires - known < TOUCH_EVERY_MS) { cb?.(); return; }
    // UPDATE only: an in-flight touch must not recreate a destroyed session.
    db.execute(sql`UPDATE pg_sessions SET expire=${expires} WHERE sid=${sid} AND expire>${Date.now()}
      AND sess::jsonb->>'revoked' IS DISTINCT FROM 'true'`)
      .then(() => { rememberExpiry(sid, expires); cb?.(); }, err => cb?.(err));
  }
}