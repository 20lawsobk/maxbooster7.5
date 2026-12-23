# MaxCore GPU V2 integration boundary

This package establishes a compatible interface for evaluating V2 tensor
operations. It is **not** selected by `server.py` and does not replace the
active HyperGPU model-serving path.

## What is in scope

`HyperGPUBackendAdapter` exposes only operations already supported by the
canonical MaxCore engine: GEMM, batched GEMM, attention, convolution, softmax,
layer normalization, addition, and status. It delegates to the supplied
HyperGPU instance except for the staged short-decode experiment described below.

For decode attention only, V2 has a fused native kernel for small batches
(`B <= 4`, `T <= 128`, `D <= 64`). Larger or incompatible shapes stay on
HyperGPU's existing attention path. If the fused kernel cannot compile, V2
fails explicitly rather than silently selecting another implementation. This
compiled host kernel is an isolated candidate, not a production serving route;
its local timing is not proof of exclusive digital-GPU serving or physical
accelerator throughput.

The archive's rasterizer, ray tracing, Python-loop tensor kernels, and remote
quantum-device gateway are not inference replacements. Keep any QPU control
plane outside model serving. No provider credentials or remote jobs belong in
this adapter.

## Performance acceptance

Run the matched local benchmark from the AI training server directory:

```bash
PYTHONPATH=. python -m ai_model.gpu.v2.benchmark
```

The benchmark compares V2's public facade with V1's best core methods, checks
output parity, and reports per-operation medians. It exits
nonzero if any matched operation misses the requested speedup (default 1.5x,
meaning V2 must reach 150% of V1's throughput):

```bash
PYTHONPATH=. python -m ai_model.gpu.v2.benchmark --minimum-speedup 1.5
```

These are host-runtime measurements, not physical-chip throughput evidence.
The benchmark's isolated no-persistence cache stub prevents writes to shared
PDIM state; it does not replace the computation. Do not route production
inference through V2 until the benchmark and the full awareness/generation
acceptance path pass on the intended target.

The initial kernel-level V1 reference measurements are recorded in
`benchmark_baseline.json`. They are historical measurements from this host and
must be refreshed on the same target before making a release claim.
