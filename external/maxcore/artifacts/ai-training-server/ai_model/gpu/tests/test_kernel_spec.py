"""Regression coverage for optimized awareness, media, and native kernels."""
from concurrent.futures import ThreadPoolExecutor
import unittest

import numpy as np

from ai_model.gpu.awareness_kernels import AwarenessGPU
from ai_model.gpu.media_kernels import (
    _biquad,
    _rms_compress,
    _rms_envelope,
    _sidechain,
)
from ai_model.gpu.native.kernels import NativeKernels, get_native_kernels


class _UnavailableCompiler:
    cc = None
    cc_version = ""
    last_error = "disabled by test"

    def compile(self, _source):
        return None


def _reference_rms(signal, window):
    values = np.asarray(signal, dtype=np.float64)
    if values.size == 0:
        return np.empty(0, dtype=np.float32)
    full = np.convolve(values * values, np.ones(window) / window, mode="full")
    start = (window - 1) // 2
    return np.sqrt(np.maximum(full[start:start + values.size], 0)).astype(np.float32)


class AwarenessKernelTests(unittest.TestCase):
    def test_concurrent_rank_preserves_order_and_exact_telemetry(self):
        gpu = AwarenessGPU()
        values = [np.array([3., 1., 3.]), np.array([2., 4., 1.])] * 16
        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(gpu.rank, values))
        self.assertEqual(results[0][0], [1., 1 / 3, 1.])
        self.assertEqual(results[0][1], [0, 2, 1])
        self.assertEqual(gpu.completed, len(values))
        self.assertEqual(gpu.operations["rank"], len(values))


class MediaKernelTests(unittest.TestCase):
    def test_rms_envelope_matches_same_length_reference_for_even_and_long_windows(self):
        signal = np.array([1., -2., 3., -4., 5.], dtype=np.float32)
        for window in (1, 2, 4, 8):
            with self.subTest(window=window):
                actual = _rms_envelope(signal, window)
                expected = _reference_rms(signal, window)
                self.assertEqual(actual.shape, signal.shape)
                np.testing.assert_allclose(actual, expected, rtol=1e-6, atol=1e-7)
        self.assertEqual(_rms_envelope(np.empty(0, dtype=np.float32), 8).shape, (0,))
        with self.assertRaises(ValueError):
            _rms_envelope(signal, 0)

    def test_rms_compress_matches_reference_gain_envelope(self):
        signal = np.linspace(-.8, .9, 257, dtype=np.float32)
        sr, threshold, ratio, attack_ms, release_ms = 2000, .22, 3., 8., 40.
        window = max(1, int(.008 * sr))
        rms = _reference_rms(signal, window)
        attack = np.exp(-1. / max(1., attack_ms * sr / 1000.))
        release = np.exp(-1. / max(1., release_ms * sr / 1000.))
        gains = np.ones(signal.size, dtype=np.float32)
        gain = 1.
        for i, value in enumerate(rms):
            target = ((threshold / value) * (1. - 1. / ratio) + 1. / ratio
                      if value > threshold and value > 1e-10 else 1.)
            coefficient = attack if target < gain else release
            gain = coefficient * gain + (1. - coefficient) * target
            gains[i] = min(1., max(0., gain))
        expected = signal * gains
        np.testing.assert_allclose(
            _rms_compress(signal, sr, threshold, ratio, attack_ms, release_ms),
            expected,
            rtol=2e-5,
            atol=2e-6,
        )

    def test_biquad_matches_reference_and_uses_native_kernel(self):
        signal = np.sin(np.arange(4096, dtype=np.float32) * .013).astype(np.float32)
        coeffs = (.2, .1, .05, -.4, .1)
        state1 = state2 = 0.
        expected = np.empty_like(signal)
        for i, sample in enumerate(signal):
            value = coeffs[0] * sample + state1
            state1 = coeffs[1] * sample - coeffs[3] * value + state2
            state2 = coeffs[2] * sample - coeffs[4] * value
            expected[i] = value
        np.testing.assert_allclose(_biquad(signal, *coeffs), expected, atol=1e-6)
        kernels = get_native_kernels()
        selected = "native" if kernels.available else "fallback"
        self.assertGreater(kernels.stats[selected], 0)

    def test_sidechain_matches_reference_and_handles_short_trigger(self):
        bus = np.linspace(-1., 1., 129, dtype=np.float32)
        trigger = np.array([0., .8, .8, 0.], dtype=np.float32)
        sr, attack_ms, release_ms, ratio, threshold = 1000, 2., 10., 4., .5
        attack = np.float32(np.exp(-1. / max(1., attack_ms * sr / 1000.)))
        release = np.float32(np.exp(-1. / max(1., release_ms * sr / 1000.)))
        gain = np.float32(1.)
        gains = np.ones(bus.size, dtype=np.float32)
        for i in range(bus.size):
            value = abs(float(trigger[i])) if i < len(trigger) else 0.
            target, coefficient = (
                (np.float32(1. / ratio), attack) if value > threshold
                else (np.float32(1.), release)
            )
            gain = coefficient * gain + (np.float32(1.) - coefficient) * target
            gains[i] = gain
        np.testing.assert_allclose(
            _sidechain(bus, trigger, sr, attack_ms, release_ms, ratio, threshold),
            bus * gains,
            rtol=2e-6,
            atol=2e-6,
        )


