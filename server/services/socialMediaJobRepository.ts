import { randomUUID } from "node:crypto";

export type SocialMediaJobFamily = "video" | "music-video" | "url-content";
export interface SocialMediaJob {
  status: "processing" | "done" | "error";
  result?: Record<string, unknown>;
  error?: string;
}
export interface MediaJobDatabase {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
export interface MediaJobLease {
  family: SocialMediaJobFamily;
  id: string;
  ownerId: string;
  token: string;
}
export type TerminalMediaJob = Omit<SocialMediaJob, "status"> & { status: "done" | "error" };
export type MediaJobStartResult =
  | { created: true; lease: MediaJobLease }
  | {
      created: false;
      job: (SocialMediaJob & { id: string }) | undefined;
    };

export function mediaJobAssetUrl(result: Record<string, unknown> | undefined): string | undefined {
  const value = result?.url || result?.video_url;
  if (typeof value !== "string" || value.trim() !== value || !value) return undefined;
  try {
    // Root-relative application URLs and explicit HTTP(S) asset URLs are the
    // renderer contract. A protocol-relative host or a local file is not one.
    if (value.startsWith("//") || (!value.startsWith("/") && !/^https?:\/\//i.test(value))) return undefined;
    const parsed = new URL(value, "https://maxbooster.invalid");
    return ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password ? value : undefined;
  } catch { return undefined; }
}

/** PostgreSQL is the status authority. Workers never adopt another renderer's
 * lease: a lost worker becomes an explicit interruption, not a duplicate render.
 * This persists job metadata; renderer assets still require shared blob storage.
 */
export class SocialMediaJobRepository {
  constructor(private readonly database: MediaJobDatabase) {}

  private async expireStaleProcessing(
    family: SocialMediaJobFamily,
    ownerId: string,
    id?: string,
  ): Promise<void> {
    const idFilter = id === undefined ? "" : " AND id=$3";
    const values = id === undefined ? [family, ownerId] : [family, ownerId, id];
    await this.database.query(
      `UPDATE social_media_jobs
       SET status='error',
         error=CASE
           WHEN family='url-content' AND result->>'renderState'='not_started'
             THEN 'The server restarted before sending this render to MaxCore. It is safe to retry.'
           WHEN family='url-content'
             THEN 'The server restarted after starting this render request. It may have completed in MaxCore, so retry is paused to avoid duplicate media.'
           ELSE 'The render worker stopped before completion. Please generate again.'
         END,
         result=CASE
           WHEN family='url-content' THEN COALESCE(result, '{}'::jsonb) ||
             jsonb_build_object(
               'recoveryState',
               CASE WHEN result->>'renderState'='not_started'
                 THEN 'safe-to-retry' ELSE 'outcome-unknown' END
             )
           ELSE result
         END,
         updated_at=clock_timestamp(),lease_expires_at=NULL
       WHERE family=$1 AND owner_id=$2${idFilter} AND status='processing'
         AND lease_expires_at<=clock_timestamp()`,
      values,
    );
  }

  async create(family: SocialMediaJobFamily, id: string, ownerId: string): Promise<MediaJobLease> {
    const lease = { family, id, ownerId, token: randomUUID() };
    await this.database.query(`WITH expired AS (
      SELECT id FROM social_media_jobs WHERE updated_at<clock_timestamp()-interval '7 days'
      AND (status<>'processing' OR lease_expires_at<=clock_timestamp())
      ORDER BY updated_at LIMIT 100 FOR UPDATE SKIP LOCKED
    ), pruned AS (DELETE FROM social_media_jobs WHERE id IN (SELECT id FROM expired))
    INSERT INTO social_media_jobs
      (id,family,owner_id,status,lease_token,lease_expires_at)
      VALUES($1,$2,$3,'processing',$4,clock_timestamp()+interval '60 seconds')`,
    [id, family, ownerId, lease.token]);
    return lease;
  }

  /** Create a render once for a caller-supplied stable ID. Repeated requests
   * return the existing owner-bound job and must not start a second renderer. */
  async createOrGet(
    family: SocialMediaJobFamily,
    id: string,
    ownerId: string,
    initialResult?: Record<string, unknown>,
  ): Promise<MediaJobStartResult> {
    const serialized = initialResult ? JSON.stringify(initialResult) : null;
    if (serialized && Buffer.byteLength(serialized) > 1_048_576) {
      throw new Error("Media job request is too large");
    }
    const lease = { family, id, ownerId, token: randomUUID() };
    const { rows } = await this.database.query(
      `WITH expired AS (
         SELECT id FROM social_media_jobs
         WHERE updated_at<clock_timestamp()-interval '7 days'
           AND (status<>'processing' OR lease_expires_at<=clock_timestamp())
         ORDER BY updated_at LIMIT 100 FOR UPDATE SKIP LOCKED
       ), pruned AS (
         DELETE FROM social_media_jobs WHERE id IN (SELECT id FROM expired)
       )
       INSERT INTO social_media_jobs
         (id,family,owner_id,status,lease_token,lease_expires_at,result)
       VALUES($1,$2,$3,'processing',$4,clock_timestamp()+interval '60 seconds',$5::jsonb)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [id, family, ownerId, lease.token, serialized],
    );
    if (rows.length === 1) return { created: true, lease };

    // The unique ID is also the idempotency key. Scope the lookup by both
    // owner and family; a collision from another account reveals no job data.
    const existing = await this.get(family, id, ownerId);
    return {
      created: false,
      job: existing ? { ...existing, id } : undefined,
    };
  }

  async heartbeat(lease: MediaJobLease): Promise<boolean> {
    const { rows } = await this.database.query(`UPDATE social_media_jobs
      SET lease_expires_at=clock_timestamp()+interval '60 seconds',updated_at=clock_timestamp()
      WHERE id=$1 AND family=$2 AND owner_id=$3 AND lease_token=$4
      AND status='processing' AND lease_expires_at>clock_timestamp() RETURNING id`,
    [lease.id, lease.family, lease.ownerId, lease.token]);
    return rows.length === 1;
  }

  /** Persist the point after which replay may duplicate a MaxCore render.
   * Call before dispatch; a missing/unknown marker is never treated as safe. */
  async markUrlContentRenderDispatched(lease: MediaJobLease): Promise<boolean> {
    if (lease.family !== "url-content") return false;
    const { rows } = await this.database.query(
      `UPDATE social_media_jobs
       SET result=COALESCE(result, '{}'::jsonb) ||
           jsonb_build_object('renderState', 'dispatched'),
           updated_at=clock_timestamp()
       WHERE id=$1 AND family='url-content' AND owner_id=$2 AND lease_token=$3
         AND status='processing' AND lease_expires_at>clock_timestamp()
       RETURNING id`,
      [lease.id, lease.ownerId, lease.token],
    );
    return rows.length === 1;
  }

  async finish(lease: MediaJobLease, job: TerminalMediaJob): Promise<boolean> {
    if (job.status !== "done" && job.status !== "error") throw new Error("A terminal media status is required");
    if (job.status === "done") {
      if (lease.family === "url-content") {
        const items = job.result?.generatedContent;
        if (!Array.isArray(items) || items.length === 0) {
          throw new Error("A completed URL content job requires generated content items");
        }
        for (const item of items) {
          if (!item || typeof item !== "object") {
            throw new Error("Invalid generated URL content item");
          }
          const record = item as Record<string, unknown>;
          const format = typeof record.format === "string" ? record.format : "text";
          if (format !== "text" && !mediaJobAssetUrl({ url: record.mediaUrl })) {
            throw new Error("A completed media URL content item requires a durable asset URL");
          }
        }
      } else if (!mediaJobAssetUrl(job.result)) {
        throw new Error("A completed media job requires a durable asset URL");
      }
    }
    const serialized = job.result ? JSON.stringify(job.result) : null;
    if (serialized && Buffer.byteLength(serialized) > 1_048_576) throw new Error("Media job result is too large");
    const { rows } = await this.database.query(`UPDATE social_media_jobs
      SET status=$5,result=$6::jsonb,error=$7,updated_at=clock_timestamp(),lease_expires_at=NULL
      WHERE id=$1 AND family=$2 AND owner_id=$3 AND lease_token=$4
      AND status='processing' AND lease_expires_at>clock_timestamp() RETURNING id`,
    [lease.id, lease.family, lease.ownerId, lease.token, job.status, serialized,
      job.status === "error" ? (job.error || "Video generation failed") : null]);
    return rows.length === 1;
  }

  async get(family: SocialMediaJobFamily, id: string, ownerId: string): Promise<SocialMediaJob | undefined> {
    // Ownership is present in both statements, including recovery. Polling a
    // guessed foreign ID cannot disclose or change another customer's status.
    await this.expireStaleProcessing(family, ownerId, id);
    const { rows } = await this.database.query(`SELECT status,result,error FROM social_media_jobs
      WHERE id=$1 AND family=$2 AND owner_id=$3`, [id, family, ownerId]);
    const row = rows[0];
    if (!row) return undefined;
    return { status: row.status as SocialMediaJob["status"],
      ...(row.result ? { result: row.result as Record<string, unknown> } : {}),
      ...(row.error ? { error: String(row.error) } : {}) };
  }

  async getLatest(
    family: SocialMediaJobFamily,
    ownerId: string,
  ): Promise<(SocialMediaJob & { id: string }) | undefined> {
    await this.expireStaleProcessing(family, ownerId);
    const { rows } = await this.database.query(`SELECT id,status,result,error FROM social_media_jobs
      WHERE family=$1 AND owner_id=$2
      ORDER BY CASE WHEN $1='url-content' AND status='processing' THEN 0 ELSE 1 END,
        created_at DESC, id DESC LIMIT 1`, [family, ownerId]);
    const row = rows[0];
    if (!row) return undefined;
    let result = row.result as Record<string, unknown> | undefined;
    if (
      family === "url-content" &&
      row.status === "done" &&
      result &&
      Array.isArray(result.generatedContent) &&
      result.generatedContent.some(
        (item) =>
          !item ||
          typeof item !== "object" ||
          typeof (item as Record<string, unknown>).id !== "string" ||
          !(item as Record<string, unknown>).id,
      )
    ) {
      const backfilled = await this.database.query(
        `UPDATE social_media_jobs
         SET result = jsonb_set(
           result,
           '{generatedContent}',
           (
             SELECT COALESCE(
               jsonb_agg(
                 CASE
                   WHEN COALESCE(NULLIF(item.value->>'id', ''), '') <> '' THEN item.value
                   ELSE item.value || jsonb_build_object('id', 'legacy-' || (item.ordinality - 1)::text)
                 END
                 ORDER BY item.ordinality
               ),
               '[]'::jsonb
             )
             FROM jsonb_array_elements(result->'generatedContent') WITH ORDINALITY AS item(value, ordinality)
           )
         ),
         updated_at = clock_timestamp()
         WHERE id = $1 AND family = 'url-content' AND owner_id = $2 AND status = 'done'
           AND jsonb_typeof(result->'generatedContent') = 'array'
           AND EXISTS (
             SELECT 1 FROM jsonb_array_elements(result->'generatedContent') AS e(value)
             WHERE COALESCE(NULLIF(e.value->>'id', ''), '') = ''
           )
         RETURNING result`,
        [String(row.id), ownerId],
      );
      if (backfilled.rows[0]?.result) {
        result = backfilled.rows[0].result as Record<string, unknown>;
      }
    }
    return {
      id: String(row.id),
      status: row.status as SocialMediaJob["status"],
      ...(result ? { result } : {}),
      ...(row.error ? { error: String(row.error) } : {}),
    };
  }

  async getLatestVideoOrMusicVideo(
    ownerId: string,
  ): Promise<(SocialMediaJob & { id: string; family: "video" | "music-video" }) | undefined> {
    await this.database.query(`UPDATE social_media_jobs SET status='error',
      error='The render worker stopped before completion. Please generate again.',
      updated_at=clock_timestamp(),lease_expires_at=NULL
      WHERE family IN ('video','music-video') AND owner_id=$1 AND status='processing'
      AND lease_expires_at<=clock_timestamp()`, [ownerId]);
    const { rows } = await this.database.query(`SELECT id,family,status,result,error FROM social_media_jobs
      WHERE family IN ('video','music-video') AND owner_id=$1
      ORDER BY created_at DESC, id DESC LIMIT 1`, [ownerId]);
    const row = rows[0];
    if (!row) return undefined;
    return {
      id: String(row.id),
      family: row.family as "video" | "music-video",
      status: row.status as SocialMediaJob["status"],
      ...(row.result ? { result: row.result as Record<string, unknown> } : {}),
      ...(row.error ? { error: String(row.error) } : {}),
    };
  }

  async getUrlContentItem(
    jobId: string,
    itemId: string,
    ownerId: string,
  ): Promise<Record<string, unknown> | undefined> {
    const { rows } = await this.database.query(
      `SELECT item.value AS item
       FROM social_media_jobs job
       CROSS JOIN LATERAL jsonb_array_elements(
         CASE
           WHEN jsonb_typeof(job.result->'generatedContent') = 'array'
           THEN job.result->'generatedContent'
           ELSE '[]'::jsonb
         END
       ) AS item(value)
       WHERE job.id=$1 AND job.family='url-content' AND job.owner_id=$2
         AND job.status='done' AND item.value->>'id'=$3
       LIMIT 1`,
      [jobId, ownerId, itemId],
    );
    return rows[0]?.item as Record<string, unknown> | undefined;
  }

  async isGeneratedMediaReferenced(
    ownerId: string,
    mediaUrl: string,
    excludingJobId: string,
    excludingItemId: string,
  ): Promise<boolean> {
    const { rows } = await this.database.query(
      `SELECT
         EXISTS (
           SELECT 1
           FROM social_media_jobs job
           CROSS JOIN LATERAL jsonb_array_elements(
             CASE
               WHEN jsonb_typeof(job.result->'generatedContent') = 'array'
               THEN job.result->'generatedContent'
               ELSE '[]'::jsonb
             END
           ) AS item(value)
           WHERE job.owner_id=$1 AND job.family='url-content'
             AND (
               regexp_replace(COALESCE(item.value->>'mediaUrl',''), '[?#].*$', '') =
                 regexp_replace($2, '[?#].*$', '')
               OR regexp_replace(COALESCE(item.value->>'posterUrl',''), '[?#].*$', '') =
                 regexp_replace($2, '[?#].*$', '')
             )
             AND NOT (job.id=$3 AND item.value->>'id'=$4)
         )
         OR EXISTS (
           SELECT 1 FROM posts post
           CROSS JOIN LATERAL unnest(COALESCE(post.media_urls, ARRAY[]::text[])) AS media(url)
           WHERE post.user_id=$1
             AND regexp_replace(media.url, '[?#].*$', '')=regexp_replace($2, '[?#].*$', '')
         )
         OR EXISTS (
           SELECT 1 FROM content_calendar calendar
           CROSS JOIN LATERAL unnest(COALESCE(calendar.media_urls, ARRAY[]::text[])) AS media(url)
           WHERE calendar.user_id=$1
             AND regexp_replace(media.url, '[?#].*$', '')=regexp_replace($2, '[?#].*$', '')
         ) AS referenced`,
      [ownerId, mediaUrl, excludingJobId, excludingItemId],
    );
    return rows[0]?.referenced === true;
  }

  async deleteUrlContentItem(
    jobId: string,
    itemId: string,
    ownerId: string,
  ): Promise<Record<string, unknown> | undefined> {
    const { rows } = await this.database.query(
      `WITH target AS MATERIALIZED (
         SELECT id, result
         FROM social_media_jobs
         WHERE id=$1 AND family='url-content' AND owner_id=$2 AND status='done'
           AND jsonb_typeof(result->'generatedContent')='array'
         FOR UPDATE
       ),
       removed AS MATERIALIZED (
         SELECT item.value
         FROM target
         CROSS JOIN LATERAL jsonb_array_elements(target.result->'generatedContent') AS item(value)
         WHERE item.value->>'id'=$3
         LIMIT 1
       ),
       remaining AS MATERIALIZED (
         SELECT COALESCE(jsonb_agg(item.value ORDER BY item.ordinality), '[]'::jsonb) AS items,
           COUNT(*) AS item_count
         FROM target
         CROSS JOIN LATERAL jsonb_array_elements(target.result->'generatedContent')
           WITH ORDINALITY AS item(value, ordinality)
         WHERE item.value->>'id'<>$3
       ),
       updated AS (
         UPDATE social_media_jobs job
         SET result=jsonb_set(job.result, '{generatedContent}', remaining.items),
             updated_at=clock_timestamp()
         FROM target, remaining
         WHERE job.id=target.id AND EXISTS (SELECT 1 FROM removed)
         RETURNING job.id
       )
       SELECT value AS item FROM removed`,
      [jobId, ownerId, itemId],
    );
    return rows[0]?.item as Record<string, unknown> | undefined;
  }

  async replaceUrlContentItem(
    jobId: string,
    itemId: string,
    ownerId: string,
    replacement: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    const { rows } = await this.database.query(
      `WITH target AS MATERIALIZED (
         SELECT id, result
         FROM social_media_jobs
         WHERE id=$1 AND family='url-content' AND owner_id=$2 AND status='done'
           AND jsonb_typeof(result->'generatedContent')='array'
         FOR UPDATE
       ),
       position AS MATERIALIZED (
         SELECT item.ordinality - 1 AS index
         FROM target
         CROSS JOIN LATERAL jsonb_array_elements(target.result->'generatedContent')
           WITH ORDINALITY AS item(value, ordinality)
         WHERE item.value->>'id'=$3
         LIMIT 1
       ),
       updated AS (
         UPDATE social_media_jobs job
         SET result=jsonb_set(
               job.result,
               ARRAY['generatedContent', position.index::text],
               $4::jsonb
             ),
             updated_at=clock_timestamp()
         FROM target, position
         WHERE job.id=target.id
         RETURNING job.result
       )
       SELECT item.value AS item
       FROM updated
       CROSS JOIN LATERAL jsonb_array_elements(updated.result->'generatedContent') AS item(value)
       WHERE item.value->>'id'=$3
       LIMIT 1`,
      [jobId, ownerId, itemId, JSON.stringify(replacement)],
    );
    return rows[0]?.item as Record<string, unknown> | undefined;
  }
}

/** A failed heartbeat cannot grant ownership. The row will expire, and finish
 * remains fenced even if a stalled renderer later returns successfully. */
export function keepMediaJobAlive(repository: SocialMediaJobRepository, lease: MediaJobLease,
  onFailure: () => void, intervalMs = 10_000): () => void {
  let busy = false;
  let stopped = false;
  const timer = setInterval(() => {
    if (busy || stopped) return;
    busy = true;
    void repository.heartbeat(lease).then((owned) => {
      if (!owned && !stopped) { stopped = true; clearInterval(timer); onFailure(); }
    }).catch(() => {
      if (!stopped) { stopped = true; clearInterval(timer); onFailure(); }
    }).finally(() => { busy = false; });
  }, intervalMs);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}
