"""Fused single-query attention kernel for the staged V2 decode path."""
from __future__ import annotations

import ctypes
import math
import threading
from typing import Optional

import numpy as np

from ai_model.gpu.native.compiler import NativeCompiler


_SOURCE = r"""
#include <math.h>
#include <stddef.h>

void v2_attention_decode(const float* q,
                         const float* k,
                         const float* v,
                         float* out,
                         size_t batches,
                         size_t tokens,
                         size_t dims,
                         float scale) {
    float scores[128];
    for (size_t b = 0; b < batches; ++b) {
        const float* qb = q + b * dims;
        const float* kb = k + b * tokens * dims;
        const float* vb = v + b * tokens * dims;
        float maximum = -INFINITY;

        for (size_t t = 0; t < tokens; ++t) {
            const float* kt = kb + t * dims;
            float dot = 0.0f;
            for (size_t d = 0; d < dims; ++d)
                dot += qb[d] * kt[d];
            scores[t] = dot * scale;
            if (scores[t] > maximum)
                maximum = scores[t];
        }

        float denominator = 0.0f;
        for (size_t t = 0; t < tokens; ++t) {
            scores[t] = expf(scores[t] - maximum);
            denominator += scores[t];
        }
        const float inverse = 1.0f / denominator;
        for (size_t t = 0; t < tokens; ++t)
            scores[t] *= inverse;

        float* ob = out + b * dims;
        for (size_t d = 0; d < dims; ++d) {
            float sum = 0.0f;
            for (size_t t = 0; t < tokens; ++t)
                sum += scores[t] * vb[t * dims + d];
            ob[d] = sum;
        }
    }
}
"""


def _as_f32_c(value) -> np.ndarray:
    array = np.asarray(value)
    if array.dtype != np.float32:
        array = array.astype(np.float32, copy=False)
    if not array.flags.c_contiguous:
        array = np.ascontiguousarray(array)
    return array


class FusedDecodeAttention:
    """A compiled, fused kernel; unavailable compilers fail closed."""

    def __init__(self, compiler: Optional[NativeCompiler] = None):
        self.compiler = compiler or NativeCompiler(fast_math=False)
        self._library = self.compiler.compile(_SOURCE)
        self._function = None
        if self._library is not None:
            function = self._library.v2_attention_decode
            float_ptr = ctypes.POINTER(ctypes.c_float)
            function.argtypes = [
                float_ptr,
                float_ptr,
                float_ptr,
                float_ptr,
                ctypes.c_size_t,
                ctypes.c_size_t,
                ctypes.c_size_t,
                ctypes.c_float,
            ]
            function.restype = None
            self._function = function

    @property
    def available(self) -> bool:
        return self._function is not None

    def __call__(self, q, k, v, *, causal: bool = False) -> np.ndarray:
        q = np.asarray(q)
        k = np.asarray(k)
        v = np.asarray(v)
        if q.ndim != 3 or q.shape[1] != 1:
            raise ValueError("fused decode attention expects Q shaped [B, 1, D]")
        if k.ndim != 3 or v.ndim != 3 or k.shape != v.shape:
            raise ValueError("fused decode attention requires matching K/V [B, T, D]")
        batches, _, dims = q.shape
        if batches == 0 or dims == 0 or k.shape[0] != batches or k.shape[1] == 0 or k.shape[2] != dims:
            raise ValueError("fused decode attention received incompatible or empty shapes")
        if k.shape[1] > 128:
            raise ValueError("fused decode attention supports at most 128 cached tokens")
        if not self.available:
            reason = self.compiler.last_error or "native compiler unavailable"
            raise RuntimeError(f"V2 fused decode attention unavailable: {reason}")

        # A single query represents the current final token in the existing
        # decode API, so all cached keys are visible for either causal setting.
        del causal
        q = _as_f32_c(q)
        k = _as_f32_c(k)
        v = _as_f32_c(v)
        tokens = k.shape[1]
        output = np.empty((batches, 1, dims), dtype=np.float32)
        self._function(
            q.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            k.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            v.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            output.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            batches,
            tokens,
            dims,
            1.0 / math.sqrt(dims),
        )
        return output


_DEFAULT: Optional[FusedDecodeAttention] = None
_DEFAULT_LOCK = threading.Lock()


def get_fused_decode_attention() -> FusedDecodeAttention:
    global _DEFAULT
    if _DEFAULT is None:
        with _DEFAULT_LOCK:
            if _DEFAULT is None:
                _DEFAULT = FusedDecodeAttention()
    return _DEFAULT
