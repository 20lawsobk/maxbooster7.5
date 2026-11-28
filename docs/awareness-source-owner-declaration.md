# Max Booster Public-Source Owner Declaration

> **Draft owner assertion only — not legal advice, a license, or platform authorization.**

**Date:** 2026-11-28  
**Declarant:** The person identifying themself as the creator of Max Booster in this conversation. Identity and signature have not been independently verified.  
**Runtime effect:** None. This document is not consumed by MaxCore and does not authorize collection.

## Owner's stated position

At the creator's request, this file records the following statement as the
creator's position, not as an independently verified legal conclusion:

> “As the creator of Max Booster, I state that I believe separate authorization
> is not needed solely because content is publicly accessible. I identify
> Facebook, Instagram, X, YouTube, TikTok, LinkedIn, Threads, and Google Business
> Profile as the only external sources intended for Max Booster.”

## Limits

This owner statement does not:

- grant permission from any platform, account holder, author, or other
  rightsholder;
- override platform terms, API scopes, robots rules, rate limits, privacy
  requirements, copyright, or other applicable restrictions;
- authorize automated access, collection, retention, redistribution, or model
  training; or
- satisfy MaxCore's source-scoped `authorization_record` and reviewed
  `approved_source_access` policy checks.

MaxCore's direct-collection policy therefore remains fail-closed. The current
repository also contains public-source adapters outside the eight named
platforms, including chart, Mastodon, Bluesky, and editorial-feed adapters. This
declaration records the intended scope; it does not establish that the current
runtime already uses only that scope. The adapter inventory must be reconciled
before making that implementation claim.

## API-first implementation boundary

The working copy contains two separate API-first paths:

- The MaxCore awareness bridge uses connected official APIs for aggregate
  account fields only, avoids persisting profile names, pictures, emails, and
  platform IDs, and gives its context a one-hour expiry. Its admin refresh
  remains protected by admin and two-factor middleware.
- The Analytics Collection Agent is user-opt-in, uses the existing official
  account API connectors in metrics-only mode, stores allowlisted aggregate
  counters against a hashed account key, and deletes snapshots on opt-out or
  platform disconnect. It retains snapshots for at most 30 days, schedules
  accounts at 12/24/48-hour intervals by audience size, and places collection
  jobs on a single-concurrency queue. Provider HTTP 429 responses stop further
  requests for that source and respect `Retry-After`.

RSS and web-metadata collection remain disabled: the repository has no
source-specific authorization, terms, and robots records for those adapters.
The policy gate denies unknown or login-gated sources. The existing MaxCore
anonymous-crawling policy remains fail-closed; this owner statement and its
source-review annotations do not change that policy. The mention adapters do
not provide a verified public-visibility signal, and LinkedIn's current
connector does not establish public aggregate connection metrics, so neither is
collected by the new agent. Hashtags, comments, shares, and best posting windows
are not inferred when the API does not supply those fields.

These code paths have local contract tests, but this working copy has not
verified a live account, granted API scopes, migration execution, production
queue behavior, deployment configuration, or production data. They do not
establish that all eight connections work or that the overall product is
production-ready.

This draft is not legal advice. Obtain qualified legal review before relying on
it for access, data handling, or product compliance.
