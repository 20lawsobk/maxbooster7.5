---
name: Whole-product acceptance scope
description: Acceptance evidence must cover the complete Max Booster product, not an isolated server or role.
---

Max Booster release acceptance applies to the complete existing product: public and onboarding flows, regular accounts, administrator access, other supported roles, modules, cross-module journeys, integrations, and operational dependencies. MaxCore and the admin account are components and test paths, not substitutes for whole-product verification.

Within that whole-product boundary, the owner's architecture treats MaxCore as Max Booster's central first-party intelligence subsystem, not as an unrelated external product. The existing gateway and service boundaries may remain, but Max Booster capabilities should connect to MaxCore through them.

**Why:** the owner explicitly clarified that MaxCore is part of Max Booster and is intended to serve the wider ecosystem.

**How to apply:** preserve the existing internal service architecture, make MaxCore integrations use the real gateway and readiness contracts, and do not treat an internal HTTP boundary as evidence that MaxCore is a third-party dependency.

**Why:** the owner explicitly corrected the scope from MaxCore/admin-only verification to Max Booster as a whole.

**How to apply:** inventory each existing role and user journey, then collect fresh evidence for each module, cross-module handoff, persistence/recovery behavior, and external dependency. Report blocked or untested items separately; never infer whole-product readiness from a passing subset.

The owner wants functionality evaluated from the perspective of using Max Booster as a whole, not only as isolated technical features.

**Why:** the owner explicitly asked for product behavior to be considered from their point of view as a Max Booster user.

**How to apply:** start with the user's end-to-end goal, make every step and next action discoverable, show truthful progress and completion, and ensure failures explain how to recover. Verify the complete journey across connected modules before claiming it works.

The user wants repository-wide testing organized as a product-first reverse
tournament roster: #1 is Max Booster as a whole, then the roster decomposes into
measurable journeys, modules, pages, services, contracts, and exact test cases.
Every repository target remains in scope and needs an appropriate validation
receipt or an explicit blocked or unverified status. Do not exclude a path
because it is documentation, generated output, an archive, a report, or an asset.

**Why:** the user asked to start at the whole product and break the repository
down into manageable mini-suites until every part is checked for full
functionality.

**How to apply:** build the roster top-down, run bounded leaf suites one at a
time, bind each result to current source identity, and roll up a parent as
`PASS` only when all required children pass. Do not use coverage percentages or
partial success to hide missing behavior. Keep every repository path in scope
and select a type-appropriate integrity, provenance, link, build, consumer, or
behavior check rather than marking a path not applicable.

Automate repository-wide inventories and batch checks wherever existing runners
support them. Do not turn raw path counts into human-effort or completion-time
estimates; measure representative batch duration and remaining remediation
before giving an ETA, distinguishing automated wall time from implementation
work.

**Why:** the owner corrected an estimate that treated every repository path as
manual work and asked for a faster, automation-led approach.

**How to apply:** reuse generated registers and existing test orchestration,
parallelize only independent safe suites, and base timing claims on observed
throughput instead of repository size alone.

MaxCore's owner-defined MVP also requires persistent project/system memory, project awareness, a knowledge graph, multi-agent runtime, permissioned tools, context retrieval, event-driven operations, bounded auto-expansion, vector search, telemetry, and a canonical cognitive-entity API for users, projects, goals, tasks, agents, departments, memories, knowledge, tools, workflows, events, and relationships. The initial deployment target is 8 CPU, 32 GB RAM, and 500 GB SSD.

**Why:** the owner supplied explicit MaxCore system and API data-model specifications; these are acceptance requirements, not evidence that similar-sounding application modules satisfy them.

**How to apply:** map each requirement to the existing implementation and verify real persistence, authorization, tool execution, agent lifecycle, retrieval, and bounded scaling. Treat the deployment figures as a target, not measured capacity of the current Replit runtime.
