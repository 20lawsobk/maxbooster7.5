"""SM102 kernel implementations on the digital GPU.

Each function here is the digital-GPU equivalent of a .cu kernel in this
directory.  They are registered in the CUDANvcc kernel registry so that
compiling any of the SM102 source files returns callables backed by these
implementations.

Execution model
───────────────
Rather than interpreting the CUDA thread loop one thread at a time, each
implementation is *vectorised over the full block/grid* using the digital
GPU's SIMDCore / HyperSIMDCore — the same way hardware executes warps in
lock-step.  The CUDARuntime context (grid/block dims, shared memory) is
passed in but the heavy math always flows through the GPU object.
"""
from __future__ import annotations

import math
from typing import Optional, Tuple

import numpy as np

from ai_model.gpu.native.cuda.runtime import CUDARuntime

# Precision helpers — precision.py already implements OCP fp8
try:
    from ai_model.gpu.precision import quantize as _prec_quantize  # type: ignore
    def _to_fp8_e4m3(arr: np.ndarray) -> np.ndarray:
        return _prec_quantize(arr.astype(np.float32), "fp8_e4m3")
    def _to_fp8_e5m2(arr: np.ndarray) -> np.ndarray:
        return _prec_quantize(arr.astype(np.float32), "fp8_e5m2")
except Exception:
    def _to_fp8_e4m3(arr): return arr.astype(np.float32)   # graceful fallback
    def _to_fp8_e5m2(arr): return arr.astype(np.float32)


# ---------------------------------------------------------------------------
# flash_attn_sm102  —  FP8 flash attention (e4m3 or e5m2)
#
# Maps to: flashattn_sm102.cu  /  flash_attn_sm102_kernel<FP8_FORMAT>
#
# Signature match (CUDA):
#   flash_attn_sm102_kernel<FP8_E4M3>(Q, K, V, O, B, H, T, D, causal)
#
# Digital GPU execution:
#   1. Quantise Q/K/V to the requested fp8 grid (precision.py)
#   2. Run HyperSIMDCore.flash_attention (online softmax, block_size=32)
#      for every (batch, head) independently — matches the per-bh block
#      launch in the .cu kernel
#   3. Cast output to fp16 (matches __half* O in the kernel)
# ---------------------------------------------------------------------------

def flash_attn_sm102(
    rt: CUDARuntime,
    Q: np.ndarray,          # [B, H, T, D]  float32 on entry
    K: np.ndarray,
    V: np.ndarray,
    O: np.ndarray,          # [B, H, T, D]  fp16 output, written in-place
    causal: bool = False,
    fp8_format: str = "e4m3",   # "e4m3" | "e5m2"
    _gpu=None,              # HyperGPU / HyperSIMDCore instance (injected by nvcc)
) -> None:
    """Digital-GPU execution of flash_attn_sm102_kernel."""
    Q, K, V, O = map(np.asarray, (Q, K, V, O))
    if (Q.ndim != 4 or K.shape != Q.shape or V.shape != Q.shape or O.shape != Q.shape
            or min(Q.shape, default=0) < 1):
        raise ValueError("Flash attention requires matching non-empty [B,H,T,D] arrays")
    if O.dtype != np.float16:
        raise ValueError("SM102 flash attention output must be float16")
    if fp8_format not in ("e4m3", "e5m2"):
        raise ValueError("fp8_format must be 'e4m3' or 'e5m2'")
    if not all(np.isfinite(value).all() for value in (Q, K, V)):
        raise ValueError("Flash attention inputs must be finite")

    to_fp8 = _to_fp8_e4m3 if fp8_format == "e4m3" else _to_fp8_e5m2

    B, H, T, D = Q.shape

    # Quantise to fp8 (models the fp8 register file in hardware)
    Q8 = to_fp8(Q)
    K8 = to_fp8(K)
    V8 = to_fp8(V)

    core = _gpu.core if _gpu is not None else None
    bh = int(rt.block_idx.x)
    if bh >= B * H:
        return
    b, h = divmod(bh, H)
    q, k, v = Q8[b, h], K8[b, h], V8[b, h]

    if core is not None and callable(getattr(core, "flash_attention", None)):
        # One CUDA grid block owns one (batch, head) pair.
        out_bh = core.flash_attention(
            q[None], k[None], v[None], causal=causal
        )[0]
    else:
        # Compatibility path for explicitly software-backed launches.
        scale = 1.0 / np.sqrt(D)
        scores = (q @ k.T) * scale
        if causal:
            mask = np.triu(np.ones((T, T), dtype=bool), k=1)
            scores[mask] = -np.inf
        scores -= scores.max(axis=-1, keepdims=True)
        weights = np.exp(scores)
        weights /= weights.sum(axis=-1, keepdims=True)
        out_bh = weights @ v

    O[b, h] = out_bh.astype(np.float16)

    rt.syncthreads()


