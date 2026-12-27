# Running and understanding Max Booster tests

The complete source index is [catalog.md](catalog.md). It documents every
canonical test file, its purpose, case labels, command, working directory and
prerequisites. [results.md](results.md) records the actual rerun, including
failures, skipped cases and work that could not run. A source index is not a
coverage percentage or evidence of a passing test.

[Measured completion](measured-progress.md) documents `npm run test:progress`.
It derives percentages from exact accepted work and coverage counters, retains
historical results after source changes, and never estimates implementation
completion from source presence.

## Current assessment — 2026-12-18

The current report is [PRODUCTION_READINESS_2026-12-18](../PRODUCTION_READINESS_2026-12-18.md).
The final clean repository preflight inventoried 26,447 tracked paths on
`248d9b1`; its behavior-input SHA-256 is
`eb18b6bec95b24afa1ccec8fb8223dc4a9147b0457b8f847168b63cdd8cb23be`. The broad
full sweep ran 2026-12-18 but is **not a source-stable pass**: the Replit
workspace rewrote `.replit` during root-CI startup, adding `53 → 3001` and
removing private-port flags. Repeated attempts reproduced the rewrite, including
inside a network namespace. The final development config was restored and its
focused tests pass; all full-sweep group results remain diagnostic.

The current-source register has 81 routes, 8,439 interactions, 3,053 backend
registrations, 940 frontend API contracts and 34,552 required checks. Every
check remains unverified; the launch audit reports 81 Red pages, zero Green,
7,455 plan issues, 7,436 unresolved business references, 19 stale page analyses
and 9 invalid evidence links. The full sweep measured 15.42% lines, 15.26%
statements, 10.62% functions and 11.23% branches, with 241 parser exclusions;
the 100% release target remains unmet.

After fixes, `npm run check` and `npm run lint` pass. The new single root
`vitest.coverage.config.ts` is covered by two root/profile regressions; focused
Replit configuration tests pass 9/9. The Python awareness-curriculum file that
timed out in the full run passed a separate 12/12 retry. A current isolated
PostgreSQL+PDIM recovery receipt is retained. Fresh dependency and SAST scans
report zero findings; HoundDog reports one synthetic-test CRITICAL and 13 LOW
observations. The configured production-build workflow has not run.
The active `deploy/build.sh` did pass in a disposable worktree on `248d9b1`,
with all nine required artifacts present; this does not establish a successful
published build or application runtime.

Read-only deployment metadata reports an active public VM but
`hasSuccessfulBuild=false`; the application workflow is failed. **Production
readiness remains NO-GO.** Do not treat the October 28 master, a route render,
isolated recovery, or any passing subset as current release approval.

The [current validation summary](results.md) and
[launch gates](global-launch-readiness.md) distinguish verified local scopes
from source-drift, provider, device, production and acceptance blockers. Earlier
source-bound results remain available in the historical reports linked below.

The single entry point is `npm run test:master` (`test:all` is the same command).
It discovers the current tests, runs all supported isolated groups, measures
code coverage, builds a source register of pages, API handlers and UI controls,
and produces a prioritized [fix checklist](remediation.md). The actual generated
tasks are in `reports/test-verification/remediation.md`; the platform register is
`reports/test-verification/platform-register.md`.
The focused `npm run test:runtime-contracts` lane caps Node test-file concurrency
at two because several cases inventory the full repository; this avoids
resource contention that previously timed out read-only Git probes.

The current [completion plan](completion-execution-plan.md) orders remaining
work. The [complete platform work ledger](platform-completion-plan.md) includes
every routed page, all its sections and backend dependencies, shared controls,
all declared backend processes, cross-platform clients and operational work.
Its generated page ledgers and machine inventory retain every item rather than
sampling a few areas. [Launch gates](global-launch-readiness.md), [release rehearsal](release-rehearsal.md)
and the [migration procedure](storage-release-runbook.md) distinguish source
verification from deployment and global-capacity evidence.

Start with the [Max Booster reverse-tournament roster](reverse-tournament-roster.md):
the #1 scope is the whole product, then user journeys break down into measurable
page, control, route, service, and subsystem leaves. Use the
[functional user-journey test template](functional-journey-template.md) for
each leaf. Parent status stays open until every required child has current,
exact evidence.

## Bounded repository verification

`npm run dev` first runs the bounded `dev` mode in
`scripts/testing/repository-verification.mjs`. It performs the repository
preflight, then runs source-bound completion learning, the bounded repository
understanding dossier, and the checked-in Atlas policy before starting the
existing `scripts/start-dev.sh` launcher. The dossier and Atlas reports are
advisory and do not edit source or change readiness; a failed preflight still
prevents the launcher from starting.
The preflight inventories every Git-tracked path, records file type and
lifecycle, hashes source/configuration/test inputs, checks the startup contract
and required local tools, and verifies that inputs did not drift while it ran.
The static understanding and Atlas stages use the existing file and byte
bounds; they do not read credential values, contact providers or production,
apply migrations, build artifacts, or repair files. Learning persistence may
write only to its configured private App Storage namespace and reports
unavailable durability explicitly.
Clean tracked inputs are bound to their Git object IDs, while modified and
untracked input bytes receive SHA-256 hashes; the complete inventory and report
also have SHA-256 receipts.

