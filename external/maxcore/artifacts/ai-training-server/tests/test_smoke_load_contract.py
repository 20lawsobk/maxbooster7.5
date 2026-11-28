from test_smoke_load import (
    WaveResult,
    _is_retryable_gate_busy,
    final_acceptance_gates,
)


def passing_waves():
    return [
        WaveResult("health", 1, 1, 0, 0, [], None, None),
        WaveResult(
            "Gate stress (content/generate)", 1, 1, 0, 0, [], 10, 11,
            gpu_required=True,
        ),
        WaveResult(
            "Coalescer proof (200 identical @200 concurrent)", 1, 1, 0, 0, [],
            11, 12, gpu_required=True,
        ),
        WaveResult(
            "Quality+GPU (all gen endpoints)", 30, 30, 0, 0, [], 12, 13,
            gpu_required=True,
        ),
    ]


def gates(**overrides):
    values = {
        "waves": passing_waves(),
        "quality": [90.0] * 30,
        "content_coalesced": True,
        "audio_submissions_ok": True,
        "audio_coalesced": True,
        "audio_job_completed": True,
    }
    values.update(overrides)
    return final_acceptance_gates(**values)


def test_all_required_evidence_passes():
    assert all(gates().values())


def test_request_count_mismatch_fails_closed():
    waves = passing_waves()
    waves[0].success = 0
    assert gates(waves=waves)["requests"] is False


def test_missing_gpu_counter_fails_closed():
    waves = passing_waves()
    waves[1].gpu_post = None
    assert gates(waves=waves)["gpu"] is False


def test_zero_gpu_delta_fails_closed():
    waves = passing_waves()
    waves[1].gpu_post = waves[1].gpu_pre
    assert gates(waves=waves)["gpu"] is False


def test_no_gpu_checked_generation_waves_fails_closed():
    assert gates(waves=[passing_waves()[0]])["gpu"] is False


def test_missing_required_generation_wave_fails_closed():
    waves = passing_waves()
    waves.pop(1)
    assert gates(waves=waves)["gpu"] is False


def test_missing_or_low_quality_samples_fail_closed():
    assert gates(quality=[])["quality"] is False
    assert gates(quality=[90.0] * 29 + [84.9])["quality"] is False


def test_content_coalescer_must_pass():
    assert gates(content_coalesced=False)["content_coalescer"] is False


def test_audio_must_submit_coalesce_and_complete():
    assert gates(audio_submissions_ok=False)["requests"] is False
    assert gates(audio_coalesced=False)["audio_coalescer"] is False
    assert gates(audio_job_completed=False)["audio_output"] is False


def test_only_transient_gate_busy_503_is_retried():
    assert _is_retryable_gate_busy(503, {"detail": "INFERENCE_GATE at capacity"})
    assert _is_retryable_gate_busy(503, {"error": "GateBusy"})
    assert not _is_retryable_gate_busy(
        503, {"detail": {"error": "MaxCore engagement reasoning unavailable"}}
    )
    assert not _is_retryable_gate_busy(404, {"detail": "gate at capacity"})
