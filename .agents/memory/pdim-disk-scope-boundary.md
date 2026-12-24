---
name: PDIM ownership and transient generation work
description: User content belongs in PDIM; local scratch and MaxCore generation plans stay transient rather than becoming another durable source of truth.
---

Rule: "never use local disk for storage" in this app does not mean literal zero-disk-I/O. The governing distinction: FORBIDDEN is local disk (or, just as much, a database column) acting as the durable source of truth or a fallback source of truth for user-facing content — anything express.static-served from a local directory, any multer diskStorage result that gets read back later instead of being immediately forwarded to storage and deleted, any write-through/fallback path that persists content locally (or inlines it into the DB) when the real storage backend (PDIM, via storageService) fails or is slow. ALLOWED is purely ephemeral scratch: multer buffering a large upload to a temp path, ffmpeg intermediate files, a zip assembled in os.tmpdir(), PROVIDED the scratch file is always read once and handed to the storage backend, and always deleted afterward on both success and error paths, and the app never re-reads or serves that scratch copy as the answer. Internal/operational state (job-status caches, boot-time verification caches, audit/security logs, ML training-state files) is out of scope entirely — it is regeneratable process state, not user-facing content storage.

**Why:** a literal reading of "never touch disk" is both impossible (ffmpeg, multer, and zip libraries all require real file handles) and not what the underlying risk actually is — the risk is data loss / serving-from-an-ephemeral-container, which only applies to the DURABLE copy, not a consumed-and-deleted scratch copy.

**How to apply:** when auditing a code path against a "PDIM/storage-backend only" mandate, ask "if the container restarted right now, would this specific local file's disappearance lose or break anything a user relies on later?" If yes, it's a violation. If the file was already consumed and deleted before that point, it's fine.

### Account-owned generation requests

Rule: keep the full generation request and user-visible history in the requesting account's PDIM. MaxCore receives only the metadata needed to classify the work; request-rich plans stay in its transient process-memory whiteboard, while durable job records keep only bounded operational and result fields. Preserve the existing passive live-awareness systems. Process-local admission limits are not a distributed capacity guarantee.

**Why:** the owner asked for user-controlled request history without persisting full prompts and source context in MaxCore, and for request handling that does not trigger a synchronous awareness scan.

**How to apply:** before dispatching a generation request, persist it to the authenticated owner's PDIM and fail closed if that write fails. Keep MaxCore plans transient, reuse existing awareness, and describe replica-scale capacity as unverified until admission/job leases are distributed and load-tested.