The standalone `preflight` mode remains available for checks without the
additional analysis. Reports and the full machine-readable inventory are retained in a unique
`.local/repository-verification/runs/` directory. Each report has a SHA-256
integrity receipt and separate source-revision, full-inventory, behavior-input,
and dirty-input identities. Source files and tests are explicitly marked
`UNVERIFIED` by inventory alone; generated files, archives, reports, and docs
remain separate lifecycle categories with a reason when behavior testing does
not apply. No prior result is reused as current evidence.

To run the existing comprehensive local groups explicitly, use:

```sh
npm run verify:repository
```

This wraps `scripts/testing/run-all.py`, which runs its selected groups
sequentially with its existing per-command deadlines and retained output. It
then runs `scripts/testing/launch-readiness-audit.py` against that run's fresh
register and plan in the same isolated output directory. The controller applies
a four-hour test-run bound plus a three-minute audit bound, terminates the owned
process group on timeout/interruption, records every group result, and checks
the relevant source identity before and after execution. This command is
intentionally not part of `npm run dev`.

Provider, destructive, specialized-hardware/device, and production/deployment
acceptance is never inferred or silently included. Those checks remain
explicitly `BLOCKED` until separately authorized and run against owned,
isolated resources. A passing finite report means only that its listed checks
passed for the recorded inputs; overall product readiness remains
`UNVERIFIED`, not a percentage or production certification.

### Applying a bounded completion fix plan

Both `npm run dev` and `npm run completion:execute` use the same
`scripts/testing/repository-verification.mjs` controller: dev uses its bounded
`dev` mode, while the completion command selects explicit plan execution.
Starting the app never applies source edits.

The completion runner can apply an explicitly prepared, source-bound patch
manifest and then run its allowlisted local checks. It does **not** translate
free-form remediation prose into code, mark unrelated work complete, or claim
whole-product readiness. A human or a separately reviewed implementation
process must first create the exact patch manifest.

Plan schema version 1 requires the exact Git revision and behavior-input hashes,
one or more `replace` or `add` file changes with before/after SHA-256 values
and complete replacement text, and at least one local check from `check:server`,
`check:client`, `lint`, `test:runtime-contracts`, `test:unit` or `test:ci`.
Plans are limited to 50 files and 10 MiB. They cannot target secrets, generated
directories or symlinks, use path traversal, include credential-like material,
delete files, or execute arbitrary shell commands.

A dry run validates plan structure, repository identity and target hashes
without editing files:

```sh
npm run completion:execute -- --plan .local/completion-fix-plan.json
```

Applying requires a clean worktree, an exact source match, and the SHA-256 of
the reviewed plan:

```sh
sha256sum .local/completion-fix-plan.json
npm run completion:execute -- \
  --plan .local/completion-fix-plan.json \
  --plan-sha256 <reviewed-plan-sha256> \
  --apply
```

The executor backs up replaced files, journals each change, applies the patch
set, and keeps it only when every required command passes and all result hashes
remain unchanged. A failed or interrupted verification triggers hash-guarded
rollback; incomplete rollback is reported rather than hidden. Backups, logs,
journal and integrity-sealed report are stored under the ignored
`.local/repository-verification/completion-runs/` directory. Local verification
is reported as `APPLIED_VERIFIED`, never as `productionReady`; providers,
deployment, hardware, real-account journeys and work omitted from the plan
remain unverified or blocked.

### Cross-run completion learning

Every preflight, full verification and completion-plan result is passed to the
proposal-first learner. It stores a compact, integrity-sealed local observation
under `.local/repository-verification/learning/observations/` and writes a
`learning.json` beside that run's report. The dev controller attempts to persist
observations in a dedicated `completion-learning-v1` namespace under the
configured private App Storage bucket, separate from PDIM's own namespace. It
reports `VERIFIED` only after authenticated write and recovery readback succeed.
Writes use the generation-fenced PDIM journal, immutable
SHA-256-addressed objects, bounded backfill, checkpointing, and full recovery
readback before the report says `VERIFIED`. A storage or readback failure stays
visible as `BLOCKED` or `DEGRADED`; the local record remains usable, but is not
described as durable across workspace loss. The durable store keeps at most
2,000 active observations and preserves an explicit truncation flag.

It learns recurring failing check families and remembers exact plans whose
named local checks passed. For a full run, it imports detailed remediation items
only when the launch audit reports fresh source evidence, the runner confirms
its inputs did not change, and the remediation artifact's recorded hash matches
that run's platform register. It surfaces source-bound steps as review proposals
and points to the complete remediation artifact; a prior verified plan is never
replayed automatically.

