"""A trend report is renewed before it expires, and a failed scan is retried soon."""
import time
from unittest.mock import patch

from ai_model.awareness import platform_discovery as discovery
from ai_model.awareness import engine as engine_module


def test_every_allowed_interval_renews_well_before_a_report_expires():
    for value in (None, "0", "1", "900", "1800", "2700", "3600", "86400", "nonsense"):
        env = {} if value is None else {discovery.SEARCH_INTERVAL_SETTING: value}
        interval = discovery.search_interval_seconds(env)
        assert 900 <= interval <= 2700
        assert engine_module.TTL - interval >= 900
    assert engine_module.TTL - discovery.NATIVE_SOURCE_INTERVAL_SECONDS >= 900
    assert discovery.FAILED_SCAN_RETRY_SECONDS < discovery.MIN_SEARCH_INTERVAL_SECONDS


class Report:
    id = "report"

    def __init__(self, expires_at):
        self.expires_at = expires_at


def test_new_work_never_starts_from_an_expired_report():
    class FakeEngine:
        def __init__(self, report):
            self.report = report

        def current_snapshot(self):
            return self.report

    now = time.time()
    fresh = Report(now + 60)
    for report, expected in ((fresh, fresh), (Report(now - 1), None), (None, None)):
        with patch.object(engine_module, "get_engine", return_value=FakeEngine(report)):
            assert engine_module.current_snapshot() is expected
    with patch.object(engine_module, "get_engine", side_effect=RuntimeError("scanner down")):
        assert engine_module.current_snapshot() is None
