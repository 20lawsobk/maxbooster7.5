"""CUDA-shaped launch tests for the software SM102 kernel implementations."""
import math
import unittest
from unittest.mock import patch

import numpy as np

from ai_model.gpu.hyper_core import HyperGPU
from ai_model.gpu.native.cuda import CUDANvcc
from ai_model.gpu.native.cuda.runtime import CUDARuntime, Dim3


class SM102KernelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.gpu = HyperGPU(lanes=32, tensor_cores=1)
        cls.module = CUDANvcc(gpu=cls.gpu).compile_sm102()

    def test_attention_executes_once_per_batch_head_block(self):
        rng = np.random.default_rng(11)
        q = rng.standard_normal((1, 2, 8, 8), dtype=np.float32)
        k = rng.standard_normal((1, 2, 8, 8), dtype=np.float32)
        v = rng.standard_normal((1, 2, 8, 8), dtype=np.float32)
        output = np.zeros(q.shape, dtype=np.float16)
        core = self.gpu.core
        original = core.flash_attention
        calls = []

        def counted(*args, **kwargs):
            calls.append(args[0].shape)
            return original(*args, **kwargs)

        with patch.object(core, "flash_attention", side_effect=counted):
            self.module(
                "flash_attn_sm102_kernel", (2,), (32,),
                q, k, v, output, gpu=self.gpu, causal=True,
            )
        self.assertEqual(calls, [(1, 8, 8), (1, 8, 8)])
        self.assertTrue(np.isfinite(output).all())
        self.assertTrue(np.any(output))

    def test_im2col_handles_rectangular_padded_strided_input_by_grid_chunk(self):
        n, channels, height, width, kernel, stride, padding = 2, 3, 5, 7, 3, 2, 1
        out_h = (height + 2 * padding - kernel) // stride + 1
        out_w = (width + 2 * padding - kernel) // stride + 1
        x = np.arange(n * channels * height * width, dtype=np.float32)
        x = x.reshape(n, channels, height, width).astype(np.float16)
        cols = np.full((n, channels * kernel * kernel, out_h * out_w), -1, dtype=np.float16)
        chunk = 4
        self.module(
            "im2col_sm102_kernel",
            (n, channels, math.ceil(out_h * out_w / chunk)),
            (chunk,),
            x, cols, stride=stride, padding=padding,
        )
        expected = np.zeros_like(cols)
        for batch in range(n):
            for channel in range(channels):
                for oh in range(out_h):
                    for ow in range(out_w):
                        pos = oh * out_w + ow
                        for kh in range(kernel):
                            for kw in range(kernel):
                                ih = oh * stride - padding + kh
                                iw = ow * stride - padding + kw
                                if 0 <= ih < height and 0 <= iw < width:
                                    expected[batch, channel * kernel * kernel + kh * kernel + kw, pos] = x[
                                        batch, channel, ih, iw
                                    ]
        np.testing.assert_array_equal(cols, expected)

    def test_wmma_tiles_cover_partial_edges_once(self):
        rng = np.random.default_rng(12)
        m, n, k = 79, 73, 33
        a = rng.standard_normal((m, k), dtype=np.float32).astype(np.float16)
        b = rng.standard_normal((n, k), dtype=np.float32).astype(np.float16)
        core = self.gpu.core
        tensor_core = core.tensor_core_units[0]
        original = tensor_core.mixed_precision_matmul
        calls = []

        def counted(*args, **kwargs):
            calls.append(args[0].shape)
            return original(*args, **kwargs)

        with patch.object(tensor_core, "mixed_precision_matmul", side_effect=counted):
            actual = self.gpu.conv_wmma_sm102(a, b)
        expected = (a.astype(np.float32) @ b.astype(np.float32).T).astype(np.float16)
        self.assertEqual(len(calls), math.ceil(m / 16) * math.ceil(n / 16))
        np.testing.assert_allclose(actual, expected, rtol=2e-3, atol=2e-2)

    def test_reductions_cover_each_grid_block_once(self):
        x = np.linspace(-2., 3., 2049, dtype=np.float32)
        y = np.cos(np.arange(x.size, dtype=np.float32) * .017)
        expected = float(np.dot(x, y))
        for variant in ("current", "redesigned"):
            with self.subTest(variant=variant):
                self.assertAlmostEqual(
                    self.gpu.reduction_sm102(x, y, variant=variant),
                    expected,
                    delta=max(1e-3, abs(expected) * 2e-5),
                )

    def test_reduction_rejects_mismatched_input_lengths(self):
        runtime = CUDARuntime(Dim3(), Dim3(), Dim3(256), Dim3(1))
        with self.assertRaises(ValueError):
            from ai_model.gpu.native.cuda.sm102_kernels import reduction_redesigned_sm102
            reduction_redesigned_sm102(
                runtime, np.ones(10, np.float32), np.ones(9, np.float32),
                np.zeros(1, np.float32), _gpu=self.gpu,
            )


if __name__ == "__main__":
    unittest.main()