### Repository understanding and failure context

`npm run completion:understand` builds a bounded local dossier of source hashes,
static TypeScript/JavaScript imports and exports, conservative Python import and
route references, literal HTTP route candidates, package-script entrypoints,
direct test references, and context for non-passing verification checks. It
records impact and coverage candidates with their exact source evidence,
confidence, and uncertainty. The dossier is written with private permissions
only under `.local/repository-verification/understanding/`; its compact index
points to hash-listed module-detail shards so large repositories stay within
bounded report sizes. Source text, raw logs, and credentials are not written or
sent to a model or external service.

Both `npm run dev` and an explicit `npm run verify:repository` full run create
and bind this dossier to the same Git revision and source-input identity before
adding its evidence to proposal-first learning. If sources drift or the report
cannot be matched, the dossier is blocked or marked stale and is not used to
rank proposals. Static import/route/test references are candidates, not proof of
runtime reachability or executed coverage. Truncation and parser errors lower
the dossier's completeness and candidate confidence.

The dossier improves reading and analysis; it does not edit application files.
Accepted findings remain review packets. All source writes still require a
separately authored, source-hash-pinned plan through
`npm run completion:execute`, its allowlisted verification checks, and its
rollback journal.

### Atlas repository operating language

`npm run atlas -- run atlas/production.atlas` executes a local, bounded
repository-audit plan. Atlas treats the repository as the subject and supports
static scan, component-signal discovery, dependency and feature-path mapping,
missing/unfinished candidates, intent heuristics, subsystem checks, and
measurable policy rules. `read file "path"` and `read symbol "name"` return
hash-bound declarations, imports, routes, relationships, and test references;
they do not copy source bodies into reports. `draft repair plans` produces
private packets with evidence, uncertainty, impact rank, related tests, and
the exact proposal identifiers used by completion review. These packets have
empty executable changes and cannot edit the app. The checked-in
`atlas/production.atlas` plan requests two source-hash comparisons and stops
early when the repository input manifest is stable.

Atlas is a restricted declarative language, not a shell or general-purpose
programming language. Its files cannot execute commands, mutate application
source, or trigger fixes. It writes private reports only under
`.local/repository-verification/atlas/`. Static function/call/route and path
links include evidence and uncertainty; path groups are not treated as
authoritative product features. A policy metric without a fresh measured value
is `UNVERIFIED`, never a guessed pass. In particular, broad coverage,
documentation, security, and performance percentages require dedicated
measured evidence before `ProductionReady` can pass. Source repairs remain
proposal-first: accept a proposal with `npm run completion:review -- decide`,
prepare its non-executable packet with `npm run completion:review -- prepare`,
then submit an authored, reviewed, source-hash-pinned plan to
`npm run completion:execute`. Atlas never approves proposals or generates
application-file patches by itself.

### Competitor benchmark evidence

`docs/testing/competitor-evidence.json` contains a dated public-source snapshot
for studio, songwriting, distribution, social publishing, outreach,
advertising, and dashboard/analytics. It records first-party claims from
BandLab, Hookpad, LANDR, Buffer, Mailchimp, Google Ads, and Chartmetric. These
are marketing statements, not independent product tests. DistroKid was not
included because its public page presented a bot challenge; no claim was
inferred from that response.

A full audit can attach source-bound measurements to a check using
`benchmarkAreaIds` and `benchmarkMeasurements`. A comparison is accepted only
when a passing current-run check provides the same metric identifier, unit, and
scope as the reference. A feature check alone cannot establish superiority.
Missing or stale evidence becomes a `NEEDS_REVIEW` proposal, and the learner
never changes source or claims Max Booster is production-ready. The search and
scrape callbacks returned HTTP 402 during this snapshot, so only directly
reachable official pages were used. The snapshot expires after 30 days and
must be refreshed before it can support current comparisons.

The learner does not retain raw command output or logs, does not modify source,
and does not change the app's readiness state. The `dev` mode performs finite,
bounded analysis on startup; it is not an infinite repair loop. Corrupt,
oversized, stale, or unavailable history is surfaced explicitly rather than
silently treated as complete. `npm run dev` runs that bounded analysis before
the application launcher; it does not start the continuous loop or edit files
during startup. History reads
are bounded to 2,000 records and 64 MiB, with an 8 MiB per-record limit. The
learner retains at most 2,000 failing checks and 5,000 remediation references
per event, emits at most 500 check proposals plus 200 detailed remediation
proposals, and reports omitted counts. Benchmark gap proposals are separate.

### Continuous production-readiness loop

`npm run completion:loop` runs only against a worktree explicitly marked as an
isolated copy. Initialize the existing isolated worktree once, then start the
loop from the primary checkout:

```sh
npm run completion:loop -- --initialize-isolated \
  --root .local/isolated-dev-20261117T144245Z --source-root "$PWD"
npm run completion:loop -- --root .local/isolated-dev-20261117T144245Z
```

