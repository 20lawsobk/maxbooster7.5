"""Backend contract and adapter for evaluating V2 against MaxCore's GPU path.

This layer delegates to the existing HyperGPU instance, except for the staged
small-shape decode kernel under evaluation. That compiled host kernel is not
enabled in the serving bootstrap. The adapter becomes eligible for production
routing only after performance and full serving acceptance pass.
"""
from __future__ import annotations

from typing import Protocol, runtime_checkable

import numpy as np


@runtime_checkable
class V2ComputeBackend(Protocol):
    """The tensor operations V2 may use on MaxCore's supported compute path."""

    def gemm(self, a: np.ndarray, b: np.ndarray) -> np.ndarray: ...

    def gemm_batched(self, a: np.ndarray, b: np.ndarray) -> np.ndarray: ...

    def attention(
        self,
        q: np.ndarray,
        k: np.ndarray,
        v: np.ndarray,
        causal: bool = False,
    ) -> np.ndarray: ...

    def conv2d(
        self,
        x: np.ndarray,
        weights: np.ndarray,
        stride: int = 1,
        padding: int = 0,
    ) -> np.ndarray: ...

    def softmax(self, x: np.ndarray, axis: int = -1) -> np.ndarray: ...

    def layer_norm(
        self,
        x: np.ndarray,
        gamma: np.ndarray,
        beta: np.ndarray,
        eps: float = 1e-5,
    ) -> np.ndarray: ...

    def add(self, a: np.ndarray, b: np.ndarray) -> np.ndarray: ...

    def status(self) -> dict: ...


class HyperGPUBackendAdapter:
    """Expose the compatible V2 tensor contract through one live HyperGPU.

    Callers must supply an initialized HyperGPU object. The adapter never
    constructs an alternate engine, catches execution errors, or falls back to
    host-side V2 implementations for general operations. Its experimental
    small-shape decode kernel is isolated and fails closed if unavailable.
    """

    _REQUIRED_METHODS = (
        "gemm",
        "gemm_batched",
        "attention",
        "conv2d",
        "softmax",
        "layer_norm",
        "add",
        "status",
    )

    def __init__(self, gpu: object):
        if gpu is None:
            raise ValueError("an initialized HyperGPU instance is required")
        missing = [
            name for name in self._REQUIRED_METHODS
            if not callable(getattr(gpu, name, None))
        ]
        if missing:
            raise TypeError(
                "HyperGPU instance is missing required operations: "
                + ", ".join(missing)
            )
        self._gpu = gpu

    @property
    def gpu(self) -> object:
        return self._gpu

    def gemm(self, a: np.ndarray, b: np.ndarray) -> np.ndarray:
        return self._gpu.gemm(a, b)

    def gemm_batched(self, a: np.ndarray, b: np.ndarray) -> np.ndarray:
        return self._gpu.gemm_batched(a, b)

    def attention(
        self,
        q: np.ndarray,
        k: np.ndarray,
        v: np.ndarray,
        causal: bool = False,
    ) -> np.ndarray:
        if (
            getattr(q, "ndim", None) == 3
            and q.shape[1] == 1
            and getattr(k, "ndim", None) == 3
            and getattr(v, "shape", None) == getattr(k, "shape", None)
            and q.shape[0] == k.shape[0]
            and q.shape[2] == k.shape[2]
            and q.shape[0] <= 4
            and q.shape[2] <= 64
            and k.shape[1] <= 128
        ):
            from .native_attention import get_fused_decode_attention

            return get_fused_decode_attention()(q, k, v, causal=causal)
        return self._gpu.attention(q, k, v, causal=causal)

    def conv2d(
        self,
        x: np.ndarray,
        weights: np.ndarray,
        stride: int = 1,
        padding: int = 0,
    ) -> np.ndarray:
        return self._gpu.conv2d(x, weights, stride=stride, padding=padding)

    def softmax(self, x: np.ndarray, axis: int = -1) -> np.ndarray:
        return self._gpu.softmax(x, axis=axis)

    def layer_norm(
        self,
        x: np.ndarray,
        gamma: np.ndarray,
        beta: np.ndarray,
        eps: float = 1e-5,
    ) -> np.ndarray:
        return self._gpu.layer_norm(x, gamma, beta, eps=eps)

    def add(self, a: np.ndarray, b: np.ndarray) -> np.ndarray:
        return self._gpu.add(a, b)

    def status(self) -> dict:
        return self._gpu.status()
