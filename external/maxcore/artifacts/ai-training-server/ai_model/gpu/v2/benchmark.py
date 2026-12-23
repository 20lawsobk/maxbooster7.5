"""Compare V2's facade with V1's best core operation paths."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import json
import platform
import statistics
import time

import numpy as np

from ai_model.gpu.hyper_core import HyperGPU
from ai_model.gpu.v2.backend import HyperGPUBackendAdapter
from ai_model.gpu.v2.classical import DigitalGPUV2


class _IsolatedPocket:
    """Run the supplied compute closure without reading or writing PDIM."""

    @staticmethod
    def accelerate(_name, _args, _flops, compute, **_kwargs):
        return compute(), "isolated-benchmark"


@contextmanager
def _without_pdim(gpu: HyperGPU):
    """Use an inline no-persistence cache shim without mock-call overhead."""
    original = gpu._pocket
    isolated = _IsolatedPocket()
    gpu._pocket = lambda: isolated
    try:
        yield
    finally:
        gpu._pocket = original


def _paired_timing_ms(v1_operation, v2_operation, repeats: int, iterations: int):
    for _ in range(3):
        v1_operation()
        v2_operation()
    v1_samples = []
    v2_samples = []
    for repeat in range(repeats):
        operations = (
            (("v1", v1_operation), ("v2", v2_operation))
            if repeat % 2 == 0
            else (("v2", v2_operation), ("v1", v1_operation))
        )
        for name, operation in operations:
            started = time.perf_counter()
            for _ in range(iterations):
                operation()
            elapsed_ms = (time.perf_counter() - started) * 1000 / iterations
            (v1_samples if name == "v1" else v2_samples).append(elapsed_ms)
    return statistics.median(v1_samples), statistics.median(v2_samples)


def _operations(gpu: HyperGPU, v2: DigitalGPUV2):
    rng = np.random.default_rng(20261223)
    a16 = rng.standard_normal((16, 16), dtype=np.float32)
    b16 = rng.standard_normal((16, 16), dtype=np.float32)
    a32 = rng.standard_normal((32, 32), dtype=np.float32)
    b32 = rng.standard_normal((32, 32), dtype=np.float32)
    a64 = rng.standard_normal((64, 64), dtype=np.float32)
    b64 = rng.standard_normal((64, 64), dtype=np.float32)
    batched_a = rng.standard_normal((2, 16, 16), dtype=np.float32)
    batched_b = rng.standard_normal((2, 16, 16), dtype=np.float32)
    q = rng.standard_normal((1, 1, 32), dtype=np.float32)
    k = rng.standard_normal((1, 64, 32), dtype=np.float32)
    v = rng.standard_normal((1, 64, 32), dtype=np.float32)
    q_long = rng.standard_normal((1, 1, 64), dtype=np.float32)
    k_long = rng.standard_normal((1, 256, 64), dtype=np.float32)
    v_long = rng.standard_normal((1, 256, 64), dtype=np.float32)
    q_xlong = rng.standard_normal((1, 1, 128), dtype=np.float32)
    k_xlong = rng.standard_normal((1, 1024, 128), dtype=np.float32)
    v_xlong = rng.standard_normal((1, 1024, 128), dtype=np.float32)
    image = rng.standard_normal((1, 1, 16, 16), dtype=np.float32)
    weights = rng.standard_normal((2, 1, 3, 3), dtype=np.float32)
    rows = rng.standard_normal((128, 64), dtype=np.float32)
    gamma = np.ones(64, dtype=np.float32)
    beta = np.zeros(64, dtype=np.float32)
    lhs = rng.standard_normal((4096,), dtype=np.float32)
    rhs = rng.standard_normal((4096,), dtype=np.float32)

    core = gpu.core
    cases = [
        (
            "gemm_16x16",
            lambda: core.tensor_core_gemm(a16, b16),
            lambda: v2.matmul(a16, b16),
            50,
        ),
        (
            "gemm_32x32",
            lambda: core.tensor_core_gemm(a32, b32),
            lambda: v2.matmul(a32, b32),
            30,
        ),
        (
            "gemm_64x64",
            lambda: core.tensor_core_gemm(a64, b64),
            lambda: v2.matmul(a64, b64),
            10,
        ),
        (
            "batched_gemm_2x16x16",
            lambda: core.batched_gemm(batched_a, batched_b),
            lambda: v2.batched_matmul(batched_a, batched_b),
            20,
        ),
        (
            "attention_decode_64x32",
            lambda: core.flash_attention(q, k, v),
            lambda: v2.attention(q, k, v),
            100,
        ),
        (
            "attention_decode_256x64",
            lambda: core.flash_attention(q_long, k_long, v_long),
            lambda: v2.attention(q_long, k_long, v_long),
            50,
        ),
        (
            "attention_decode_1024x128",
            lambda: core.flash_attention(q_xlong, k_xlong, v_xlong),
            lambda: v2.attention(q_xlong, k_xlong, v_xlong),
            20,
        ),
        (
            "conv2d_16x16",
            lambda: core.conv2d(image, weights),
            lambda: v2.conv2d(image, weights),
            10,
        ),
        ("softmax_128x64", lambda: core.softmax(rows), lambda: v2.softmax(rows), 10),
        (
            "layer_norm_128x64",
            lambda: core.layer_norm(rows, gamma, beta),
            lambda: v2.layer_norm(rows, gamma, beta),
            10,
        ),
        ("add_4096", lambda: core.add(lhs, rhs), lambda: v2.vector_add(lhs, rhs), 20),
    ]
    return cases


def run_benchmark(minimum_speedup: float = 1.5, repeats: int = 7) -> dict:
    if minimum_speedup <= 1 or repeats < 3:
        raise ValueError("minimum_speedup must exceed 1 and repeats must be at least 3")

    gpu = HyperGPU(lanes=32, tensor_cores=1)
    adapter = HyperGPUBackendAdapter(gpu)
    v2 = DigitalGPUV2(adapter)
    cases = _operations(gpu, v2)
    results = []

    # The V1 baseline invokes its best core paths directly. The V2 candidate
    # uses the public facade. This substitutes only PDIM persistence; it does
    # not replace the compute closure and cannot touch shared PDIM state.
    with _without_pdim(gpu):
        for name, v1_operation, v2_operation, iterations in cases:
            expected = v1_operation()
            actual = v2_operation()
            np.testing.assert_allclose(
                np.asarray(actual),
                np.asarray(expected),
                rtol=2e-4,
                atol=2e-5,
                err_msg=f"V2 adapter output differs for {name}",
            )
            v1_ms, v2_ms = _paired_timing_ms(
                v1_operation, v2_operation, repeats, iterations
            )
            speedup = v1_ms / v2_ms if v2_ms else float("inf")
            results.append(
                {
                    "operation": name,
                    "v1_median_ms": v1_ms,
                    "v2_median_ms": v2_ms,
                    "speedup": speedup,
                    "passed_target": speedup >= minimum_speedup,
                }
            )

    return {
        "scope": "V1 best core methods versus V2 facade; local host-runtime only",
        "python": platform.python_version(),
        "numpy": np.__version__,
        "minimum_speedup": minimum_speedup,
        "repeats": repeats,
        "operations": results,
        "all_passed": all(result["passed_target"] for result in results),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--minimum-speedup", type=float, default=1.5)
    parser.add_argument("--repeats", type=int, default=7)
    parser.add_argument("--output", help="optional JSON report path")
    args = parser.parse_args()

    report = run_benchmark(args.minimum_speedup, args.repeats)
    encoded = json.dumps(report, indent=2, sort_keys=True)
    print(encoded)
    if args.output:
        with open(args.output, "w", encoding="utf-8") as output:
            output.write(encoded + "\n")
    return 0 if report["all_passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