The default loop runs the full local verification and repeats every 15 minutes
until a fresh full report and its matching learning report pass every gate, or
the operator cancels with SIGINT/SIGTERM. State and cycle receipts are retained
under the isolated worktree's ignored `.local/repository-verification/completion-loop/`
directory; rerunning resumes the recorded cycle count and re-verifies before
accepting readiness. A concurrent loop is rejected. `--max-cycles N` is
available for controlled tests and exits with `LIMIT_REACHED`, never success,
when readiness remains unverified. Development mode is allowed only with a
finite cycle limit.

The loop derives its separate readiness result from the sealed full report and
matching learning summary; it does not trust the reports' legacy
`productionReady: false` / `UNVERIFIED` fields as inputs to that calculation,
and it never rewrites those reports. The derived gate requires a clean
source-drift receipt, a complete successful full runner, every check and
external prerequisite passing, no skipped checks, a complete source-bound
dossier and passing Atlas policy, current remediation with no unresolved items,
and no open or omitted proposals. It launches no application services and
receives no application credentials. This separate command is intentionally
not wired into `npm run dev`, so an incomplete readiness audit cannot prevent
the app from starting.

The loop uses the existing `completion-executor.mjs` as its only source writer.
It can apply a deterministic patch only when a registered rule proves an exact
source mismatch, binds the rule to a current integrity-verified report and
learning record, runs the named failing test, and emits a source-hash-pinned
executor plan. The initial rule corrects the known stale `npm run dev` contract
assertion; it changes no application behavior. The executor still enforces its
path/check allowlists, clean-worktree requirement, byte backups, write
readback, verification, and rollback. Each evidence identity is attempted at
most once, including after a restart. Unsupported or ambiguous findings remain
proposals; free-form instructions are never converted into code. A dirty
worktree blocks application rather than being overwritten.

### Rule-based local code audit and repair

`npm run code:audit` runs the deterministic production audit plus a versioned
capability registry. The registry lists the checks and their language/path
scope, evidence, repair status, and required verification. Audit findings show
safe evidence fingerprints and source identities rather than raw source
diagnostics. Semantic correctness, data/control flow, concurrency, compiler
and framework checks, dependency advisories, and runtime/provider/deployment
behavior are explicitly unsupported; this is not an exhaustive programming
audit.

Run the workflow only in a worktree marked by the existing isolated-copy
initializer. From the primary checkout:

```sh
mkdir -p .local
git worktree add --detach .local/code-audit-worktree HEAD
npm run completion:loop -- --initialize-isolated \
  --root "$PWD/.local/code-audit-worktree" --source-root "$PWD"
npm run code:audit -- --root "$PWD/.local/code-audit-worktree"
```

The report, targeted-test evidence, and any generated plan are stored privately
under `.local/repository-verification/rule-based-audit/` inside that worktree.
Only one exact registered repair currently exists: synchronizing a stale
development-launcher assertion when its uniquely matched targeted test proves
the mismatch. Other findings require review. To apply that plan, use the exact
SHA-256 reported by the audit:

```sh
npm run code:audit -- --root "$PWD/.local/code-audit-worktree" \
  --apply --plan-sha256 <reviewed-plan-sha256>
```

The command re-runs the audit and targeted test, rejects dirty or changed
source, and delegates the patch to `completion-executor.mjs`. The executor
requires an allowlisted passing check and handles backups, replay, and
rollback. The audit workflow makes no model or network calls and never writes
application source itself. It does not assess production readiness.

For a separately reviewed proposal plan, supply its exact plan hash to the loop:

```sh
npm run completion:loop -- --root .local/isolated-dev-20261117T144245Z \
  --approved-plan .local/repository-verification/plan-drafts/<run>/<plan>.json \
  --plan-sha256 <reviewed-plan-sha256>
```

Prepared schemaVersion 0 drafts are not executable. The supplied manifest must
be a complete schemaVersion 1 plan with a current accepted-proposal link. It is
applied once through the same executor, then the loop runs fresh verification.

### Reviewing completion proposals

Review decisions can be listed and recorded against one integrity-verified run:

```sh
npm run completion:review -- list --run-dir .local/repository-verification/runs/<run-id>
npm run completion:review -- decide \
  --run-dir .local/repository-verification/runs/<run-id> \
  --proposal-id <proposal-id> \
  --decision accept-for-plan
```

Supported decisions are `accept-for-plan`, `defer`, `reject`, and `reopen`.
They are immutable, integrity-sealed, bound to the exact report and source
identity, and mirrored locally with private permissions. When the configured
private App Storage bucket is available, a decision is acknowledged only after
its isolated generation-fenced journal has committed and recovery readback
verifies it. The journal has its own
`completion-proposal-decisions-v1` namespace; it does not write PDIM's HEAD or
data namespace. If configured storage cannot be verified, no approval is
acknowledged or written as local-only. Without a configured bucket, the CLI
labels decisions `LOCAL_ONLY`, and they are not durable across workspace loss.
Bucket recovery restores decision records, but linked execution still requires
the original verified run report and proposal summary to be present locally;
missing evidence blocks the approval rather than being reconstructed.
A decision applies only while that complete source identity remains unchanged.
Conflicting, incomplete, or branched chains degrade feedback and block linked
execution. `accept-for-plan` means
only that a non-executable review packet may be prepared:

```sh
npm run completion:review -- prepare \
  --run-dir .local/repository-verification/runs/<run-id> \
  --proposal-id <proposal-id>
```

The packet has `schemaVersion: 0`, empty changes/checks, and cannot be passed as
an executable plan. It preserves the accepted proposal's source evidence and
includes the exact `proposalLink` object the executor will validate if the
reference is added to an authored plan. The executor rejects superseded,
missing, or source-mismatched approvals before changing files. Only an
integrity-sealed executor report with every named change present and every
required check passing is recorded as a verified resolution; failed or rolled
back attempts remain unresolved. It never writes application source or runs
the executor. Bucket-backed history is recovered and checked on subsequent
workflow starts; the local mirror is not treated as the durable authority.

Internal whole-product readiness remains based on the current full-run audit.
Competitor evidence status is deliberately separate from product readiness.
The current snapshot provides a dated reference set, but no current Max Booster
source-bound measurements have been attached, so the current overall result is
`EVIDENCE_GAPS`, not a head-to-head win. Public webpages are not treated as
product-training permission, and passing a local subset never means Max
Booster is production-ready.

## Current source snapshot — 2026-12-18

The [current production-readiness assessment](../PRODUCTION_READINESS_2026-12-18.md)
supersedes the dated evidence summarized below. The final clean preflight on
`248d9b1` binds behavior inputs to SHA-256
`eb18b6bec95b24afa1ccec8fb8223dc4a9147b0457b8f847168b63cdd8cb23be`. The
current register has 81 route declarations, and the regenerated completion plan
keeps every route and work dimension open where evidence is missing: 34,552
required checks are unverified; all 81 pages are RED. The 2026-12-18 full
verification attempt is not source-stable because root-CI startup rewrote
`.replit`; its group results are diagnostic only. The October 28 counts and
receipts in this file remain historical; they are not current-source acceptance.

The [seven-level critical path](launch-critical-path.md) extends that plan;
the [launch audit](launch-readiness-audit.md) supplies the complete status,
feature/gap/dependency registers, explicit domain pass/fail criteria and
machine roadmap. The October 28 snapshot retained 80 declarations, 2,162
sections, 12,972 dimension steps and 53,020 work items. Its refreshed
matrix remains 80 Red/zero Green, with unknown implementation completion left
unknown. The completed 10d master has matching unchanged current inputs and
failed coverage/feature-evidence gates. Historical Node/cold receipts retain
their own scopes. Reporting regressions and the 133 focused source-binding
checks test evidence machinery; they are not product acceptance. The initial independent review's stale-input
failure remains retained until a new versioned review validates fresh outputs.

The full run closes successfully only when its tests and strict evidence gates
are clear. Missing dependencies, missing test coverage, failed assertions and
unverified provider/hardware journeys stay visible. There is no reviewer
signature or human approval requirement: check mappings link automated test
evidence to the feature contract. [Platform coverage](platform-coverage.md)
explains those boundaries.

The requested JavaScript/TypeScript target is 100% of lines, statements,
functions and branches. The single root coverage config uses 20% minimums for
routine line, statement and function runs; the separate 100% certification
target remains unmet and is not enforced by those routine thresholds. The
current measured platform run is in the readiness report. The
[coverage batches](completion-execution-plan.md) order meaningful
business, failure and recovery checks; do not lower the target or remove
uncovered source to obtain a passing report. Python/native execution and actual
provider/deployment journeys remain separately measured requirements.
The [producer implementation plan](coverage-producer-implementation-plan.md)
documents compatible instrumentation for existing Node, application HTTP and
browser execution. Source identity and map compatibility must be verified
before merging; adding percentages or copying counters between different maps
is not valid combined coverage.
The first [standalone Node producer](node-coverage-producer.md) documents its
commands, retained artifacts, failed attempts and current unmerged scope.
The [compatibility trace](coverage-compatibility-trace.md) identifies confirmed
compiler-helper attribution defects that must be repaired before merging.
The [mapping trace](mapping-blocker-trace.md) retains all 130 original unresolved
entries and the 40 newly exposed unmounted declarations. The implemented nested
prefix/finite-template fixes replace four incorrect backend records with six
concrete records; no handler acceptance is inferred from inventory correction.
Focused instructions cover [account analytics](account-analytics.md),
[monitoring alert outcomes](monitoring-alerts.md), and
[current-format SQL/PDIM recovery](current-storage-joint-recovery.md).
Each identifies actual implementations, fixture boundaries, case purposes,
commands and the remaining deployed acceptance scope.
Additional instructions cover [Python assertion oracles](test-oracle-review.md),
[actual Electron ASAR/native-loader checks](electron-asar-module-acceptance.md)
and the [historical 80-route accessibility requirements](accessibility-launch-audit.md).
The shared-navigation regression's nine actual Chromium leaf passes apply to
its declared controls and fixture. The two added startup diagnostics verify
fixture failures, not additional product accessibility. The
[sealed-startup instructions](../../reports/accessibility-audit/2026-10-28-sealed-startup/README.md)
retain the exact nested failure and correction. Static reachability to 47 declarations
does not certify those pages or all WCAG criteria. Actual packaged Zod,
TensorFlow, Sharp and bcrypt operations pass their native-loader scope; the
credential-free full child reaches the expected private configuration guard.
That result neither certifies configured GUI/sidecar/database readiness nor
indicates that the already configured Replit keys are missing.
The platform coverage configuration also runs `tests/coverage/*.test.ts` with
real disposable PostgreSQL. These reuse the Node suites' business assertions
while importing production TypeScript directly for instrumentation. Shared
`tests/contracts/helpers-*` files are support modules; run either documented
entrypoint, never those helpers alone. Their overlapping assertions are labeled
separately rather than summed as additional feature coverage.

