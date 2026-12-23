"""V2-style classical tensor API backed only by the supplied GPU contract."""
from __future__ import annotations

import numpy as np

from .backend import V2ComputeBackend


class DigitalGPUV2:
    """Classical V2 facade with no host-kernel fallback.

    This intentionally ports the useful model-compute surface rather than the
    archive's Python rasterizer or list-based reference kernels. Every method
    delegates to a compatible backend; backend failures remain visible.
    """

    def __init__(self, backend: V2ComputeBackend):
        required = (
            "gemm",
            "gemm_batched",
            "attention",
            "conv2d",
            "softmax",
            "layer_norm",
            "add",
            "status",
        )
        if backend is None or any(
            not callable(getattr(backend, name, None)) for name in required
        ):
            raise TypeError("DigitalGPUV2 requires a complete V2ComputeBackend")
        self.backend = backend

    def vector_add(self, a: np.ndarray, b: np.ndarray) -> np.ndarray:
        return self.backend.add(a, b)

    def matmul(self, a: np.ndarray, b: np.ndarray) -> np.ndarray:
        return self.backend.gemm(a, b)

    def batched_matmul(self, a: np.ndarray, b: np.ndarray) -> np.ndarray:
        return self.backend.gemm_batched(a, b)

    def attention(
        self,
        q: np.ndarray,
        k: np.ndarray,
        v: np.ndarray,
        causal: bool = False,
    ) -> np.ndarray:
        return self.backend.attention(q, k, v, causal=causal)

    def conv2d(
        self,
        x: np.ndarray,
        weights: np.ndarray,
        stride: int = 1,
        padding: int = 0,
    ) -> np.ndarray:
        return self.backend.conv2d(x, weights, stride=stride, padding=padding)

    def softmax(self, x: np.ndarray, axis: int = -1) -> np.ndarray:
        return self.backend.softmax(x, axis=axis)

    def layer_norm(
        self,
        x: np.ndarray,
        gamma: np.ndarray,
        beta: np.ndarray,
        eps: float = 1e-5,
    ) -> np.ndarray:
        return self.backend.layer_norm(x, gamma, beta, eps=eps)

    def status(self) -> dict:
        return self.backend.status()
