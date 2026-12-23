"""Correctness and failure-path coverage for V2's fused decode attention."""
import unittest

import numpy as np

from ai_model.gpu.v2.native_attention import FusedDecodeAttention


class _NoCompiler:
    available = False
    last_error = "disabled by test"

    def compile(self, _source):
        return None


class FusedDecodeAttentionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.kernel = FusedDecodeAttention()
        if not cls.kernel.available:
            raise unittest.SkipTest("native compiler unavailable for fused-kernel test")

    def test_matches_reference_for_batches_and_odd_dimensions(self):
        rng = np.random.default_rng(983)
        q = rng.standard_normal((2, 1, 13), dtype=np.float32)
        k = rng.standard_normal((2, 37, 13), dtype=np.float32)
        v = rng.standard_normal((2, 37, 13), dtype=np.float32)
        scores = q @ k.transpose(0, 2, 1) / np.sqrt(q.shape[-1])
        exp_scores = np.exp(scores - scores.max(axis=-1, keepdims=True))
        weights = exp_scores / exp_scores.sum(axis=-1, keepdims=True)
        expected = weights @ v

        np.testing.assert_allclose(
            self.kernel(q, k, v),
            expected,
            rtol=2e-5,
            atol=2e-6,
        )
        np.testing.assert_allclose(
            self.kernel(q, k, v, causal=True),
            expected,
            rtol=2e-5,
            atol=2e-6,
        )

    def test_rejects_non_decode_or_incompatible_shapes(self):
        with self.assertRaisesRegex(ValueError, "Q shaped"):
            self.kernel(np.ones((1, 2, 4), np.float32),
                        np.ones((1, 3, 4), np.float32),
                        np.ones((1, 3, 4), np.float32))
        with self.assertRaisesRegex(ValueError, "matching K/V"):
            self.kernel(np.ones((1, 1, 4), np.float32),
                        np.ones((1, 3, 4), np.float32),
                        np.ones((1, 2, 4), np.float32))
        with self.assertRaisesRegex(ValueError, "incompatible or empty"):
            self.kernel(np.ones((1, 1, 4), np.float32),
                        np.ones((1, 0, 4), np.float32),
                        np.ones((1, 0, 4), np.float32))
        with self.assertRaisesRegex(ValueError, "at most 128"):
            self.kernel(np.ones((1, 1, 4), np.float32),
                        np.ones((1, 129, 4), np.float32),
                        np.ones((1, 129, 4), np.float32))

    def test_accepts_noncontiguous_inputs(self):
        rng = np.random.default_rng(24)
        q = rng.standard_normal((1, 1, 10), dtype=np.float32)[..., ::2]
        k = rng.standard_normal((1, 18, 10), dtype=np.float32)[..., ::2]
        v = rng.standard_normal((1, 18, 10), dtype=np.float32)[..., ::2]
        scores = q @ k.transpose(0, 2, 1) / np.sqrt(q.shape[-1])
        weights = np.exp(scores - scores.max(axis=-1, keepdims=True))
        weights /= weights.sum(axis=-1, keepdims=True)
        np.testing.assert_allclose(
            self.kernel(q, k, v), weights @ v, rtol=2e-5, atol=2e-6
        )

    def test_does_not_fall_back_when_native_compilation_is_unavailable(self):
        kernel = FusedDecodeAttention(compiler=_NoCompiler())
        with self.assertRaisesRegex(RuntimeError, "disabled by test"):
            kernel(
                np.ones((1, 1, 4), np.float32),
                np.ones((1, 3, 4), np.float32),
                np.ones((1, 3, 4), np.float32),
            )


if __name__ == "__main__":
    unittest.main()
