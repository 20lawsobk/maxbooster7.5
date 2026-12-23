"""Backend contract and adapter for evaluating V2 against MaxCore's GPU path.

This layer intentionally delegates to the existing HyperGPU instance. It does
not provide a Python/CPU fallback and is not enabled in the serving bootstrap.
The adapter becomes eligible for production routing only after the matched
benchmark suite demonstrates the required improvement without numerical drift.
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
    host-side V2 implementations.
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