# ---------------------------------------------------------------------------
# im2col_sm102  —  scatter input patches to column buffer
#
# Maps to: conv_sm102.cu  /  im2col_sm102_kernel
#
# Signature match (CUDA):
#   im2col_sm102_kernel(x, cols, N, C, H, W, K, stride, padding, out_h, out_w)
#
# Digital GPU: stride_tricks zero-copy view (matches HyperSIMDCore.conv2d
# internal im2col), mirrors what the hardware kernel does per thread block.
# ---------------------------------------------------------------------------

def im2col_sm102(
    rt: CUDARuntime,
    x: np.ndarray,          # [N, C, H, W]  float16
    cols: np.ndarray,       # [N, C*K*K, out_h*out_w]  output, written in-place
    stride: int = 1,
    padding: int = 0,
    _gpu=None,
) -> None:
    """Digital-GPU execution of im2col_sm102_kernel."""
    x, cols = np.asarray(x), np.asarray(cols)
    if x.ndim != 4 or cols.ndim != 3:
        raise ValueError("im2col expects x[N,C,H,W] and cols[N,C*K*K,OH*OW]")
    N, C, H, W = x.shape
    if N < 1 or C < 1 or H < 1 or W < 1:
        raise ValueError("im2col input dimensions must be non-zero")
    if (type(stride) is not int or stride < 1 or type(padding) is not int
            or padding < 0 or cols.shape[0] != N or cols.shape[1] % C):
        raise ValueError("Invalid im2col stride, padding, or output shape")

    kernel_area = cols.shape[1] // C
    K = math.isqrt(kernel_area)
    if K < 1 or K * K != kernel_area:
        raise ValueError("im2col channel dimension must encode a square kernel")
    out_h = (H + 2 * padding - K) // stride + 1
    out_w = (W + 2 * padding - K) // stride + 1
    if out_h < 1 or out_w < 1 or cols.shape[2] != out_h * out_w:
        raise ValueError("im2col output shape does not match input geometry")

    block_size = int(rt.block_dim.x)
    if block_size < 1:
        raise ValueError("im2col block size must be positive")
    n, c, z = int(rt.block_idx.x), int(rt.block_idx.y), int(rt.block_idx.z)
    if n >= N or c >= C:
        return
    first = z * block_size
    last = min(first + block_size, out_h * out_w)
    if first >= last:
        return

    positions = np.arange(first, last)
    output_h = positions // out_w
    output_w = positions % out_w
    kernel = np.arange(K)
    row_indices = output_h[:, None] * stride - padding + kernel[None, :]
    col_indices = output_w[:, None] * stride - padding + kernel[None, :]
    valid = ((row_indices[:, :, None] >= 0) & (row_indices[:, :, None] < H)
             & (col_indices[:, None, :] >= 0) & (col_indices[:, None, :] < W))
    safe_rows = np.clip(row_indices, 0, H - 1)
    safe_cols = np.clip(col_indices, 0, W - 1)
    patches = x[n, c][safe_rows[:, :, None], safe_cols[:, None, :]].copy()
    patches[~valid] = 0
    channel_slice = slice(c * K * K, (c + 1) * K * K)
    cols[n, channel_slice, positions] = patches.reshape(last - first, K * K)

    rt.syncthreads()


