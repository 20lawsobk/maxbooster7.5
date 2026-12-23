# Digital GPU V2 CPU evaluation candidate

This package provides a CPU-only implementation of the V2 classical tensor
surface. It is an isolated performance candidate, not the active MaxCore model
serving route.

## Runtime boundaries

- `CPUClassicalBackend` runs GEMM, batched GEMM, attention, convolution,
  softmax, layer normalization, and addition on the host CPU.
- Decode attention uses a compiled, fused CPU kernel for small shapes. Longer
  decode shapes use a CPU NumPy path that avoids V1's key-transpose copy.
- The backend reports `hardware_execution: false`. It does not simulate
  quantum hardware and does not claim physical GPU or QPU execution.
- The uploaded V2 archive permits QPU jobs only through a configured physical
  gateway. No gateway credentials are used here, and no hardware job has run.
- `server.py` remains unchanged. Project rules require MaxCore's supported
  digital-GPU inference path and prohibit replacing it with CPU-model inference
  or a CPU fallback.

## ZIP archive coverage

Run the archive audit from the AI training server directory:

```bash
PYTHONPATH=. python -m unittest ai_model.gpu.tests.test_v2_archive_inventory
```

The audit checks the exact 36 ZIP members, reconstructs their intended package
layout in a temporary directory, imports all 27 executable implementation
modules, executes the archive's own test suite, checks the seven empty package
markers, and reads the README's hardware and limitation statements. It performs
no gateway requests. Passing this audit proves archive-level import and test
coverage; it does **not** mean those 36 entries are loaded by MaxCore production.

## Matched CPU benchmark

Run the parity and speed comparison from the AI training server directory:

```bash
PYTHONPATH=. python -m ai_model.gpu.v2.benchmark --minimum-speedup 1.5 --repeats 9 --blas-threads 1
```

The benchmark measures V1's best HyperGPU core methods against the isolated V2
CPU backend, verifies output parity, and reports medians per operation. Its
default threshold requires V2 throughput to reach 150% of V1. The benchmark
exits nonzero if any operation misses the threshold. `--blas-threads` applies
the same BLAS thread limit to both sides when `threadpoolctl` is available.

The latest recorded local run used one BLAS thread, nine paired timing repeats
per process, and three fresh processes. All output-parity checks passed, but
only six of eleven operations cleared 1.5x:

| Operation | Median speedup | 1.5x gate |
|---|---:|---|
| GEMM 16×16 | 2.068× | Pass |
| GEMM 32×32 | 1.735× | Pass |
| GEMM 64×64 | 1.241× | Miss |
| Batched GEMM 2×16×16 | 2.878× | Pass |
| Decode attention 64×32 | 2.449× | Pass |
| Decode attention 256×64 | 3.303× | Pass |
| Decode attention 1024×128 | 7.740× | Pass |
| Conv2D 16×16 | 1.196× | Miss |
| Softmax 128×64 | 0.835× | Miss |
| Layer norm 128×64 | 0.983× | Miss |
| Add 4096 | 0.803× | Miss |

The complete report and earlier measurements are in
`benchmark_baseline.json`. The 150% target is not met across all operation
categories.

These are local host measurements, not physical-accelerator evidence. Do not
route production inference through V2 unless performance and the full
awareness/generation acceptance path pass on the intended target.
