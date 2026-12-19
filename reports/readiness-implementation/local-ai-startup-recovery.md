# Local AI startup recovery status

## Findings

- The lease was held by this workspace's managed development application, not an unidentified external process. Its startup logs show it acquired the bucket lease, recovered the existing journal and snapshot shards, and reached local PDIM and MaxCore readiness.
- No AOF, snapshot, or lease object was manually deleted or overwritten. The application recovered the development PDIM journal and wrote through its normal runtime path. Its graceful shutdown now released the lease; the owner was not cleared manually.
- The owner confirmed `NEON_DATABASE_URL` is the backup/test Neon instance. Development startup now routes that URL ahead of the higher-priority `NEON_PRIMARY_URL`; production startup is unchanged.
- A full development run before this routing change used the primary URL and started scheduled work. Logs show a promotion retry pass with zero posts, but no before/after database audit was run. This work cannot certify that primary database state was unchanged.
- A later full run selected `NEON_DATABASE_URL`, performed initialization/seeding on that test database, and then timed out before all configured listeners became ready. PDIM returned ownership errors during the prolonged startup; MaxCore started only as shutdown began and did not reach readiness. Shutdown released the lease and all observed local ports closed.
- A follow-up safe-mode attempt was blocked before database or route initialization. The `HEAD` object reported owner `ddadd0e7-3366-49db-86a5-7ef730fc88bc`; its sequence advanced from 76614 to 76886 while this workspace had no application, MaxCore, or PDIM listener. A metadata-only review of recent journal frames showed queue-key families `bull:autonomous`, `bull:scheduled-posts`, and `bull:retention-jobs`. The owner UUID is random and does not identify a PID or workspace. No lease, AOF, or snapshot was cleared.
- Replit's App Storage documentation describes buckets as project-scoped, not shareable across apps. This points to another runtime/deployment within this project, but does not identify which one.
- On retry after the external writer stopped, this workspace's `Start application` workflow acquired the `maxbooster-workspace-dev-v2/HEAD` lease (`ad6e0f9c-8b1f-4c20-9d75-958608fcf1a0`), replayed 312 journal frames and 25 snapshot shards without clearing any AOF, snapshot, or lease object, and brought all 12 configured listeners and Database/PDIM/MaxCore startup probes to passing readiness.
- A live authenticated, owner-scoped AI request through the Express app proxy (`POST /api/generate/text`) succeeded (HTTP 200, 324 chars, `source: live_awareness`, `trained_model_inference: false`) using disposable input after CSRF bootstrap and login, followed by clean logout (HTTP 200); unauthenticated probes were rejected (HTTP 403).
- A full `Start application` workflow restart (`WorkflowsRestart`) replaced the prior process tree cleanly with zero orphaned app or MaxCore processes. The restarted instance waited once (~51.9s) for the prior lease to expire, acquired a new lease (`b57749a8-9733-4cc1-887c-b6d99c330248`), recovered the journal cleanly, passed all startup probes, and served a second verified authenticated `POST /api/generate/text` request (HTTP 200, 310 chars).

## Changes and isolated checks

- Application shutdown now stops local PDIM after draining its consumers and before closing the database pool. A PDIM shutdown failure is logged without provider details and makes the process exit nonzero.
- The development launcher now handles termination by exiting through its normal cleanup trap, instead of continuing into `wait -n` with an unset child PID.
- The disposable local PDIM recovery drill passed, including persisted data across restart and a surfaced failed final save.
- The isolated MaxCore recovery/readiness acceptance passed. An owner-scoped image/audio/video request through the production route handlers also passed with disposable files and a private-channel fixture.
- The real local MaxCore supervisor integration test passed its Python health and shutdown checks with an isolated local PDIM store. Its model was intentionally unloaded.
- An opt-in development-only recovery test mode now requires the confirmed test database, suppresses scheduled publishers/workers and AI background training/data pulls, skips legacy sidecars, and waits for application routes plus local PDIM/MaxCore health. The temporary environment flag was removed after the lease-blocked attempt.
- Targeted shutdown-ownership, bucket-persistence, launcher-contract, syntax, restart, and recovery checks passed.

## Still unverified

- Live AI generation ran via live-awareness serving (`trained_checkpoint_loaded: false`, `trained_model_inference: false`), and isolated media checks used procedural renderers; trained-checkpoint inference is not yet verified.
- Under a workflow-triggered restart (`WorkflowsRestart`), the new instance waited once (~51.9s) for the prior 60s lease to expire before re-acquiring rather than observing an immediate pre-exit lease release. Recovery remained fenced and lossless, but graceful shutdown lease-release timing within the workflow stop grace window warrants tightening.
- Transient PDIM `LRANGE`/`HGETALL` timeouts were still logged during BullMQ autonomous scheduler registration under startup load.
- The earlier primary-database run before dev routing was pinned to `NEON_DATABASE_URL` was not audited; no claim that primary production data remained unchanged is made, and production state was not touched.