class NativeKernelTests(unittest.TestCase):
    def test_saw_wave_native_and_fallback_match_and_keep_phase(self):
        native = get_native_kernels()
        fallback = NativeKernels(compiler=_UnavailableCompiler())
        frequencies = np.array([110., 220., 330.], dtype=np.float32)
        amplitudes = np.array([.5, .3, .2], dtype=np.float32)
        phases = np.array([.1, .2, .3], dtype=np.float32)
        expected, expected_phase = native.saw_wave(
            frequencies, amplitudes, 48000., 8192, phases,
        )
        actual, actual_phase = fallback.saw_wave(
            frequencies, amplitudes, 48000., 8192, phases,
        )
        np.testing.assert_allclose(actual, expected, rtol=2e-4, atol=2e-4)
        np.testing.assert_allclose(actual_phase, expected_phase, atol=2e-5)

    def test_saw_wave_rejects_unsafe_native_shapes_and_rates(self):
        native = get_native_kernels()
        with self.assertRaises(ValueError):
            native.saw_wave([100., 200.], [.5], 48000., 16)
        with self.assertRaises(ValueError):
            native.saw_wave([100.], [.5], 0., 16)
        with self.assertRaises(ValueError):
            native.saw_wave([30000.], [.5], 48000., 16)

    def test_white_noise_native_and_fallback_are_the_same_seeded_stream(self):
        native = get_native_kernels()
        fallback = NativeKernels(compiler=_UnavailableCompiler())
        for seed in (0, 7, 0xFFFFFFFF):
            with self.subTest(seed=seed):
                np.testing.assert_array_equal(
                    native.white_noise(seed, 1024),
                    fallback.white_noise(seed, 1024),
                )

    def test_sidechain_native_and_fallback_match(self):
        native = get_native_kernels()
        fallback = NativeKernels(compiler=_UnavailableCompiler())
        bus = np.linspace(-1., 1., 2048, dtype=np.float32)
        trigger = np.abs(np.sin(np.arange(512, dtype=np.float32) * .03))
        args = (1000., 3., 80., 4., .15)
        np.testing.assert_allclose(
            native.sidechain(bus, trigger, *args),
            fallback.sidechain(bus, trigger, *args),
            rtol=2e-6,
            atol=2e-6,
        )

    def test_compressor_native_coefficients_match_fallback(self):
        native = get_native_kernels()
        fallback = NativeKernels(compiler=_UnavailableCompiler())
        rms = np.linspace(0., 1.2, 2048, dtype=np.float32)
        args = (.25, 1. / 3. - 1., .94, .99)
        np.testing.assert_allclose(
            native.compress_gain_coeffs(rms, *args),
            fallback.compress_gain_coeffs(rms, *args),
            rtol=2e-5,
            atol=2e-6,
        )


if __name__ == "__main__":
    unittest.main()
