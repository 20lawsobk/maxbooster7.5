---
name: Behavior-only source drift
description: Keep full verification runs source-bound when builds and tests rewrite generated evidence.
---

Source-drift identity should track behavior-relevant inputs, not every dirty path in the repository. Keep documentation, generated output, and test receipts in the inventory, but do not let their status alone invalidate unchanged application inputs.

**Why:** full builds and test runners can rewrite tracked generated bundles and evidence reports without changing behavior inputs; hashing the entire Git status made a valid full-run source comparison fail.

**How to apply:** when changing repository source-identity or final-sweep checks, classify changed paths before including them in the behavior-input digest. Preserve a separate complete inventory and cleanliness record.