## Prepare the tools and dependencies

Use the prepared Node 22 runtime, at least 22.12 (recorded run: 22.23.3), npm 10, pnpm 10,
Python 3.12+, PostgreSQL server tools (`initdb`, `pg_ctl`, `postgres`, `psql`),
native Redis, Chromium, FFmpeg, espeak-ng with its data files, OpenSSL,
tar/xz/zstd, Git, Go 1.26.6 and Rust 1.93.1 with Cargo, and .NET 9 SDK for the
local Anthropic SDK tests. Run disposable PostgreSQL fixtures as a non-root OS
user. Put these executables on `PATH`.
`replit.nix` declares the main system tools; the cloud environment may use
extracted binaries and require their `LD_LIBRARY_PATH` as well.

Install JavaScript dependencies from all five independent lock graphs:

```sh
npm ci
npm --prefix dns-os ci
npm --prefix tls-proxy ci
pnpm --dir external/maxcore install --frozen-lockfile
pnpm --dir external/pdim install --frozen-lockfile
```

Prepare a separate Python test environment. CPU PyTorch suffices for the
bounded kernel/training fixtures; downloading production model weights is not
part of this setup.

```sh
python3 -m venv .local/test-venv
.local/test-venv/bin/python -m pip install torch==2.13.0 --index-url https://download.pytorch.org/whl/cpu
.local/test-venv/bin/python -m pip install -r scripts/testing/requirements.txt
```

The portable-runtime isolation suite additionally requires the actual
`python_runtime/bin/python3` from the project's verified runtime preparation or
prepared Python capsule. A virtualenv/host Python is not a replacement for that
test. Its absence is reported as a missing prerequisite. See
`script/prepare-runtime.ts`, `script/lib/portablePython.mjs` and
`tests/portable-python-isolation.test.mjs`.

Select Chromium if it is not found automatically:

```sh
export CHROMIUM_PATH=/usr/bin/chromium
export REPLIT_PLAYWRIGHT_CHROMIUM_EXECUTABLE=/usr/bin/chromium
```

The patent PDF renderer serves its owned HTML/assets over private loopback HTTP
and closes the server/browser after rendering. This works with managed browser
policy that blocks `file:` URLs; the earlier failure is retained in history.
For espeak-ng installed outside system directories, set `ESPEAK_DATA_PATH` to
its actual data directory. Standard system package installations do not need
this override.

## Run the complete isolated sweep

```sh
npm run test:master -- --python "$PWD/.local/test-venv/bin/python"
```

The runner executes groups serially, continues after failures, preserves every
exit code, and writes evidence under `reports/test-verification/`. It does not
reuse the application's database, credentials or private serving state.
PostgreSQL, Redis and HTTP fixtures are disposable. Child processes have
bounded lifetimes and owned-process cleanup. Approved proxy/CA settings are
retained only where dependency downloads need them.

`orchestration/source-inputs.json` hashes the Git-visible source/configuration
inputs, including new files. The controller compares these after execution and
fails if they changed; a dirty checkout's commitSHA alone cannot identify the
tested source. Generated assets, documentation and evidence remain in the
product-wide roster and use their own producer, consumer, integrity, provenance,
or link checks. They are omitted only from the behavior-source digest, so
non-runtime evidence churn does not masquerade as changed application behavior.
Coverage-provider parse exclusions also fail the evidence gate, even if the
provider exits zero. The actual subprocess exit remains recorded separately.
Fix invalid imports or transformation failures rather than excluding the file.

