import asyncio
import os
import unittest
from unittest.mock import Mock, patch

import server


class FastModelStartupTests(unittest.TestCase):
    def test_start_sets_status_and_starts_a_continuous_service(self):
        service = Mock()
        status = {**server._fast_model_status, "enabled": False, "training": "disabled"}
        with patch.dict(os.environ, {
            "MAXCORE_FAST_MODEL": "1",
            "MAXCORE_FAST_MODEL_CONTINUOUS": "1",
            "MAXCORE_FAST_MODEL_INTERVAL_SECONDS": "3600",
        }), \
                patch.object(server, "_fast_model_service", None), \
                patch.object(server, "_fast_model_status", status), \
                patch("ai_model.training.fast_awareness_train.load_latest_adapter",
                      return_value=(None, None)), \
                patch("ai_model.training.fast_awareness_train.FastTrainService",
                      return_value=service) as service_cls:
            server._start_fast_model_service()

            self.assertTrue(server._fast_model_status["enabled"])
            self.assertEqual(server._fast_model_status["training"], "starting")
            self.assertTrue(server._fast_model_status["continuous"])
            self.assertTrue(server._fast_model_status["loop_running"])
            self.assertEqual(server._fast_model_status["interval_seconds"], 3600)
            self.assertTrue(service_cls.call_args.kwargs["continuous"])
            self.assertEqual(service_cls.call_args.kwargs["interval_seconds"], 3600)
            service.start.assert_called_once()
            kwargs = service.start.call_args.kwargs
            self.assertEqual(
                kwargs["steps"],
                int(os.environ.get("MAXCORE_FAST_MODEL_STEPS", "300")),
            )

    def test_continuous_can_be_disabled_for_one_boot_run(self):
        service = Mock()
        status = {**server._fast_model_status, "enabled": False, "training": "disabled"}
        with patch.dict(os.environ, {
            "MAXCORE_FAST_MODEL": "1",
            "MAXCORE_FAST_MODEL_CONTINUOUS": "0",
        }), \
                patch.object(server, "_fast_model_service", None), \
                patch.object(server, "_fast_model_status", status), \
                patch("ai_model.training.fast_awareness_train.load_latest_adapter",
                      return_value=(None, None)), \
                patch("ai_model.training.fast_awareness_train.FastTrainService",
                      return_value=service) as service_cls:
            server._start_fast_model_service()

            self.assertFalse(server._fast_model_status["continuous"])
            self.assertFalse(server._fast_model_status["loop_running"])
            self.assertFalse(service_cls.call_args.kwargs["continuous"])

    def test_stop_endpoint_calls_the_single_owner(self):
        service = Mock()
        service.stop.return_value = {"stopped": True, "status": {"loop_running": False}}
        with patch.object(server, "_fast_model_service", service):
            result = asyncio.run(server.fast_training_stop())

        service.stop.assert_called_once()
        self.assertTrue(result["stopped"])


if __name__ == "__main__":
    unittest.main()
