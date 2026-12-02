# Platform-wide master verification results

Generated: `2026-12-02T21:04:13.700843+00:00`. Checkout baseline: `964ba74828a5dc8ff8ef484d86025d5fcd910800`.

**The master gate remains open.** Passing groups and unresolved checks are reported separately. No production-readiness or complete-feature claim follows from a passing subset.

Run the same sweep from a prepared checkout:

```sh
npm run test:master -- --python /path/to/prepared/python
```

Use [the setup guide](README.md) for dependencies and toolchain selectors, [the catalog](catalog.md) for every source test and command, [the platform register](../../reports/test-verification/platform-register.md) for every feature check, [the full platform plan](platform-completion-plan.md) for all 80 page and backend work ledgers, and [the generated fix checklist](../../reports/test-verification/remediation.md) for exact next actions.

## Actual group outcomes

| Group | Result | Measured scope |
| --- | --- | --- |
| `root-unit` | **failed** | passed: 3366, failed: 6 |
| `root-additional` | **passed** | passed: 18 |
| `coverage-contracts` | **passed** | passed: 117 |
| `node` | **failed** | 173 files; 8 failed files; TAP {"tests": 995, "pass": 982, "fail": 11, "skipped": 2, "cancelled": 0} |
| `python` | **failed** | tests: 1447, failures: 185, errors: 43, skipped: 5 |
| `commerce` | **failed** | passed: 115, failed: 22, skipped: 1 |
| `subsystems` | **passed** | rust-boosterstate: blocked; go-dns: passed; pdim-erasure: passed; maxcore-js-security: passed; rust-cleanup-concurrency: passed; pdim-http-load: passed |
| `browser` | **passed** | tests: 5, pass: 5, fail: 0, skipped: 0 |
| `page80` | **failed** | FAIL; 1 final acceptance failures; individual browser observations remain in the raw evidence |
| `http` | **failed** | passed: 523, failed: 6, skipped: 7 |
| `bounded-http-load` | **passed** | One source application and disposable database; 10/20 workers for 20/10 seconds, not global capacity or soak proof |
| `checks` | **failed** | build: exit 0; types: exit 0; lint: exit 0; audit: exit 1 |
| `dependency-audit-recheck` | **failed** | {"vulnerabilities": {"info": 0, "low": 0, "moderate": 2, "high": 4, "critical": 0, "total": 6}, "dependencies": {"prod": 1048, "dev": 327, "optional": 151, "peer": 0, "peerOptional": 0, "total": 1518}} |
| `operations` | **failed** | scripts/testing/platform-register.py: exit 0; external/maxcore/artifacts/ai-training-server/ai_model/maxcore/tests/load_test.py: exit 1; evaluations/maxcore-quality/verify_types.py: exit 0; evaluations/maxcore-quality/verify_evidence.py: exit 0; scripts/maxcore-isolated-recovery-acceptance.py: exit 1; tests/payment-processing/run.mjs: exit 1 |
| `coverage` | **failed** | lines: 15.13%; statements: 14.98%; functions: 10.36%; branches: 10.87% |
| `master-commands` | **failed** | build: exit 0; ci: exit 1; additional: exit 0; coverage: exit 1; desktop-transport-setup: exit 0; node: exit 1; python: exit 1; commerce: exit 1; subsystems: exit 1; browser: exit 0; http: exit 1; pages: exit 1; bounded-http-load: exit 0; operations: exit 1; types: exit 0; lint: exit 0; audit: exit 1 |
| `source-integrity` | **passed** | Git-visible code/configuration inputs remained unchanged throughout execution |
| `evidence-gates` | **failed** | platform: exit 1; remediation: exit 1; completion-plan: exit 0 |

Group counts overlap. CI repeats some Node contracts; instrumented unit tests repeat the same assertions under coverage; HTTP also runs cross-pod cache tests. Node TAP can count parents while JUnit counts leaf cases. Python suite counters include unittest subtests. No inflated grand total is claimed.

## Failures and unverified boundaries