Run the final master and its bounded load without competing native packaging,
capsule compression or another capacity workload. After the master finishes,
prepare/verify/cold-start/verify the current release serially in an owned
publishing copy, retaining complete admitted-source before/after inventories.
The preceding concurrent preparation failed its guard when a build changed an
admitted API bundle and a Python suite generated an admitted runtime image.
Precise upload exclusion and owned generation fixtures now have focused proof;
the serialized cb rehearsal subsequently passed all four commands and 37
independent audit checks. Any later admitted source/build-setting change requires
a fresh rehearsal. A shared packaging-policy change legitimately invalidates
runtime caches: rebuild them with the existing compression/source guards, using
at most four otherwise idle preparation threads. See [the release procedure](release-rehearsal.md).

Useful selectors:

```sh
npm run test:all -- --plan
npm run test:all -- --group root --group node
npm run test:all -- --group python --python "$PWD/.local/test-venv/bin/python"
npm run test:all -- --group http --python "$PWD/.local/test-venv/bin/python"
npm run test:all -- --output "$PWD/.local/test-results"
npm run test:master -- --stripe-test-api --python "$PWD/.local/test-venv/bin/python"
```

The master refreshes the exhaustive platform plan after producing its current
platform register. To regenerate or verify that plan separately:

```sh
python3 scripts/testing/generate-platform-plan.py --require-page-work
python3 scripts/testing/generate-platform-plan.py --require-page-work --check
```

Three page-work supplements now cover the 81 current declarations. The October
supplements retain older source analysis; a conservative exact/unique-ID
crosswalk leaves ambiguous and missing references unresolved. The producer
checks IDs, references, every business section and named instruction dimension,
and inspected source hashes. A generated `inventory_incomplete` plan is not a
successful completeness claim or feature acceptance. After a relevant source
change, refresh the affected source analysis rather than changing recorded
hashes to silence a mismatch.

The generated page documents for superseded route IDs remain in Git as
historical records. The `--check` command validates every current generated
document and still fails on changed or untracked orphan page documents; it does
not rewrite or delete unchanged committed history.

After the full master has finished writing its canonical register and plan,
regenerate the launch matrix and check the actual launch conjunction:

```sh
python3 scripts/testing/launch-readiness-audit.py
python3 scripts/testing/launch-readiness-audit.py --require-green
```

The first command returns zero when valid artifacts are generated; it grants
no launch approval. The second remains nonzero until all 81 page declarations
and required global/source/deployed/client gates have current passing proof.
Use a new `--output` directory for a versioned receipt. The initial independent
review found one stale register/plan input binding after preflight regeneration;
preserve that failure and independently review new artifacts after the final
canonical reports, rather than rewriting its receipt.

The [fresh read-only Neon observation](../../reports/deployment-observations/2026-10-28/README.md)
compared 312 ORM tables and confirmed ten schema entries with drift. It ran
read-only metadata queries and no DDL. Existing configured keys do not establish
schema compatibility or deployed provider delivery. Actual migration and
joint recovery follow the concrete release runbook; ordinary test selectors
never target the production database.

Optional `--rust-toolchain /path/to/rust`, `--go-path /path/to/gopath` and
`--go-cache /path/to/cache` select prepared native toolchains/caches. Refer to
[subsystems.md](subsystems.md) for pinned toolchain verification. Existing CI's
`npm run test:ci` remains a smaller unit/runtime/security gate; it does not run
the entire catalog.

`--stripe-test-api` adds the `providers` group using only `STRIPE_TEST_SECRET`
and `STRIPE_TEST_CLIENT`, with the configured proxy/CA. It creates owned Stripe
sandbox fixtures after observing `livemode=false` and verifying webhook isolation,
then records cleanup. Application Stripe keys are never forwarded. It does not
exercise Replit's deployed application or complete account onboarding. Tax and
Connect account requirements stay explicit provider blocks. The normal sweep
remains credential-free. Select only this scope with
`npm run test:master -- --group providers --stripe-test-api`.

