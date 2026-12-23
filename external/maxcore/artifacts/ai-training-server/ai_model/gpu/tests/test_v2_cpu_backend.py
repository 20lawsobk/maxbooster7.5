"""Contract tests for the standalone CPU-only V2 candidate."""
import unittest

import numpy as np

from ai_model.gpu.v2.cpu_backend import CPUClassicalBackend


class CPUClassicalBackendTests(unittest.TestCase):
    def setUp(self):
        self.backend = CPUClassicalBackend()

    def test_gemm_and_batched_gemm_match_numpy(self):
        rng = np.random.default_rng(62)
        a = rng.standard_normal((9, 7), dtype=np.float32)
        b = rng.standard_normal((7, 11), dtype=np.float32)
        batch_a = np.stack((a[:4], a[4:8]))
        batch_b = np.stack((b[:7, :5], b[:7, 5:10]))
        np.testing.assert_allclose(self.backend.gemm(a, b), a @ b, rtol=1e-6, atol=1e-6)
        np.testing.assert_allclose(
            self.backend.gemm_batched(batch_a, batch_b),
            batch_a @ batch_b,
            rtol=1e-6,
            atol=1e-6,
        )

    def test_attention_matches_reference_for_decode_and_prefill(self):
        rng = np.random.default_rng(63)
        for q_tokens, k_tokens, causal in ((1, 17, True), (5, 5, True), (3, 7, False)):
            q = rng.standard_normal((2, q_tokens, 12), dtype=np.float32)
            k = rng.standard_normal((2, k_tokens, 12), dtype=np.float32)
            v = rng.standard_normal((2, k_tokens, 12), dtype=np.float32)
            scores = (q @ k.transpose(0, 2, 1)) / np.sqrt(q.shape[-1])
            if causal and q_tokens > 1:
                scores += np.triu(
                    np.full((q_tokens, k_tokens), -1e9, dtype=np.float32),
                    k=1,
                )
            weights = np.exp(scores - scores.max(axis=-1, keepdims=True))
            weights /= weights.sum(axis=-1, keepdims=True)
            np.testing.assert_allclose(
                self.backend.attention(q, k, v, causal=causal),
                weights @ v,
                rtol=2e-4,
                atol=2e-5,
            )

    def test_conv2d_matches_naive_reference_with_stride_and_padding(self):
        rng = np.random.default_rng(64)
        image = rng.standard_normal((2, 2, 8, 9), dtype=np.float32)
        weights = rng.standard_normal((3, 2, 3, 2), dtype=np.float32)
        actual = self.backend.conv2d(image, weights, stride=2, padding=1)
        padded = np.pad(image, ((0, 0), (0, 0), (1, 1), (1, 1)))
        expected = np.zeros_like(actual)
        for b in range(actual.shape[0]):
            for out_channel in range(actual.shape[1]):
                for y in range(actual.shape[2]):
                    for x in range(actual.shape[3]):
                        expected[b, out_channel, y, x] = np.sum(
                            padded[b, :, y * 2:y * 2 + 3, x * 2:x * 2 + 2]
                            * weights[out_channel]
                        )
        np.testing.assert_allclose(actual, expected, rtol=1e-5, atol=1e-5)

    def test_softmax_layer_norm_add_and_status(self):
        rng = np.random.default_rng(65)
        x = rng.standard_normal((12, 32), dtype=np.float32)
        gamma = np.ones(32, dtype=np.float32)
        beta = np.zeros(32, dtype=np.float32)
        shifted = x - x.max(axis=-1, keepdims=True)
        expected_softmax = np.exp(shifted) / np.exp(shifted).sum(axis=-1, keepdims=True)
        np.testing.assert_allclose(self.backend.softmax(x), expected_softmax, rtol=1e-6, atol=1e-6)
        mean = x.mean(axis=-1, keepdims=True)
        variance = x.var(axis=-1, keepdims=True)
        expected_norm = (x - mean) / np.sqrt(variance + 1e-5)
        np.testing.assert_allclose(
            self.backend.layer_norm(x, gamma, beta), expected_norm, rtol=1e-6, atol=1e-6
        )
        np.testing.assert_array_equal(self.backend.add(x, x), x + x)
        status = self.backend.status()
        self.assertEqual(status["backend"], "numpy-cpu")
        self.assertFalse(status["hardware_execution"])

    def test_shape_errors_are_explicit(self):
        with self.assertRaisesRegex(ValueError, "GEMM"):
            self.backend.gemm(np.ones((2, 3)), np.ones((2, 3)))
        with self.assertRaisesRegex(ValueError, "ADD"):
            self.backend.add(np.ones(2), np.ones(3))
        with self.assertRaisesRegex(ValueError, "stride"):
            self.backend.conv2d(np.ones((1, 1, 4, 4)), np.ones((1, 1, 2, 2)), stride=0)


if __name__ == "__main__":
    unittest.main()