| Source suite | Failed recorded cases |
| --- | --- |
| `external/maxcore/artifacts/ai-training-server/tests/test_dedicated_handler_routing.py` | 29 |
| `external/maxcore/artifacts/ai-training-server/ai_model/awareness/test_engine.py` | 28 |
| `external/maxcore/artifacts/ai-training-server/tests/test_campaign_rollout.py` | 28 |
| `external/maxcore/artifacts/ai-training-server/tests/test_live_serving.py` | 22 |
| `external/maxcore/artifacts/ai-training-server/ai_model/awareness/test_platform_discovery.py` | 9 |
| `tests/payment-processing/subscription-authority-postgres.test.mjs` | 9 |
| `external/maxcore/artifacts/ai-training-server/ai_model/retrieval/test_pipeline.py` | 7 |
| `external/maxcore/artifacts/ai-training-server/ai_model/awareness/test_lease.py` | 6 |
| `external/maxcore/artifacts/ai-training-server/ai_model/retrieval/test_phase4.py` | 5 |
| `tests/ai-analytics-integration.test.ts` | 5 |
| `external/maxcore/artifacts/ai-training-server/ai_model/audio/test_audio_analysis.py` | 4 |
| `external/maxcore/artifacts/ai-training-server/ai_model/maxcore/tests/test_maxcore.py` | 4 |
| `external/maxcore/artifacts/ai-training-server/tests/test_documented_stack_restore.py` | 4 |
| `external/maxcore/artifacts/ai-training-server/tests/test_generation_capability.py` | 4 |
| `external/maxcore/artifacts/ai-training-server/tests/test_url_label_garble_guard.py` | 4 |
| `external/maxcore/artifacts/ai-training-server/ai_model/awareness/test_sources.py` | 3 |
| `external/maxcore/artifacts/ai-training-server/tests/test_admin_content_loop.py` | 3 |
| `external/maxcore/artifacts/ai-training-server/tests/test_generation_route_bindings.py` | 3 |
| `tests/payment-processing/inbound-known-failures.mjs` | 3 |
| `tests/payment-processing/inbound-legacy-services.test.mjs` | 3 |
| `external/maxcore/artifacts/ai-training-server/ai_model/generation/test_campaign.py` | 2 |
| `external/maxcore/artifacts/ai-training-server/ai_model/rta/test_render_contracts.py` | 2 |
| `external/maxcore/artifacts/ai-training-server/ai_model/test_quality_awareness.py` | 2 |
| `external/maxcore/artifacts/ai-training-server/ai_model/video/test_production.py` | 2 |
| `external/maxcore/artifacts/ai-training-server/tests/test_generation_durable_delivery.py` | 2 |
| `tests/payment-processing/outbound-services-webhooks.mjs` | 2 |
| `tests/unit/dashboard-projects-page-regressions.test.ts` | 1 |
| `tests/unit/database-session-and-readiness.test.ts` | 1 |
| `tests/unit/deployment-execution.test.ts` | 1 |
| `server/services/__tests__/collaborationMediaPlane.test.ts` | 1 |
| `server/services/__tests__/maxcoreClientStrictPoll.test.ts` | 1 |
| `server/services/__tests__/maxcoreOwnerContext.test.ts` | 1 |
| `external/maxcore/artifacts/ai-training-server/ai_model/audio/test_controls.py` | 1 |
| `external/maxcore/artifacts/ai-training-server/ai_model/audio/test_media_facade.py` | 1 |
| `external/maxcore/artifacts/ai-training-server/ai_model/audio/test_short_duration.py` | 1 |

The full case list and exact assertion messages are in [case-results.json](../../reports/test-verification/case-results.json). Assertion failures may identify an implementation defect, obsolete fixture or unmet dependency; the remediation guide distinguishes confirmed observations from likely diagnoses.

The strict master retains missing-source targets, browser-policy restrictions, unavailable semantic generation and provider/hardware prerequisites as unresolved work. It does not change expected statuses or substitute stubs to turn these into passes.

## Platform coverage and required work

Source catalog: `{"byGroup": {"commerce": 22, "integration-browser": 11, "manual-destructive-provider": 60, "python": 382, "root-node": 396, "root-unit": 832, "runner-support": 211, "subsystems": 9}, "canonicalTestFiles": 1712, "nonExecutableSupportFiles": 28, "retainedSnapshotFiles": 220, "supportSourceFiles": 211}`.

File evidence status: `{"blocked_or_skipped": 16, "executed": 661, "failed": 100, "not_run": 935, "support": 211}`.

Platform register: `{"actualCoverageFiles": 2462, "backendRegistrations": 11973, "frontendApiContracts": 936, "invalidEvidenceLinks": 9, "requiredChecks": 84903, "routedPageDeclarations": 80, "scannedTypeScriptJavaScriptFiles": 9513, "uiInteractionDeclarations": 8444, "unknownMappings": 8714, "unverifiedChecks": 84903}`.

Required behavior checks are a test plan, not a count of proven product bugs or necessarily a count of missing test files. Existing tests can satisfy checks when their exact automated evidence is linked. Static candidate matches and line execution alone do not establish authorization, persistence, recovery or full UI behavior. No human approval/signature is required.

Repair task categories: `{"assertion_failure": 269, "blocked_check": 20, "command_failure": 23, "coverage_gap": 2286, "dependency_vulnerability": 6, "feature_acceptance_gap": 1353, "mapping_gap": 511, "missing_evidence": 1, "missing_execution": 935, "skipped_case": 14}`.

The readable checklist is bounded for review; its JSON retains every task, location, reproduction command and required proof.

JavaScript/TypeScript coverage measures the instrumented unit run across frontend, backend, shared, DSP and imported source. It includes retained/unreached modules. Chromium execution and Python are separate measurements, not silently merged into the V8 percentage. Missing line/branch hits require targeted tests; even complete line execution is not proof of every business rule.

## Provenance and replay

- The baseline commit plus source hashes identify the tested working tree; no historical artifact is promoted to current evidence.
- Initial failures are retained separately; final reconciliation reads only artifacts from this master invocation.
- The earlier baseline sweep and its evidence are preserved in commit `4f9d419a`; newer upstream work was merged normally before the integrated rerun.
- Production data, real financial transactions and private provider state are outside the isolated sweep. Unrun operational modes retain explicit prerequisites.
- Reports, JUnit, TAP, machine case/file status, coverage maps and the source scripts are committed together. Duplicate generated HTML is reproducible.
