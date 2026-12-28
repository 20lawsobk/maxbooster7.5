---
name: Worker supervision
description: How application workers are replaced without a gap, and the traps found while building it
---

`server/clusterWorkerPool.ts` owns every fork. Workers talk to the primary through `server/lib/workerVitals.ts`: `worker:alive` every 5 s, `worker:listening`, `worker:ready` (all routes registered), `worker:closing`, `worker:fault`.

**Traps:**
- Workers bind with `reusePort: true`, so Node never emits the cluster `listening` event. The former rolling restart waited for it: the old worker was never retired and both kept running background jobs.
- A worker opens its port long before its routes exist. While another worker serves, a new one gets `WORKER_LISTEN_WHEN_READY=1` and opens the port only when it is ready; otherwise visitors would hit a half-started worker.
- With one worker, its exit left the port closed until the next one had loaded. The primary now takes the port back in between (`clusterPortHandoff.ts`).
- `httpServer.close()` waits for live streams and sockets, which never end. It is limited to 5 s, or the queues and the store never get their turn before SIGKILL.
- A frozen process ignores SIGTERM; only SIGKILL ends it.

**How to apply:** fork only through the pool. New long-lived helpers need a supervisor that also notices "alive but not answering".
