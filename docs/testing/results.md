# Platform-wide master verification results

Generated: `2026-12-20T22:28:01.617810+00:00`. Checkout baseline: `17eb845637bb4be35d4d660a4d3e1d48229e69c2`.

**The master gate remains open.** Passing groups and unresolved checks are reported separately. No production-readiness or complete-feature claim follows from a passing subset.

Run the same sweep from a prepared checkout:

```sh
npm run test:master -- --python /path/to/prepared/python
```

Use [the setup guide](README.md) for dependencies and toolchain selectors, [the catalog](catalog.md) for every source test and command, [the platform register](../../reports/test-verification/platform-register.md) for every feature check, [the full platform plan](platform-completion-plan.md) for all 81 current page and backend work ledgers, and [the generated fix checklist](../../reports/test-verification/remediation.md) for exact next actions.

## Actual group outcomes

| Group | Result | Measured scope |
| --- | --- | --- |
| `root-unit` | **failed** | passed: 3515, failed: 8 |
| `root-additional` | **passed** | passed: 18 |
| `master-commands` | **failed** | ci: exit 1; additional: exit 0 |
| `source-integrity` | **passed** | Git-visible code/configuration inputs remained unchanged throughout execution |
| `evidence-gates` | **passed** | platform: exit 0; remediation: exit 0; completion-plan: exit 0 |

Group counts overlap. CI repeats some Node contracts; instrumented unit tests repeat the same assertions under coverage; HTTP also runs cross-pod cache tests. Node TAP can count parents while JUnit counts leaf cases. Python suite counters include unittest subtests. No inflated grand total is claimed.

## Failures and unverified boundaries

| Source suite | Failed recorded cases |
| --- | --- |
| `tests/unit/publishing-payload-cleanup.test.ts` | 4 |
| `tests/unit/readiness-gauge.test.ts` | 2 |
| `server/services/__tests__/collaborationMediaPlane.test.ts` | 1 |
| `tests/unit/pdim-recovery-operator.test.ts` | 1 |

The full case list and exact assertion messages are in [case-results.json](../../reports/test-verification/case-results.json). Assertion failures may identify an implementation defect, obsolete fixture or unmet dependency; the remediation guide distinguishes confirmed observations from likely diagnoses.

The strict master retains missing-source targets, browser-policy restrictions, unavailable semantic generation and provider/hardware prerequisites as unresolved work. It does not change expected statuses or substitute stubs to turn these into passes.

## Platform coverage and required work

Source catalog: `{"byGroup": {"commerce": 23, "integration-browser": 11, "manual-destructive-provider": 38, "python": 173, "root-node": 179, "root-unit": 415, "runner-support": 111, "subsystems": 6}, "canonicalTestFiles": 845, "nonExecutableSupportFiles": 14, "retainedSnapshotFiles": 220, "supportSourceFiles": 111}`.

File evidence status: `{"executed": 389, "failed": 4, "not_run": 452, "support": 111}`.

Platform register: `{"actualCoverageFiles": 0, "backendRegistrations": 3076, "frontendApiContracts": 925, "invalidEvidenceLinks": 9, "requiredChecks": 34715, "routedPageDeclarations": 81, "scannedTypeScriptJavaScriptFiles": 3650, "uiInteractionDeclarations": 8455, "unknownMappings": 181, "unverifiedChecks": 34715}`.

Required behavior checks are a test plan, not a count of proven product bugs or necessarily a count of missing test files. Existing tests can satisfy checks when their exact automated evidence is linked. Static candidate matches and line execution alone do not establish authorization, persistence, recovery or full UI behavior. No human approval/signature is required.

Repair task categories: `{"assertion_failure": 8, "command_failure": 1, "feature_acceptance_gap": 845, "mapping_gap": 22, "missing_evidence": 2, "missing_execution": 452}`.

The readable checklist is bounded for review; its JSON retains every task, location, reproduction command and required proof.

JavaScript/TypeScript coverage measures the instrumented unit run across frontend, backend, shared, DSP and imported source. It includes retained/unreached modules. Chromium execution and Python are separate measurements, not silently merged into the V8 percentage. Missing line/branch hits require targeted tests; even complete line execution is not proof of every business rule.

## Provenance and replay

- The baseline commit plus source hashes identify the tested working tree; no historical artifact is promoted to current evidence.
- Initial failures are retained separately; final reconciliation reads only artifacts from this master invocation.
- The earlier baseline sweep and its evidence are preserved in commit `4f9d419a`; newer upstream work was merged normally before the integrated rerun.
- Production data, real financial transactions and private provider state are outside the isolated sweep. Unrun operational modes retain explicit prerequisites.
- Reports, JUnit, TAP, machine case/file status, coverage maps and the source scripts are committed together. Duplicate generated HTML is reproducible.
