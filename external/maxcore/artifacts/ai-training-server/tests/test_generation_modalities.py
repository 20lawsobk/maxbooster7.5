"""Output modality contract tests that do not require the ASGI runtime."""
from __future__ import annotations

import ast
from pathlib import Path
from typing import Any, get_args
import unittest

from ai_model.generation.modalities import (
    OUTPUT_MODALITIES,
    OutputModality,
    MEDIA_OUTPUT_MODALITIES,
    is_media_output_modality,
    is_output_modality,
    normalize_output_modality,
)

SERVER = Path(__file__).parents[1] / "server.py"


class _HttpError(Exception):
    def __init__(self, *, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code


def _planner_inputs():
    tree = ast.parse(SERVER.read_text(encoding="utf-8"))
    function = next(
        node for node in tree.body
        if isinstance(node, ast.FunctionDef) and node.name == "_planner_inputs"
    )
    namespace = {
        "Any": Any,
        "HTTPException": _HttpError,
        "normalize_output_modality": normalize_output_modality,
    }
    exec(
        compile(ast.Module(body=[function], type_ignores=[]), str(SERVER), "exec"),
        namespace,
    )
    return namespace["_planner_inputs"]


class _PlannerRequest:
    def __init__(self, format: object = "text"):
        self.inputs = None
        self.topic = "A real release"
        self.prompt = None
        self.intent = "announce"
        self.slots = None
        self.format = format
        self.platform = "instagram"

    def model_dump(self, exclude=None):
        return {"mode": "planner", "format": self.format}


class OutputModalityTests(unittest.TestCase):
    def test_python_type_and_runtime_contract_are_exactly_four_values(self):
        expected = ("text", "image", "audio", "video")
        self.assertEqual(OUTPUT_MODALITIES, expected)
        self.assertEqual(get_args(OutputModality), expected)
        self.assertEqual(MEDIA_OUTPUT_MODALITIES, ("image", "audio", "video"))
        self.assertTrue(all(is_output_modality(value) for value in expected))
        self.assertTrue(all(is_media_output_modality(value) for value in MEDIA_OUTPUT_MODALITIES))
        self.assertFalse(is_media_output_modality("text"))
        self.assertFalse(is_output_modality("carousel"))
        self.assertFalse(is_output_modality(None))

    def test_only_an_omitted_modality_defaults_to_text(self):
        self.assertEqual(normalize_output_modality(), "text")
        for modality in OUTPUT_MODALITIES:
            with self.subTest(modality=modality):
                self.assertEqual(normalize_output_modality(modality), modality)
        with self.assertRaisesRegex(ValueError, "Unsupported output modality"):
            normalize_output_modality("carousel")
        with self.assertRaisesRegex(ValueError, "Unsupported output modality"):
            normalize_output_modality(None)

    def test_text_planner_rejects_invalid_explicit_format(self):
        planner_inputs = _planner_inputs()
        for modality in OUTPUT_MODALITIES:
            with self.subTest(modality=modality):
                result = planner_inputs(_PlannerRequest(modality))
                self.assertEqual(result["packSpec"][0]["modality"], modality)

        self.assertEqual(planner_inputs(_PlannerRequest())["packSpec"][0]["modality"], "text")
        with self.assertRaises(_HttpError):
            planner_inputs(_PlannerRequest(None))
        with self.assertRaises(_HttpError) as raised:
            planner_inputs(_PlannerRequest("carousel"))
        self.assertEqual(raised.exception.status_code, 422)


if __name__ == "__main__":
    unittest.main()
