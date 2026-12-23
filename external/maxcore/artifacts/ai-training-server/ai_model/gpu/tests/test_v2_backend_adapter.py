"""Contract and parity tests for the staged Digital GPU V2 backend adapter."""
import unittest
from unittest.mock import patch

import numpy as np

from ai_model.gpu.hyper_core import HyperGPU
from ai_model.gpu.v2.backend import HyperGPUBackendAdapter, V2ComputeBackend
from ai_model.gpu.v2.classical import DigitalGPUV2


class _IsolatedPocket:
    def accelerate(self, _name, _args, _flops, compute, **_kwargs):
        return compute(), "isolated-test"


class V2BackendAdapterTests(unittest.TestCase):
    def test_adapter_rejects_missing_backend_instead_of_falling_back(self):
        with self.assertRaisesRegex(ValueError, "initialized HyperGPU"):
            HyperGPUBackendAdapter(None)
        with self.assertRaisesRegex(TypeError, "missing required operations"):
            HyperGPUBackendAdapter(object())

    def test_live_hypergpu_satisfies_v2_contract_and_matches_operations(self):
        gpu = HyperGPU(lanes=32, tensor_cores=1)
        adapter = HyperGPUBackendAdapter(gpu)
        v2 = DigitalGPUV2(adapter)
        self.assertIsInstance(adapter, V2ComputeBackend)

        rng = np.random.default_rng(72)
        a = rng.standard_normal((8, 8), dtype=np.float32)
        b = rng.standard_normal((8, 8), dtype=np.float32)
        batched_a = np.stack((a, a))
        batched_b = np.stack((b, b))
        q = rng.standard_normal((1, 1, 8), dtype=np.float32)
        k = rng.standard_normal((1, 8, 8), dtype=np.float32)
        v = rng.standard_normal((1, 8, 8), dtype=np.float32)
        image = rng.standard_normal((1, 1, 8, 8), dtype=np.float32)
        weights = rng.standard_normal((2, 1, 3, 3), dtype=np.float32)
        rows = rng.standard_normal((4, 8), dtype=np.float32)
        gamma = np.ones(8, dtype=np.float32)
        beta = np.zeros(8, dtype=np.float32)

        with patch.object(gpu, "_pocket", return_value=_IsolatedPocket()):
            np.testing.assert_allclose(v2.matmul(a, b), a @ b, rtol=1e-5, atol=1e-5)
            np.testing.assert_allclose(
                v2.batched_matmul(batched_a, batched_b),
                batched_a @ batched_b,
                rtol=1e-5,
                atol=1e-5,
            )

        scores = q @ k.transpose(0, 2, 1) / np.sqrt(q.shape[-1])
        probs = np.exp(scores - scores.max(axis=-1, keepdims=True))
        probs /= probs.sum(axis=-1, keepdims=True)
        np.testing.assert_allclose(v2.attention(q, k, v), probs @ v, rtol=1e-5, atol=1e-5)

        expected_conv = np.zeros((1, 2, 6, 6), dtype=np.float32)
        for out_channel in range(2):
            for y in range(6):
                for x in range(6):
                    expected_conv[0, out_channel, y, x] = np.sum(
                        image[0, 0, y:y + 3, x:x + 3] * weights[out_channel, 0]
                    )
        np.testing.assert_allclose(
            v2.conv2d(image, weights),
            expected_conv,
            rtol=1e-5,
            atol=1e-5,
        )

        softmax_exp = np.exp(rows - rows.max(axis=-1, keepdims=True))
        expected_softmax = softmax_exp / softmax_exp.sum(axis=-1, keepdims=True)
        np.testing.assert_allclose(v2.softmax(rows), expected_softmax, rtol=1e-5, atol=1e-5)

        mean = rows.mean(axis=-1, keepdims=True)
        variance = rows.var(axis=-1, keepdims=True)
        expected_norm = (rows - mean) / np.sqrt(variance + 1e-5) * gamma + beta
        np.testing.assert_allclose(
            v2.layer_norm(rows, gamma, beta),
            expected_norm,
            rtol=1e-5,
            atol=1e-5,
        )
        np.testing.assert_allclose(v2.vector_add(rows, rows), rows + rows)
        self.assertEqual(v2.status(), gpu.status())

    def test_adapter_propagates_compute_errors(self):
        class BrokenBackend:
            def __init__(self):
                self.gpu = HyperGPU(lanes=32, tensor_cores=1)

            def __getattr__(self, name):
                return getattr(self.gpu, name)

            def gemm(self, _a, _b):
                raise RuntimeError("backend failure")

        adapter = HyperGPUBackendAdapter(BrokenBackend())
        with self.assertRaisesRegex(RuntimeError, "backend failure"):
            adapter.gemm(np.eye(2, dtype=np.float32), np.eye(2, dtype=np.float32))

    def test_large_decode_attention_stays_on_existing_hypergpu_path(self):
        gpu = HyperGPU(lanes=32, tensor_cores=1)
        adapter = HyperGPUBackendAdapter(gpu)
        q = np.ones((1, 1, 128), dtype=np.float32)
        k = np.ones((1, 256, 128), dtype=np.float32)
        v = np.ones_like(k)
        expected = gpu.attention(q, k, v)
        actual = adapter.attention(q, k, v)
        np.testing.assert_allclose(actual, expected, rtol=1e-5, atol=1e-5)

    def test_small_decode_attention_uses_staged_fused_kernel(self):
        gpu = HyperGPU(lanes=32, tensor_cores=1)
        adapter = HyperGPUBackendAdapter(gpu)
        rng = np.random.default_rng(912)
        q = rng.standard_normal((1, 1, 32), dtype=np.float32)
        k = rng.standard_normal((1, 64, 32), dtype=np.float32)
        v = rng.standard_normal((1, 64, 32), dtype=np.float32)
        expected = gpu.core.flash_attention(q, k, v)
        with patch.object(gpu, "attention", side_effect=AssertionError("wrong route")):
            actual = adapter.attention(q, k, v)
        np.testing.assert_allclose(actual, expected, rtol=2e-4, atol=2e-5)
