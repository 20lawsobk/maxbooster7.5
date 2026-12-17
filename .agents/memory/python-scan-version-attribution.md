---
name: Python scan version attribution
description: Verify the resolved Python dependency version when a scan reports a version inconsistent with its manifest.
---

When a dependency scanner reports a Python version that the current constraints exclude, resolve the exact requirements and compare them with the lockfiles before changing pins. Do not suppress the finding or add an arbitrary exact pin.

**Why:** A dependency audit reported AnyIO 4.9.0 against a current `>=4.14.2,<5` requirement; a fresh resolver selected 4.16.0. The scan result remains a release blocker until a fresh scan confirms the corrected attribution.

**How to apply:** Use the package manager to resolve the relevant manifest without installing or restarting the running app. Keep the security gate unresolved until the scan or actual publishing builder confirms the safe version.

Later evidence: for `requirements.txt` the scanner reported the same old transitive versions even after adding range floors (`pygments>=2.20.0,<3` still reported 2.9.0). Ranges appear to be compared lexicographically; only exact pins (`==`) changed the attribution. Lockfiles (uv.lock, pnpm, npm, Cargo, go.mod) are read as written, so fix those by relocking.

Also: the scanner walks tracked snapshot copies and counts their manifests, so every copy needs fixing or removal. The 3 GB `.task123-publishing-candidate` copy was removed at the owner's request (it kept collecting new advisories, e.g. a critical vite finding); `.pdim-scratch-external_maxcore-989` remains. New advisories appear over time, so a clean scan can go stale before a publish. npm exact-pinned transitive deps (e.g. bullmq→semver) need scoped `overrides`; `npm install --package-lock-only` rewrites `resolved` to the internal package-firewall host, so sed it back to registry.npmjs.org.
