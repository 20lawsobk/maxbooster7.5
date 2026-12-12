# Authenticated HTTP load simulation

Decision: **FAIL**

Artifact label: **sealed non-ML authenticated HTTP load; not full-stack or packed acceptance**

## Replay

`env -i PATH="$PATH" HOME=/tmp node scripts/readiness-assembled-acceptance.mjs --http-load`

Run started: 2026-12-12T21:58:41.115Z

Report generated: 2026-12-12T21:59:41.009Z

## Safety boundary

- The runner refuses inherited database, provider, token, key, secret, Sentry, Redis, and Node preload variables.
- The child receives an allowlisted environment, a generated one-run session secret, an ephemeral local PostgreSQL URL, and no provider credentials.
- The real application runs from a disposable working directory. PostgreSQL contains only a generated empty schema; no shared/live database or production data is read.
- A pre-import guard rejects non-loopback TCP/TLS (including direct Socket.connect), all UDP, and child processes. MaxCore local startup, fan delivery, ACME, DNS local startup, and clustering are explicitly off; none is counted as accepted.
- Chromium is intentionally not launched in explicit load-only mode; the default browser flow is unchanged.
- Temporary database, logs, credentials, and working files are removed after the bounded run.

## Executed evidence

```json
{
  "capacityAdmission": {
    "source": "/proc/meminfo MemAvailable and cgroup v2 memory.current, memory.max, memory.stat",
    "hostMemAvailableBytes": 15486029824,
    "cgroup": "unavailable",
    "effectiveAvailableBytes": 15486029824,
    "admissionRule": "minimum of host MemAvailable and raw cgroup headroom",
    "reclaimableAccounting": "file/inactive_file page cache and slab_reclaimable are reported only; none is added to raw cgroup headroom",
    "minimumAvailableBytes": 1610612736
  },
  "schemaGeneration": "pass",
  "postgres": "pass",
  "schemaManagedMigrations": [
    "0100_maxcore_cognitive_registry.sql",
    "0101_collaboration_rooms.sql"
  ],
  "appProcess": "started",
  "health": {
    "status": 200,
    "contentType": "application/json; charset=utf-8"
  },
  "readiness": "not_run",
  "frontend": {
    "status": 200,
    "contentType": "text/html; charset=utf-8",
    "bytes": 16374,
    "sha256": "ba5bb43c19ddf84d63a9f283e75fd62c3b8f96274c6f475dc965cd346dca6d68"
  },
  "authHttp": "not_run",
  "httpLoad": {
    "label": "source application HTTP simulation; not packed application acceptance",
    "admission": {
      "source": "/proc/meminfo MemAvailable and cgroup v2 memory.current, memory.max, memory.stat",
      "hostMemAvailableBytes": 15486029824,
      "cgroup": "unavailable",
      "effectiveAvailableBytes": 15486029824,
      "admissionRule": "minimum of host MemAvailable and raw cgroup headroom",
      "reclaimableAccounting": "file/inactive_file page cache and slab_reclaimable are reported only; none is added to raw cgroup headroom",
      "minimumAvailableBytes": 1610612736
    },
    "thresholds": {
      "minimumSuccessPercent": 99,
      "maximumP95Ms": 500,
      "maximumP99Ms": 1000
    },
    "settings": {
      "phases": [
        {
          "name": "steady",
          "workers": 10,
          "durationSeconds": 20
        },
        {
          "name": "spike",
          "workers": 20,
          "durationSeconds": 10
        }
      ],
      "accounts": 10,
      "sessions": 20,
      "pacingMs": 3000,
      "requestTimeoutMs": 15000,
      "maximumRequestBodyBytes": 1024,
      "appMaxOldSpaceMiB": 768,
      "overlappingRequestsPerVirtualUser": false,
      "percentileMethod": "nearest-rank over all completed request durations, including failures"
    },
    "callbacks": [
      {
        "name": "session-read",
        "method": "GET",
        "path": "/api/auth/me"
      },
      {
        "name": "project-read",
        "method": "GET",
        "path": "/api/projects"
      },
      {
        "name": "session-write",
        "method": "POST",
        "path": "/api/auth/heartbeat"
      },
      {
        "name": "project-write",
        "method": "POST",
        "path": "/api/projects"
      }
    ],
    "coverage": {
      "actualRegistrationAndLogin": true,
      "sessionRead": true,
      "csrfProtectedSessionWrite": true,
      "projectRead": true,
      "projectWrite": true,
      "projectWriteProbeStatus": 200,
      "missingCsrfRejected": true,
      "logoutSessionRevoked": true,
      "durableLoadGeneratorWorker": false
    },
    "phases": [
      {
        "name": "steady",
        "workers": 10,
        "configuredDurationSeconds": 20,
        "count": 70,
        "successful": 70,
        "failed": 0,
        "successPercent": 100,
        "p95Ms": 510.794487,
        "p99Ms": 544.681851,
        "durationDefinition": "all completed request durations, including failed requests"
      },
      {
        "name": "spike",
        "workers": 20,
        "configuredDurationSeconds": 10,
        "count": 80,
        "successful": 80,
        "failed": 0,
        "successPercent": 100,
        "p95Ms": 1018.313822,
        "p99Ms": 1045.062124,
        "durationDefinition": "all completed request durations, including failed requests"
      }
    ],
    "failures": [],
    "thresholdFailures": [
      "steady: p95 510.794487ms > 500ms",
      "spike: p95 1018.313822ms > 500ms",
      "spike: p99 1045.062124ms > 1000ms"
    ]
  },
  "browser": "intentionally skipped only for explicit --http-load mode",
  "egressGuard": "pass (external net.connect, direct Socket.connect, UDP, and child processes denied in preflight)",
  "cleanup": "pass",
  "acceptancePolicy": "registration enabled only in the isolated test database and process",
  "projectCrud": {
    "create": true,
    "read": true,
    "update": true,
    "delete": true,
    "missingVersion428": true,
    "staleVersion409": true,
    "crossOwnerReadUpdateDelete404": true,
    "deletedRead404": true
  }
}
```