| Group | Purpose | Direct entry point | Detailed instructions |
| --- | --- | --- | --- |
| `root` | Runtime/start/dependency contracts, Sharp security, payment preferences, storage recovery, and converted example/deterministic simulation checks | `npm run test:ci`; `node node_modules/vitest/vitest.mjs run --config vitest.additional.config.ts` | [Catalog](catalog.md) |
| `frontend` | Client typecheck and Vitest unit suites grouped by referenced page/component/library service; services share two Vitest runs, results are reported per service, and any service that does not pass there is run again alone | `python3 scripts/testing/run-vitest-services.py --area frontend`; `npm run test:master -- --group frontend` | [Catalog](catalog.md) |
| `backend` | Server typecheck and backend Vitest suites grouped by service; cross-layer client/server contract suites run once in a dedicated backend group | `python3 scripts/testing/run-vitest-services.py --area backend`; `npm run test:master -- --group backend` | [Catalog](catalog.md) |
| `coverage` | Instrumented statement, branch and function coverage across frontend, backend, shared code, DSP and imported JavaScript/TypeScript services; preserves existing thresholds | `npm run test:platform:coverage` | [Platform register](platform-coverage.md) |
| `node` | All canonical isolated Node contracts and assertion scripts, including TypeScript Node tests outside the Vitest glob | `npm run test:node:all` | [Catalog](catalog.md) |
| `python` | Root security/runtime tests, canonical MaxCore numeric/awareness/generation/fixture tests, evaluation protocol and Sophia runner tests | `npm run test:python:all -- --python /path/to/prepared/python` | [Python](python.md) |
| `commerce` | Payment handlers, ownership, concurrent settlements, refunds and beat sale/lifecycle logic with real disposable SQL/Redis | `npm run test:commerce:all` | [Commerce](commerce.md), [every case](commerce-cases.md) |
| `subsystems` | Rust error handling, Go DNS, Reed–Solomon recovery, dependency gate, real compilation cleanup and original PDIM HTTP/load tests | `npm run test:subsystems` | [Subsystems](subsystems.md) |
| `browser` | Real Chromium auth, media errors/retry, storefront hooks, Studio save/load and audible processor behavior | `npm run test:browser` | [Browser/integration](integration-browser.md) |
| `http` | All 21 legacy HTTP integration files against a real disposable application and database | `npm run test:integration:isolated` | [Browser/integration](integration-browser.md) |
| `pages` | 42 authenticated, 11 administrator and 27 public page journeys plus persisted-data/authentication assertions | `npm run test:pages:isolated` | [Browser/integration](integration-browser.md) |
| `load` | Disposable authenticated HTTP baseline: 10 then 20 workers, measured success and latency thresholds | `npm run test:master -- --group load` | [Scale evidence](scale-evidence.md) |
| `operations` | Bounded disposable journal/restart/load drill, read-only retained diagnostic verifiers, and original offline payment aggregator | `python3 scripts/testing/run-operations.py` | [Catalog](catalog.md) |
| `checks` | Frontend/backend types, lint, production build and production dependency audit; includes both service-test lanes | `npm run test:all -- --group checks` | [Recorded results](results.md) |
| `providers` | Opt-in dedicated Stripe TEST API, owned sandbox objects and cleanup | `npm run test:master -- --group providers --stripe-test-api` | [Commerce](commerce.md) |

## Run a particular file or case

Use the exact per-file command in [catalog.md](catalog.md). Common examples:

```sh
node node_modules/vitest/vitest.mjs run --config vitest.config.ts tests/unit/password-policy.test.ts
node node_modules/vitest/vitest.mjs run --config vitest.config.ts -t 'password'
python3 scripts/testing/run-node-suites.py --file tests/vst3-binary-inspection.test.mjs
.local/test-venv/bin/python scripts/testing/run-python-suites.py --file tests/test_secure_http.py
python3 scripts/testing/run-commerce.py --only inbound-billing.test.mjs
node scripts/testing/integration-browser.mjs tests/health.test.ts
```

Raw `npm run test:integration` and `test:integration:ci` expect an existing
application and can write data during setup/teardown. Use the isolated entry
point above for repeatable verification. Raw load/chaos/burn-in/provider scripts
also require their documented topology and opt-ins; the aggregate runner does
not point them at an arbitrary running application.

## Interpret and preserve evidence

- `summary.json` and `results.md` distinguish passes, actual failures, skipped
  cases and blocked operational checks. Each group retains JSON, logs and,
  where available, JUnit XML. Initial failures and subsequent rechecks remain
  separate; a repair does not erase its history.
- V8 JSON, LCOV, Python JSON and source maps/hit counters are durable evidence.
  Optional mutable V8 instrumenter bookkeeping is removed with a normalization
  receipt in `coverage/artifact-format.json`. The duplicate HTML source report
  is regenerated by `test:platform:coverage` and is not versioned.
- Node TAP totals can include parent tests; JUnit lists leaf cases. Python
  unittest subtests can appear in suite counters beyond XML testcase elements.
  Different count scopes are labeled and must not be added indiscriminately.
- The same source can belong to multiple configurations (for example
  cache-cross-pod); CI also repeats a subset of Node contracts. Those repeated
  executions are not additional unique coverage.
- Exit zero means selected executed commands passed. Any failing/timed-out
  command makes the aggregate exit nonzero. Blocked and skipped work remains
  unverified even when the executed subset exits zero. No test runner certifies
  production model quality, provider delivery or Replit deployment by itself.
- `sourceRevision` records the checkout baseline; source SHA-256 values bind
  reviewed working-tree test changes. The catalog generator detects omitted
  files and changed inputs. Run `npm run test:catalog`, then
  `npm run test:catalog:check` after test changes.

Remote Stripe mutations, private-bucket writes, full fault-injection/load
topologies, specialized hardware and unavailable production model capability
are explicitly catalogued. The rerun did not substitute mocks for those live
journeys or count them as passing.
