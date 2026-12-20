# Functional user-journey test template

Use this template for each leaf in the
[Max Booster reverse-tournament roster](reverse-tournament-roster.md): each
user-facing page, control, route, service, worker, or subsystem contract. It
follows the Beat Money Loop tests: start from a real user goal, exercise the
production path with isolated fixtures, verify durable and cross-surface
effects, and prove that failures do not become false success.

This template supplements the platform register and the existing test groups.
It does not replace them, and it does not make a passing page render, import,
route match, or line-coverage result into behavioral evidence.

## 1. Identify the journey

- **Journey ID:**
- **Roster node ID and parent:**
- **Canonical leaf IDs covered:**
- **User goal, stated as an outcome:**
- **Starting page or service:**
- **User role, account state, and required entitlement:**
- **Inputs and user-controlled choices:**
- **Expected visible result and next action:**
- **Pages, routes, services, jobs, storage, and providers involved:**
- **Applicable acceptance checks and exact test case names:**

If a service has no direct page, name its actual consumer and test the service
through that consumer's contract. If it is an infrastructure-only service,
name the contract it owns and test its callers. Do not invent a user journey
for an unused module; record it as unreferenced or unresolved.

## 2. Define a safe fixture boundary

- Create a disposable database/schema, account, files, and queue namespace owned
  by the test.
- Use distinct anonymous, owner, unrelated-user, and administrator identities
  where those roles apply.
- Replace provider transports with controlled fixtures by default. A fixture
  may simulate a provider response, but it must never be described as proof of
  real provider delivery.
- Exercise a real local dependency only when the suite owns its process,
  ports, state, and cleanup.
- Do not use shared development or production data, production credentials,
  real payments, public posts, release submissions, takedowns, or payouts.
- List required capabilities that the fixture deliberately omits. Their
  expected result is `BLOCKED` or an asserted unavailable response, not pass.

## 3. Exercise the primary user outcome

1. Begin at the real page, API, or service entry point.
2. Authenticate as the required actor and complete the normal user action.
3. Verify the exact response contract and the visible status presented to the
   user.
4. Verify every downstream handoff using its authoritative receipt or record:
   job accepted, artifact stored, post created, order settled, license granted,
   or other applicable effect.
5. Read the resulting state through a separate request, connection, process,
   or reload so the test does not rely only on an in-memory object.
6. Confirm the user can identify what happened and what to do next.

### Success assertions

- The intended action occurred exactly once.
- The authoritative state contains the expected owner, values, status, and
  provenance.
- Related pages and services show the same state after reload or a fresh read.
- Any completion message is shown only after the durable side effect is
  confirmed.
- Any generated or measured result has the correct source, format, and
  capability provenance.

## 4. Test access, invalid input, and empty state

For each applicable entry point:

- Anonymous access receives the documented sign-in response and no protected
  data.
- An unrelated account cannot read, change, download, or delete the owner's
  resource.
- Administrator-only actions reject ordinary users.
- Missing, malformed, excessive, stale, and contradictory input fails before
  side effects.
- An empty account or missing resource produces an intentional empty or
  not-found state, not fabricated sample data or a false success.
- Disabled, loading, validation, and retry controls match the actual action
  state and remain usable with keyboard and assistive technology.

Record a concise reason when a case is not applicable; do not silently omit
the check.

## 5. Test failure, retry, replay, and concurrency

Inject a failure at every required boundary: database, storage, queue, local
subsystem, provider adapter, artifact renderer, or callback as applicable.

- The user receives a bounded, actionable error.
- No success state, completed status, payment, delivery, or metric is recorded
  without the corresponding authoritative evidence.
- Retry and cancellation preserve ownership and do not duplicate side effects.
- Replayed callbacks, duplicate commands, and concurrent requests are
  idempotent or return a clear conflict.
- Interrupted work can be recovered without losing durable state or deleting
  another user's data.
- Temporary files, database rows, worker processes, and test fixtures are
  cleaned up, including after assertion failure.

## 6. Verify cross-surface consistency

Follow the outcome through every relevant surface, not just the initiating
page. For example, a generated beat may flow through a cycle record, media
storage, marketplace listing, preview access, social campaign, order, license,
and seller settlement.

For the selected journey, assert:

- Identifiers and ownership remain consistent across all records.
- A downstream surface uses the authoritative upstream result, not a fallback
  that was superseded by an observation.
- Status transitions reflect actual side effects and do not skip required
  intermediate states.
- Rollback, reversal, refund, deletion, or revocation updates dependent views
  without corrupting unrelated records.
- Provider errors and unsupported capabilities remain distinguishable from
  successful delivery.

## 7. Record evidence for every target

Maintain one evidence row per page, registered interaction, backend route, and
service contract. Link each row to exactly one canonical roster leaf; reference
that leaf from multiple parent journeys instead of cloning the evidence:

| Field | Required value |
| --- | --- |
| Target ID and source identity | Stable register ID, source path, and current source hash |
| Roster placement | Canonical leaf ID, parent ID, and every parent that references it |
| User journey | Goal, actor, entry point, and downstream surfaces |
| Test evidence | Exact test file, case name, command, and run identity |
| Outcome | `PASS`, `FAIL`, `BLOCKED`, or `UNVERIFIED` |
| Evidence scope | Fixture, database, local dependency, provider, device, or production boundary |
| Failure or blocker | Reproduction and user impact; do not hide skips |
| Cleanup | Result for all resources owned by the test |

Use `PASS` only when the relevant behavioral assertions ran and passed against
the current source identity. Use `FAIL` for a reproduced assertion failure.
Use `BLOCKED` when a required dependency or authorization is unavailable. Use
`UNVERIFIED` when there is no executed, exact behavioral evidence.
Keep the target in scope even when one assertion does not apply. Record why
that assertion is omitted, then run the target's applicable behavioral,
integrity, provenance, or consumer checks. Apply the roster's strict parent
roll-up rules instead of averaging child statuses.

An existing test can cover multiple targets only when its assertions name and
exercise each target. Link a test to a target only when it proves that target's
specific behavior. Source imports, page screenshots, route registration,
coverage percentages, mocks without durable readback, and stale reports are
not substitutes for an executed behavior check.

## 8. Adaptation notes

### Page adapter

Cover the page's real loading, empty, error/retry, and success states; every
interactive control; the request it causes; the returned result; persistence
after reload; and the role/tenant boundary. A route that renders does not prove
its controls work.

### Service adapter

Cover the service's real input/output contract, callers, authorization or
ownership boundary, durable writes, retry/idempotency behavior, concurrency,
dependency failures, and cleanup. Importing a service or calling a helper with
mocked collaborators does not prove its production consumer works.

### External or specialized capability

Use isolated fixtures for ordinary regression coverage. When real delivery,
hardware, platform authorization, production deployment, or model quality is
required, record that separate gate as `BLOCKED` until an authorized test with
the actual capability produces a verifiable receipt.
