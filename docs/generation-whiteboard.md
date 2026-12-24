# Account-Owned Generation Whiteboard

## Shared contract

`external/maxcore/artifacts/ai-training-server/ai_model/generation/metadata_contract.json`
is the shared configuration for the app and MaxCore. It declares the supported
text, image, audio, and video routes; social-media and music domains; intent
categories; awareness modes; account request allowlist; and MaxCore privacy,
whiteboard, and admission limits.

The Node request-capture and awareness services, the MaxCore client, and the
Python MaxCore metadata validator load this file. Keep route, modality, domain,
intent, and awareness changes in this contract instead of maintaining separate
route tables.

## Request lifecycle

1. An authenticated app request is bound to its session owner. The app writes a
   bounded, credential-filtered request and its metadata to that owner's PDIM
   generation history before it contacts MaxCore or asks MaxCore for awareness
   context. If the account write fails, the app does not dispatch the request.
   Text inside nested multimodal input is kept as the account prompt; binary
   media payloads, credentials, and injected awareness output are not copied
   into that request record.
   A supplied request/idempotency ID is hashed with the authenticated owner and
   route so a retry updates the same history entry without exposing that ID.
2. The app uses one fair, bounded admission gate for the MaxCore client, the
   authenticated MaxCore proxy, and trusted internal generation dispatches. Its
   configured limits are 8 active generation slots, 2 per owner, 256 queued
   requests, 16 queued requests per owner, and a 30-second wait. An asynchronous
   job retains its slot until a terminal poll or confirmed cancellation/purge;
   abandoned job leases expire after four hours.
3. The app sends MaxCore only a small metadata envelope: schema version,
   account-owned request ID, domain, intent, output modality, and endpoint.
   MaxCore validates the envelope against the actual request path and planned
   modality.
4. MaxCore keeps the immutable generation plan and its metadata in the
   process-memory whiteboard while the job runs. The durable job journal keeps
   a safe descriptor, status, small operational fields needed for rendering and
   polling, and generated results or asset references. It omits the request-rich
   `intelligence` and control sections and redacts original prompts, source
   context, and media inputs. A few bounded output/job fields such as target
   platform, duration, tempo, format, or seed can remain when the renderer or
   polling contract needs them. The full request remains in the owner's PDIM
   history.
5. MaxCore reuses its existing live-awareness snapshots and background scanning
   systems. A generation request does not start a synchronous social-media or
   music-industry scan.
6. Terminal jobs clear their whiteboard entries. If MaxCore restarts while a
   job is active, the transient plan is unavailable; the job fails explicitly,
   and the account-owned request remains available for a user retry.

## Capacity and privacy boundaries

- The admission gate and whiteboard are process-local. The configured limits
  do not coordinate across app replicas and do not prove capacity for a
  150-million-user base. That requires distributed admission and job-lease
  coordination plus representative, measured load testing.
- The whiteboard holds at most 256 active plans in one MaxCore process. It is
  not a durable queue or a substitute for an account-owned request record.
- The account request history is bounded by the user's PDIM storage rules. The
  contract currently caps each serialized request at 4 KiB and the PDIM service
  retains at most 1,000 generation-history entries per owner.
- The privacy policy applies to new and updated job records. It does not
  retroactively rewrite older job files.
