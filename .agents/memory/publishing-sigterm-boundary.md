---
name: Publishing SIGTERM boundary
description: How to distinguish safe child-task retries from supervisor-level publishing cancellation.
---

Replit publishing output can report a build-executive `SIGTERM` while leaving
`signalOrigin` unknown. The application cannot establish or prevent a stop
issued by the publishing supervisor, operator, or another external process
unless that system supplies trustworthy attribution.

Replit's Publishing documentation says clicking Cancel sends `SIGTERM`. The
documentation does not describe a build-process API, environment variable, or
other supported signal metadata that lets the script distinguish that Cancel
from another executive-level `SIGTERM`.

One publishing build logged both the production builder and canonical `npm run
build` exiting successfully, then the outer build shell received `SIGTERM`
before its artifact-verification steps. The wrapper's phase label can therefore
still name compilation even when the inner build returned success; correlate
child exit records with the shell trap before attributing the failure to a
compiler or packer.

Web research (Dec 2026) found no Replit page documenting build-time limits, build memory limits, or a SIGTERM cause for builds. Replit docs call a runtime `SIGTERM` a normal graceful stop; OOM kills are `SIGKILL` (exit 137), not SIGTERM. Usage-based-billing spend limits block usage-based services; a build suspended with reason `ubb` was marked suspended ~2.5 hours after a later build was SIGTERMed, so billing suspension did not coincide with that SIGTERM.

**Why:** Ignoring supervisor termination would defeat cancellation, risk leaving
partial work running, and falsely imply a build completed. The documented Cancel
signal is indistinguishable to the current build handler; retained logs do not
establish who sent an executive-level signal.

**How to apply:** Honor executive-level shutdown signals and drain owned child
processes. Retry only a specifically retryable child-task interruption after
verifying that its output is staged atomically and safe to resume. Never count
an interrupted task or build as successful; use the platform's retained build
logs to investigate external signal origin. When a broad wrapper phase is
reported, compare nested child exit messages to determine whether that phase
actually failed. Do not add automatic executive-level resume unless Replit
provides a supported, trustworthy cancellation reason to the build process.
