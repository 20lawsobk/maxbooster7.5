---
name: Deployment pack-phase bottlenecks
description: Static review of build plan tasks 12-18 (pack_node through finalize); no timing logs existed, so findings are unmeasured.
---

Plan order in script/deployment/plans.mjs: 12 pack_node, 13 pack_python, 14 pack_maxcore, 15 pack_pdim, 16 source, 17 remainder, 18 finalize.

Suspected overhead (verify with real phase timings before changing): each directory capsule hashes its whole input tree twice, runs zstd -19 --long=27, then `tar --zstd --compare`, rehashes the output and copies it out of `.deployment-capsule-cache`, which finalize deletes, so the cache never hits in a disposable build. `source` waits on all packs although only `prune` must precede it (it removes script/). pack_node is gated behind prune's audits.

**Why:** the owner asked for bottleneck review of tasks 12/18 onward; no timing log was available.
**How to apply:** capture the executive's per-task durations first; do not reorder or drop verification without a measured gain and a rehearsal.