## Sanitized failures

- HTTP load thresholds failed: steady: p95 510.794487ms > 500ms; spike: p95 1018.313822ms > 500ms; spike: p99 1045.062124ms > 1000ms

## Interpretation

- Application diagnostic tail (redacted):
el":30,"time":1797112776627,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:36 PM [express] GET /api/auth/me 200 in 325ms"}
{"level":30,"time":1797112776727,"pid":20136,"hostname":"l05k82vkqz","msg":"[97a630ec-d695-44e8-a551-93d030f039a7] POST /api/projects - 200 (449ms)"}
{"level":30,"time":1797112776728,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:36 PM [express] POST /api/projects 200 in 446ms"}
{"level":30,"time":1797112776809,"pid":20136,"hostname":"l05k82vkqz","msg":"[a919c63e-50be-4fb7-91c2-ad244d4ee79c] POST /api/projects - 200 (525ms)"}
{"level":30,"time":1797112776810,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:36 PM [express] POST /api/projects 200 in 526ms"}
{"level":30,"time":1797112776811,"pid":20136,"hostname":"l05k82vkqz","msg":"[de897ffc-ca97-42a0-9bca-5479ca309dc8] POST /api/projects - 200 (527ms)"}
{"level":30,"time":1797112776812,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:36 PM [express] POST /api/projects 200 in 527ms"}
{"level":30,"time":1797112776857,"pid":20136,"hostname":"l05k82vkqz","msg":"[aedddef5-e70c-4694-8d21-6250e8e7f6c3] POST /api/projects - 200 (560ms)"}
{"level":30,"time":1797112776857,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:36 PM [express] POST /api/projects 200 in 560ms"}
{"level":30,"time":1797112776866,"pid":20136,"hostname":"l05k82vkqz","msg":"[4d52e1c8-8618-418f-bdff-a3ecb62dbe34] POST /api/projects - 200 (568ms)"}
{"level":30,"time":1797112776867,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:36 PM [express] POST /api/projects 200 in 567ms"}
{"level":30,"time":1797112776869,"pid":20136,"hostname":"l05k82vkqz","msg":"[445ea164-3cf1-4f43-bc16-37a47db17dd8] GET /api/projects - 200 (584ms)"}
{"level":30,"time":1797112776870,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:36 PM [express] GET /api/projects 200 in 577ms"}
{"level":30,"time":1797112776877,"pid":20136,"hostname":"l05k82vkqz","msg":"[9c5bfcc2-3bac-40f6-b262-3ff7c87f643f] GET /api/projects - 200 (592ms)"}
{"level":30,"time":1797112776877,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:36 PM [express] GET /api/projects 200 in 586ms"}
{"level":30,"time":1797112776885,"pid":20136,"hostname":"l05k82vkqz","msg":"[3717855d-e917-43cd-983e-b117ca481940] GET /api/projects - 200 (601ms)"}
{"level":30,"time":1797112776886,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:36 PM [express] GET /api/projects 200 in 593ms"}
{"level":30,"time":1797112776906,"pid":20136,"hostname":"l05k82vkqz","msg":"[2dce1a23-3acf-402c-9f2c-38a5818fb77d] GET /api/projects - 200 (609ms)"}
{"level":30,"time":1797112776906,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:36 PM [express] GET /api/projects 200 in 605ms"}
{"level":30,"time":1797112776930,"pid":20136,"hostname":"l05k82vkqz","msg":"[3dde0e4a-36c7-4a85-b21d-77df85ba637f] GET /api/projects - 200 (628ms)"}
{"level":30,"time":1797112776930,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:36 PM [express] GET /api/projects 200 in 627ms"}
{"level":30,"time":1797112778043,"pid":20136,"hostname":"l05k82vkqz","msg":"[DnsApi] Starting authenticated loopback API on [REDACTED]:8080"}
{"level":40,"time":1797112778043,"pid":20136,"hostname":"l05k82vkqz","msg":"[DnsApi] Restarting after 2000ms (attempt 1); last error=spawn_failed"}
{"level":40,"time":1797112779282,"pid":20136,"hostname":"l05k82vkqz","ip":"[REDACTED]","msg":"Mutation without Origin: POST /api/projects"}
{"level":40,"time":1797112779287,"pid":20136,"hostname":"l05k82vkqz","ip":"[REDACTED]","msg":"Mutation without Origin: POST /api/projects"}
{"level":40,"time":1797112779365,"pid":20136,"hostname":"l05k82vkqz","ip":"[REDACTED]","msg":"Mutation without Origin: POST /api/auth/heartbeat"}
{"level":40,"time":1797112779371,"pid":20136,"hostname":"l05k82vkqz","ip":"[REDACTED]","msg":"Mutation without Origin: POST /api/auth/heartbeat"}
{"level":40,"time":1797112779375,"pid":20136,"hostname":"l05k82vkqz","ip":"[REDACTED]","msg":"Mutation without Origin: POST /api/auth/heartbeat"}
{"level":40,"time":1797112779376,"pid":20136,"hostname":"l05k82vkqz","ip":"[REDACTED]","msg":"Mutation without Origin: POST /api/projects"}
{"level":40,"time":1797112779382,"pid":20136,"hostname":"l05k82vkqz","ip":"[REDACTED]","msg":"Mutation without Origin: POST /api/projects"}
{"level":40,"time":1797112779383,"pid":20136,"hostname":"l05k82vkqz","ip":"[REDACTED]","msg":"Mutation without Origin: POST /api/projects"}
{"level":40,"time":1797112779384,"pid":20136,"hostname":"l05k82vkqz","ip":"[REDACTED]","msg":"Mutation without Origin: POST /api/auth/heartbeat"}
{"level":40,"time":1797112779386,"pid":20136,"hostname":"l05k82vkqz","ip":"[REDACTED]","msg":"Mutation without Origin: POST /api/auth/heartbeat"}
{"level":30,"time":1797112780006,"pid":20136,"hostname":"l05k82vkqz","hasSession":true,"hasUserId":true,"sessionPrefix":"80e29598","msg":"[Auth/me] Auth check"}
{"level":30,"time":1797112780012,"pid":20136,"hostname":"l05k82vkqz","msg":"[69fdccfe-9da0-4016-b18b-6d512062fa00] GET /api/auth/me - 200 (734ms)"}
{"level":30,"time":1797112780012,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] GET /api/auth/me 200 in 732ms"}
{"level":30,"time":1797112780032,"pid":20136,"hostname":"l05k82vkqz","msg":"[c27c45e7-68d8-49f1-931b-5180e25b75ee] POST /api/auth/heartbeat - 200 (748ms)"}
{"level":30,"time":1797112780033,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] POST /api/auth/heartbeat 200 in 748ms"}
{"level":30,"time":1797112780033,"pid":20136,"hostname":"l05k82vkqz","msg":"[5aba03a6-9a78-427a-8148-fd5945283132] POST /api/projects - 200 (757ms)"}
{"level":30,"time":1797112780033,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] POST /api/projects 200 in 757ms"}
{"level":30,"time":1797112780037,"pid":20136,"hostname":"l05k82vkqz","hasSession":true,"hasUserId":true,"sessionPrefix":"840174c5","msg":"[Auth/me] Auth check"}
{"level":30,"time":1797112780039,"pid":20136,"hostname":"l05k82vkqz","msg":"[dbef1d9e-69fa-4804-8011-22a0a6ad9ba7] POST /api/auth/heartbeat - 200 (755ms)"}
{"level":30,"time":1797112780039,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] POST /api/auth/heartbeat 200 in 755ms"}
{"level":30,"time":1797112780040,"pid":20136,"hostname":"l05k82vkqz","msg":"[c041486b-b949-4b71-9e10-3d9ebd5b44de] GET /api/auth/me - 200 (757ms)"}
{"level":30,"time":1797112780040,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] GET /api/auth/me 200 in 755ms"}
{"level":30,"time":1797112780043,"pid":20136,"hostname":"l05k82vkqz","msg":"[DnsApi] Starting authenticated loopback API on [REDACTED]:8080"}
{"level":40,"time":1797112780043,"pid":20136,"hostname":"l05k82vkqz","msg":"[DnsApi] Restarting after 2000ms (attempt 1); last error=spawn_failed"}
{"level":30,"time":1797112780049,"pid":20136,"hostname":"l05k82vkqz","msg":"[5de2664d-272c-4d7e-a4a7-bd0fa697e3d0] POST /api/auth/heartbeat - 200 (760ms)"}
{"level":30,"time":1797112780049,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] POST /api/auth/heartbeat 200 in 760ms"}
{"level":30,"time":1797112780057,"pid":20136,"hostname":"l05k82vkqz","msg":"[a62134de-19c4-483d-a640-5d967d59594f] POST /api/auth/heartbeat - 200 (762ms)"}
{"level":30,"time":1797112780057,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] POST /api/auth/heartbeat 200 in 762ms"}
{"level":30,"time":1797112780061,"pid":20136,"hostname":"l05k82vkqz","msg":"[d33a068b-27ca-405d-a0b1-c2ee295cdfcc] POST /api/projects - 200 (783ms)"}
{"level":30,"time":1797112780061,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] POST /api/projects 200 in 783ms"}
{"level":30,"time":1797112780062,"pid":20136,"hostname":"l05k82vkqz","hasSession":true,"hasUserId":true,"sessionPrefix":"1457ac04","msg":"[Auth/me] Auth check"}
{"level":30,"time":1797112780064,"pid":20136,"hostname":"l05k82vkqz","msg":"[1ad27000-fd17-4d7c-945e-9cf1be2c823a] GET /api/auth/me - 200 (776ms)"}
{"level":30,"time":1797112780064,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] GET /api/auth/me 200 in 775ms"}
{"level":30,"time":1797112780073,"pid":20136,"hostname":"l05k82vkqz","msg":"[9c17e69a-d3ff-4577-9b8a-0d4ec498d2f7] POST /api/auth/heartbeat - 200 (776ms)"}
{"level":30,"time":1797112780073,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] POST /api/auth/heartbeat 200 in 776ms"}
{"level":30,"time":1797112780075,"pid":20136,"hostname":"l05k82vkqz","hasSession":true,"hasUserId":true,"sessionPrefix":"1afc9c25","msg":"[Auth/me] Auth check"}
{"level":30,"time":1797112780080,"pid":20136,"hostname":"l05k82vkqz","msg":"[2a8d9776-75ee-45d8-8cd9-fe506bd9555b] GET /api/auth/me - 200 (785ms)"}
{"level":30,"time":1797112780080,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] GET /api/auth/me 200 in 784ms"}
{"level":30,"time":1797112780080,"pid":20136,"hostname":"l05k82vkqz","hasSession":true,"hasUserId":true,"sessionPrefix":"03c5ca4d","msg":"[Auth/me] Auth check"}
{"level":30,"time":1797112780083,"pid":20136,"hostname":"l05k82vkqz","msg":"[15fb2d8b-fe3a-4fbe-a0ab-79fbfc80456c] GET /api/auth/me - 200 (787ms)"}
{"level":30,"time":1797112780083,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] GET /api/auth/me 200 in 787ms"}
{"level":30,"time":1797112780118,"pid":20136,"hostname":"l05k82vkqz","msg":"[6cab01e4-1e2f-4661-aadf-8292e3fcbcfa] GET /api/projects - 200 (840ms)"}
{"level":30,"time":1797112780119,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] GET /api/projects 200 in 838ms"}
{"level":30,"time":1797112780127,"pid":20136,"hostname":"l05k82vkqz","msg":"[9f46127d-12b7-4b10-ae8f-284514450f12] GET /api/projects - 200 (847ms)"}
{"level":30,"time":1797112780128,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] GET /api/projects 200 in 846ms"}
{"level":30,"time":1797112780128,"pid":20136,"hostname":"l05k82vkqz","msg":"[79540cf9-d141-4b61-9523-22580cdcb586] GET /api/projects - 200 (848ms)"}
{"level":30,"time":1797112780129,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] GET /api/projects 200 in 848ms"}
{"level":30,"time":1797112780306,"pid":20136,"hostname":"l05k82vkqz","msg":"[471d20e1-eb57-4467-9be6-50958ce1ebe7] POST /api/projects - 200 (1012ms)"}
{"level":30,"time":1797112780306,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] POST /api/projects 200 in 1012ms"}
{"level":30,"time":1797112780309,"pid":20136,"hostname":"l05k82vkqz","msg":"[c9e05c96-510f-4540-ba7c-aa65f37ccc2f] POST /api/projects - 200 (1016ms)"}
{"level":30,"time":1797112780309,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] POST /api/projects 200 in 1016ms"}
{"level":30,"time":1797112780313,"pid":20136,"hostname":"l05k82vkqz","msg":"[b98b50ff-1367-4cb4-9b83-01573d146578] POST /api/projects - 200 (1019ms)"}
{"level":30,"time":1797112780313,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] POST /api/projects 200 in 1019ms"}
{"level":30,"time":1797112780319,"pid":20136,"hostname":"l05k82vkqz","msg":"[08196dc0-2e6e-42e2-94b9-594677c468ec] GET /api/projects - 200 (1024ms)"}
{"level":30,"time":1797112780319,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] GET /api/projects 200 in 1023ms"}
{"level":30,"time":1797112780332,"pid":20136,"hostname":"l05k82vkqz","msg":"[25bc1a58-af28-443e-a228-83b236c0d334] GET /api/projects - 200 (1039ms)"}
{"level":30,"time":1797112780333,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] GET /api/projects 200 in 1037ms"}
{"level":40,"time":1797112780340,"pid":20136,"hostname":"l05k82vkqz","ip":"[REDACTED]","msg":"Mutation without Origin: POST /api/auth/logout"}
{"level":30,"time":1797112780623,"pid":20136,"hostname":"l05k82vkqz","msg":"[9cf3bcf2-3384-457b-8acd-092bf36791d8] POST /api/auth/logout - 200 (289ms)"}
{"level":30,"time":1797112780624,"pid":20136,"hostname":"l05k82vkqz","msg":"9:59:40 PM [express] POST /api/auth/logout 200 in 289ms"}
{"level":30,"time":1797112780766,"pid":20136,"hostname":"l05k82vkqz","msg":"[Session] No userId in session for /api/projects, cookie present: true, session exists: true"}

- A 200 liveness response alone is not treated as readiness. Frontend acceptance requires a real HTML response after the production static handler is active.
- `frontend` records the raw production HTML response; `browser` separately records JavaScript hydration and the real browser form/session journey.
- This result does not disable a failed critical readiness dependency or relabel degraded provider behavior as a pass.
- Passing load thresholds proves only this bounded source-app/ephemeral-PostgreSQL run. It does not prove PDIM, MaxCore, a packed artifact, production capacity, or provider acceptance.

## Still untested

- authenticated business journeys beyond login/session/logout, project CRUD, preferences persistence, workspace ownership/list rendering, and press-kit form/publish/cache/unpublish checks
- provider sandbox delivery, OAuth, webhooks, messaging, push, email, social posting, and DSP contracts
- real-money payment, payout, refund, royalty, and financial reconciliation
- production-source restore/upgrade/rollback and durable backup recovery
- local MaxCore inference/model behavior (the only MaxCore implementation; intentionally not started in this bounded non-ML drill)
- Redis/PDIM loss recovery, soak, multi-process clustering, DNS/TLS, browser UI, and packed cold-image startup
