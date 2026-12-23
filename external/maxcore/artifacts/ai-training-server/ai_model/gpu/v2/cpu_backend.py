"""CPU-only classical backend for the staged Digital GPU V2 API.

This backend implements real host computation. It does not claim GPU hardware
execution and is not connected to MaxCore's production serving route.
"""
from __future__ import annotations

import numpy as np

from ai_model.gpu.native.kernels import get_native_kernels
from .native_attention import get_fused_decode_attention


def _float32(value, name: str) -> np.ndarray:
    if isinstance(value, np.ndarray) and value.dtype == np.float32 and value.flags.c_contiguous:
        array = value
    else:
        array = np.asarray(value)
    if array.dtype != np.float32:
        array = array.astype(np.float32, copy=False)
    if not array.flags.c_contiguous:
        array = np.ascontiguousarray(array)
    if array.size == 0:
        raise ValueError(f"{name} cannot be empty")
    return array


class CPUClassicalBackend:
    """Vectorized CPU execution for the V2 classical tensor contract."""

    def gemm(self, a: np.ndarray, b: np.ndarray) -> np.ndarray:
        lhs = _float32(a, "left matrix")
        rhs = _float32(b, "right matrix")
        if lhs.ndim != 2 or rhs.ndim != 2 or lhs.shape[1] != rhs.shape[0]:
            raise ValueError(f"incompatible GEMM shapes: {lhs.shape} x {rhs.shape}")
        return np.matmul(lhs, rhs)

    def gemm_batched(self, a: np.ndarray, b: np.ndarray) -> np.ndarray:
        lhs = _float32(a, "left batch")
        rhs = _float32(b, "right batch")
        if lhs.ndim < 2 or rhs.ndim < 2 or lhs.shape[-1] != rhs.shape[-2]:
            raise ValueError(f"incompatible batched GEMM shapes: {lhs.shape} x {rhs.shape}")
        try:
            return np.matmul(lhs, rhs)
        except ValueError as exc:
            raise ValueError(f"incompatible batched GEMM shapes: {lhs.shape} x {rhs.shape}") from exc

    def attention(
        self,
        q: np.ndarray,
        k: np.ndarray,
        v: np.ndarray,
        causal: bool = False,
    ) -> np.ndarray:
        queries = _float32(q, "queries")
        keys = _float32(k, "keys")
        values = _float32(v, "values")
        if queries.ndim != 3 or keys.ndim != 3 or values.ndim != 3:
            raise ValueError("attention expects Q/K/V shaped [B, T, D]")
        if keys.shape != values.shape or queries.shape[0] != keys.shape[0]:
            raise ValueError("attention requires matching K/V and batch dimensions")
        if queries.shape[-1] != keys.shape[-1]:
            raise ValueError("attention query/key dimensions differ")

        batch, query_tokens, dims = queries.shape
        key_tokens = keys.shape[1]
        if query_tokens == 1 and batch <= 4 and key_tokens <= 128 and dims <= 64:
            kernel = get_fused_decode_attention()
            if kernel.available:
                return kernel(queries, keys, values, causal=causal)

        scores = np.matmul(queries, keys.transpose(0, 2, 1))
        scores *= np.float32(1.0 / np.sqrt(dims))
        if causal and query_tokens > 1:
            mask = np.triu(
                np.full((query_tokens, key_tokens), -1e9, dtype=np.float32),
                k=1,
            )
            scores += mask
        scores -= scores.max(axis=-1, keepdims=True)
        np.exp(scores, out=scores)
        scores /= scores.sum(axis=-1, keepdims=True)
        return np.matmul(scores, values)

    def conv2d(
        self,
        x: np.ndarray,
        weights: np.ndarray,
        stride: int = 1,
        padding: int = 0,
    ) -> np.ndarray:
        image = _float32(x, "input")
        filters = _float32(weights, "weights")
        if image.ndim != 4 or filters.ndim != 4:
            raise ValueError("conv2d expects X=[B,C,H,W] and W=[O,C,kH,kW]")
        if stride <= 0 or padding < 0:
            raise ValueError("stride must be positive and padding non-negative")
        batch, channels = image.shape[:2]
        out_channels, filter_channels, kh, kw = filters.shape
        if channels != filter_channels:
            raise ValueError("conv2d input/filter channel counts differ")
        if padding:
            image = np.pad(
                image,
                ((0, 0), (0, 0), (padding, padding), (padding, padding)),
            )
        if image.shape[2] < kh or image.shape[3] < kw:
            raise ValueError("conv2d kernel is larger than the padded input")
        windows = np.lib.stride_tricks.sliding_window_view(
            image, (kh, kw), axis=(2, 3)
        )[:, :, ::stride, ::stride, :, :]
        out_h, out_w = windows.shape[2:4]
        columns = np.ascontiguousarray(
            windows.transpose(0, 2, 3, 1, 4, 5)
        ).reshape(batch * out_h * out_w, channels * kh * kw)
        output = np.matmul(
            columns,
            filters.reshape(out_channels, -1).T,
        )
        return output.reshape(batch, out_h, out_w, out_channels).transpose(0, 3, 1, 2)

    def softmax(self, x: np.ndarray, axis: int = -1) -> np.ndarray:
        values = _float32(x, "softmax input")
        if not -values.ndim <= axis < values.ndim:
            raise ValueError("softmax axis is out of range")
        if axis == -1 or axis == values.ndim - 1:
            shape = values.shape
            cols = shape[-1]
            rows = int(np.prod(shape[:-1])) if values.ndim > 1 else 1
            return get_native_kernels().softmax_rows(
                values.reshape(rows, cols)
            ).reshape(shape)
        shifted = values - values.max(axis=axis, keepdims=True)
        exponents = np.exp(shifted)
        return exponents / exponents.sum(axis=axis, keepdims=True)

    def layer_norm(
        self,
        x: np.ndarray,
        gamma: np.ndarray,
        beta: np.ndarray,
        eps: float = 1e-5,
    ) -> np.ndarray:
        values = _float32(x, "layer norm input")
        scale = np.asarray(gamma, dtype=np.float32).reshape(-1)
        offset = np.asarray(beta, dtype=np.float32).reshape(-1)
        if values.ndim == 0 or scale.size != values.shape[-1] or offset.size != values.shape[-1]:
            raise ValueError("layer norm parameters must match the final input dimension")
        if eps <= 0:
            raise ValueError("layer norm epsilon must be positive")
        shape = values.shape
        cols = shape[-1]
        rows = int(np.prod(shape[:-1])) if values.ndim > 1 else 1
        result = get_native_kernels().layernorm_rows(
            values.reshape(rows, cols),
            scale,
            offset,
            eps=eps,
        )
        return result.reshape(shape)

    def add(self, a: np.ndarray, b: np.ndarray) -> np.ndarray:
        lhs = _float32(a, "left addend")
        rhs = _float32(b, "right addend")
        if lhs.shape != rhs.shape:
            raise ValueError(f"ADD shape mismatch: {lhs.shape} vs {rhs.shape}")
        return np.add(lhs, rhs)

    def status(self) -> dict:
        return {
            "backend": "numpy-cpu",
            "hardware_execution": False,
            "operations": [
                "gemm",
                "batched_gemm",
                "attention",
                "conv2d",
                "softmax",
                "layer_norm",
                "add",
            ],
        }
