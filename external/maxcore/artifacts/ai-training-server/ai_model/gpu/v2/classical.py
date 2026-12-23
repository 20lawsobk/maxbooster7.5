"""V2-style tensor API backed by the staged backend adapter."""
from __future__ import annotations

from .backend import V2ComputeBackend


class DigitalGPUV2:
    """V2 facade that exposes only the staged backend's supported operations.

    This intentionally ports the useful model-compute surface rather than the
    archive's Python rasterizer or list-based reference kernels. Backend
    failures remain visible.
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
        # Bind the backend methods once rather than adding an extra Python
        # forwarding frame to every small inference operation.
        self.vector_add = backend.add
        self.matmul = backend.gemm
        self.batched_matmul = backend.gemm_batched
        self.attention = backend.attention
        self.conv2d = backend.conv2d
        self.softmax = backend.softmax
        self.layer_norm = backend.layer_norm
        self.status = backend.status
