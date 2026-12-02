# MaxCore isolated recovery and bounded HTTP acceptance

**Result:** FAILED

**Run:** `python3 scripts/maxcore-isolated-recovery-acceptance.py`

- scope: isolated production journal/recovery/readiness functions; disposable fixture storage transport and loopback HTTP only
- production_data_touched: False
- inference_invoked: False
- stage: first_launch

Failure: RuntimeError: isolated child exited 1: Traceback (most recent call last):
  File "/home/runner/workspace/scripts/maxcore-isolated-recovery-acceptance.py", line 312, in <module>
    child(Path(sys.argv[2]), int(sys.argv[3]))
  File "/home/runner/workspace/scripts/maxcore-isolated-recovery-acceptance.py", line 34, in child
    from fastapi import FastAPI
ModuleNotFoundError: No module named 'fastapi'


## Limits

- Not the full MaxCore server or production inference; no model weights, quality, GPU or throughput-scale claims.
- Test-only fixture routes and local storage receipt; not a production PDIM or remote storage availability test.
- Instance-loss restore copied the same disposable filesystem to its original path; not off-host backup or cross-host failover.
- Bounded GET load measures only isolated journal/readiness HTTP, not generation throughput or application load.