# ---------------------------------------------------------------------------
# conv_wmma_sm102  —  WMMA tensor-core GEMM over the im2col column buffer
#
# Maps to: conv_sm102.cu  /  conv_wmma_sm102_kernel
#
# Each warp owns a 16×16 output tile (wmma::fragment<16,16,16>).
# Digital GPU: TensorCoreUnit.mixed_precision_matmul with fp16 accumulation.
# ---------------------------------------------------------------------------

def conv_wmma_sm102(
    rt: CUDARuntime,
    A: np.ndarray,      # [M, K]  half — reshaped cols
    B: np.ndarray,      # [N, K]  half — weight matrix (col-major in wmma)
    C: np.ndarray,      # [M, N]  half — output, written in-place
    _gpu=None,
) -> None:
    """Digital-GPU execution of conv_wmma_sm102_kernel."""
    A, B, C = map(np.asarray, (A, B, C))
    if (A.ndim != 2 or B.ndim != 2 or C.ndim != 2
            or A.shape[1] != B.shape[1]
            or C.shape != (A.shape[0], B.shape[0])):
        raise ValueError("WMMA convolution requires A[M,K], B[N,K], C[M,N]")
    if A.shape[1] < 1:
        raise ValueError("WMMA reduction dimension must be positive")
    M, K = A.shape
    N = B.shape[0]
    if C.dtype != np.float16:
        raise ValueError("SM102 WMMA output must be float16")

    tile = 16
    block_x, block_y = int(rt.block_dim.x), int(rt.block_dim.y)
    warp_rows = block_x // rt.WARP_SIZE
    warp_cols = block_y
    if block_x % rt.WARP_SIZE or warp_rows < 1 or warp_cols < 1:
        raise ValueError("WMMA block dimensions must contain whole warp tiles")
    first_m = int(rt.block_idx.x) * warp_rows
    first_n = int(rt.block_idx.y) * warp_cols
    core = _gpu.core if _gpu is not None else None
    tensor_units = getattr(core, "tensor_core_units", None) if core is not None else None
    if core is not None and not tensor_units:
        raise RuntimeError("SM102 WMMA requires an available DigitalGPU tensor core")
    tensor_core = tensor_units[0] if tensor_units else None
    padded_k = ((K + tile - 1) // tile) * tile

    for tile_m in range(first_m, min(first_m + warp_rows, (M + tile - 1) // tile)):
        row_start = tile_m * tile
        row_end = min(row_start + tile, M)
        valid_rows = row_end - row_start
        for tile_n in range(first_n, min(first_n + warp_cols, (N + tile - 1) // tile)):
            col_start = tile_n * tile
            col_end = min(col_start + tile, N)
            valid_cols = col_end - col_start
            a_tile = np.zeros((tile, padded_k), dtype=np.float32)
            b_tile = np.zeros((tile, padded_k), dtype=np.float32)
            a_tile[:valid_rows, :K] = A[row_start:row_end].astype(np.float32, copy=False)
            b_tile[:valid_cols, :K] = B[col_start:col_end].astype(np.float32, copy=False)

            if tensor_core is not None:
                out_tile = tensor_core.mixed_precision_matmul(a_tile, b_tile.T)
            else:
                out_tile = a_tile @ b_tile.T
            C[row_start:row_end, col_start:col_end] = out_tile[
                :valid_rows, :valid_cols
            ].astype(C.dtype, copy=False)

    rt.syncthreads()


# ---------------------------------------------------------------------------
# reduction_current_sm102  —  shared-memory tree reduction dot product
#
# Maps to: reduction_sm102.cu  /  reduction_current_sm102_kernel
# ---------------------------------------------------------------------------

def reduction_current_sm102(
    rt: CUDARuntime,
    x: np.ndarray,      # [n]
    y: np.ndarray,      # [n]
    out: np.ndarray,    # [1]  accumulated in-place
    _gpu=None,
) -> None:
    """Shared-memory tree reduction — digital-GPU execution."""
    x, y, out = map(np.asarray, (x, y, out))
    if x.ndim != 1 or y.ndim != 1 or x.shape != y.shape or out.size != 1:
        raise ValueError("Reduction needs equal 1D inputs and one output value")
    if not np.issubdtype(out.dtype, np.floating):
        raise ValueError("Reduction output must use a floating-point dtype")
    block_size = int(rt.block_dim.x)
    if block_size < 1 or block_size & (block_size - 1):
        raise ValueError("Tree reduction block size must be a power of two")
    block = int(rt.block_idx.x)
    if block >= int(rt.grid_dim.x):
        return
    start = block * block_size
    if start >= x.size:
        return

    shared = rt.shared(block_size)
    shared[:] = 0.0
    end = min(start + block_size, x.size)
    valid = end - start
    shared[:valid] = x[start:end] * y[start:end]
    reduction_size = block_size // 2
    while reduction_size:
        rt.syncthreads()
        shared.view(0, reduction_size)[:] += shared.view(
            reduction_size, 2 * reduction_size
        )
        reduction_size >>= 1
    rt.syncthreads()
    rt.atomic_add(out, 0, float(shared[0]))


# ---------------------------------------------------------------------------
# reduction_redesigned_sm102  —  warp-shuffle grid-stride reduction
#
# Maps to: reduction_sm102.cu  /  reduction_redesigned_sm102_kernel
# Preferred path on SM102: ~32× fewer atomics than variant 1.
# ---------------------------------------------------------------------------

def reduction_redesigned_sm102(
    rt: CUDARuntime,
    x: np.ndarray,      # [n]
    y: np.ndarray,      # [n]
    out: np.ndarray,    # [1]  accumulated in-place
    _gpu=None,
) -> None:
    """Warp-shuffle grid-stride reduction — digital-GPU execution."""
    x, y, out = map(np.asarray, (x, y, out))
    if x.ndim != 1 or y.ndim != 1 or x.shape != y.shape or out.size != 1:
        raise ValueError("Reduction needs equal 1D inputs and one output value")
    if not np.issubdtype(out.dtype, np.floating):
        raise ValueError("Reduction output must use a floating-point dtype")
    block_size = int(rt.block_dim.x)
    grid_size = int(rt.grid_dim.x)
    lane_count = rt.WARP_SIZE
    if block_size < lane_count or block_size % lane_count:
        raise ValueError("Warp reduction block size must be a positive warp multiple")
    if grid_size < 1:
        raise ValueError("Warp reduction grid must contain at least one block")
    block = int(rt.block_idx.x)
    if block >= grid_size:
        return
    stride = block_size * grid_size
    first = block * block_size
    if first >= x.size:
        return

    # Emulate all threads in this block together. Keep the per-thread
    # grid-stride accumulation order, then apply the same five butterfly
    # shuffle stages independently to each warp.
    indices = first + np.arange(block_size, dtype=np.int64)
    sums = np.zeros(block_size, dtype=np.float32)
    n_steps = (x.size - first + stride - 1) // stride
    for step in range(n_steps):
        positions = indices + step * stride
        active = positions < x.size
        sums[active] += x[positions[active]] * y[positions[active]]

    warps = sums.reshape(-1, lane_count)
    for offset in (lane_count // 2, lane_count // 4, lane_count // 8,
                   lane_count // 16, lane_count // 32):
        warps[:, :lane_count - offset] += warps[:, offset:]
    for warp_sum in warps[:, 0]:
        rt.atomic_add(out, 0, float(warp_sum))
