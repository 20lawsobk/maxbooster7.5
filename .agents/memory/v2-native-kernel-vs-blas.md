---
name: Native CPU kernels versus optimized BLAS
description: How to decide whether custom compiled CPU kernels actually improve a software-GPU path.
---

Do not assume a hand-written native loop will beat NumPy/OpenBLAS for small dense GEMM or convolution. In measured V2 work, naïve compiled loops were slower than the existing BLAS-backed path; `np.dot` beat wrapper-heavy `np.matmul(dtype=...)` for small single GEMMs, while 64×64 remained below the 1.5× target. A fused decode-attention kernel was materially faster because it removed intermediate score/matrix operations and avoided a key-transpose copy.

**Why:** the existing MaxCore CPU path already dispatches optimized BLAS and native SIMD kernels, so a new C function can lose to mature vectorized libraries once call and memory-layout costs are included.

**How to apply:** benchmark each kernel against the exact V1 operation, with matched thread limits and multiple fresh processes. Keep custom native code only when parity holds and the improvement reproduces; optimize data movement or fuse real operations before replacing mature BLAS loops.
