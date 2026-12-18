---
name: .replit port-mapping edits and the PortContract check
description: Why the "Start application" workflow can fatally abort at boot over a .replit [[ports]] mismatch, how to diagnose it, and the required edit procedure.
---

This repo's `scripts/check-port-contract.ts` (run from `scripts/start-dev.sh` before
the app boots) fails closed: it requires exactly one `.replit` `[[ports]]` entry
with `externalPort = 80` (Replit's default public port), and that entry's
`localPort` must equal the app's real listen port (`runtimePorts.app`, i.e. the
resolved `PORT` env value from `server/config/ports.ts`, normally 5000). If
`.replit` maps port 80 to any other `localPort` — including a legitimate
internal service — startup aborts immediately with `[PortContract] FATAL`,
producing a full outage (not just a broken preview).

**Why:** `.replit`'s port table and the app's own runtime port config are edited
independently and can drift silently. This project also runs its own DNS
nameserver (`server/nameserver.ts`) on port 5353 for custom-domain/GeoDNS
routing — a legitimate internal-ish service that is easy to mistake for "the
app" when skimming `.replit`, but it is not tracked in `server/config/ports.ts`
at all (that module only lists API sidecars like pdim/diffusion/maxcore).

**How to apply:** When this FATAL appears, read `.replit`'s `[[ports]]` table
and swap so the app's `localPort` owns `externalPort = 80`, moving whatever it
displaces to a different free externalPort — never delete a service's mapping
outright without checking it's still reachable somewhere. Preserve the
"no duplicate localPort/externalPort" invariant across the whole table.
`.replit` cannot be edited with the normal file-edit tool; write the full
corrected TOML to a temp file (copy + targeted `sed` by line number is safer
than retyping, since the file also holds every production secret inline under
`[userenv.shared]`) and call `verifyAndReplaceDotReplit({ tempFilePath })`.
Restart the workflow and confirm the `[PortContract] ✅ .replit public mapping
exposes only the app listener` log line before trusting the fix.

The verified replacement callback requires an absolute temp path **inside the
workspace**, not `/tmp` and not a relative path. Preserve values without printing
them; remove the temporary copy after replacement. Internal MaxCore/Redis mappings
must omit `externalPort`, not merely use a different public port.

**Why:** Preview can acquire sidecar public mappings while the services run, so
the next strict startup can reject a configuration that previously passed.
Recheck only the port blocks when this occurs; do not weaken the port contract.

Omitting `externalPort` alone was repeatedly undone by development port detection
after startup. Explicitly setting `exposeLocalhost = false` on each private
sidecar entry, as documented by Replit, left zero public sidecar mappings while
the running preview and loaded-model readiness remained healthy. Preserve this
setting when maintaining the port table; never remove the startup security gate.

A later workspace restart or a test process binding an internal port restored
public sidecar mappings even after verified replacement and successful startup
with private mappings.

**Why:** A browser evaluation lost its running session when the workspace
restarted; the next boot failed the same port contract and direct inspection
confirmed the mappings had reverted. A later unit-test run also coincided with
port 6379 being exposed again. A successful replacement is not durable evidence
after workspace restart or later process/port discovery.

**How to apply:** Recheck the actual port blocks after startup and after any
test/process run that may bind internal ports. Restore private mappings only
after the last such process has started. Do not infer that
`exposeLocalhost=false` is still present, and do not weaken the internal-port
security gate to make checks pass.

A Git sync or workspace port-table refresh can leave private port blocks
without explicit `exposeLocalhost=false`, even when Git `HEAD` still contains
the flags and the public app mapping is correct.

**Why:** final verification found all 11 flags in Git `HEAD` but absent from
the working `.replit` file.

**How to apply:** after each rebase, merge, or port-discovery event, inspect
every actual working port block and rerun the configuration and port-contract
tests before accepting current readiness evidence. Reapply the flags after the
last test that binds internal ports. Edit `.replit` only through the verified
replacement callback described above.

A full root-CI run can also trigger the rewrite when its child processes run in
an unprivileged network namespace; that namespace isolates sockets but not
Replit's workspace port discovery.

**Why:** On 2026-12-18, root CI again added `53 → 3001` and removed all 11
private-port flags during a network-isolated full run. Host socket inspection
showed no listeners. Post-run restoration cannot prove that the configuration
stayed stable while tests executed.

**How to apply:** Do not treat a network namespace as protection from Replit's
workspace updater. Use a separate workspace or a supported port-discovery
control for full source-bound sweeps. If unavailable, stop and report the
full-sweep gate as blocked; restore through the verified callback, then rerun
focused port tests. Never claim a stable full run based only on post-run
restoration.
