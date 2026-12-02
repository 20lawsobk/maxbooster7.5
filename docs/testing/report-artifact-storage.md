# Large report storage

The exhaustive completion plan and launch gap register exceed Replit's
checkpoint file-size limit. Their JSON paths remain as small, versioned
pointers; the original content is stored in this project's private App Storage
bucket.

The archive command uses the configured private bucket and writes a
content-addressed, create-only object. Before replacing a local report with its
pointer, it pins the returned object generation and verifies the full readback
against the original byte count, SHA-256 and CRC32C. A failed upload or
verification leaves the local report intact. Readers fail explicitly if a
pointer cannot be resolved; they never substitute the pointer document for the
report.

Retrieve either report into a temporary file:

```sh
node scripts/testing/report-artifact-storage.mjs read reports/test-verification/completion-plan.json > /tmp/completion-plan.json
node scripts/testing/report-artifact-storage.mjs read reports/launch-readiness/current/gaps.json > /tmp/gaps.json
```

The Python launch-readiness audit, progress report and plan consistency check
resolve these pointers automatically. The generated reports remain private;
their object keys and integrity metadata do not grant public access.
