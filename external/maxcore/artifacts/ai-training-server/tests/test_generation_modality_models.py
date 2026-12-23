"""Validate the actual MaxCore request models without importing server startup."""
from __future__ import annotations

import ast
from pathlib import Path
from typing import Any, List, Optional
import unittest

from pydantic import BaseModel, Field, ValidationError, field_validator, model_validator

from ai_model.generation.modalities import (
    OUTPUT_MODALITIES,
    OutputModality,
    is_media_output_modality,
)

SERVER = Path(__file__).parents[1] / "server.py"
MODEL_NAMES = {
    "ApiMediaFeedback",
    "ApiTrainFeedbackRequest",
    "ApiGenerateTextRequest",
    "ApiParallelScriptRequest",
}


def request_models() -> dict[str, type[BaseModel]]:
    tree = ast.parse(SERVER.read_text(encoding="utf-8"))
    nodes = [
        node for node in tree.body
        if isinstance(node, ast.ClassDef) and node.name in MODEL_NAMES
    ]
    if {node.name for node in nodes} != MODEL_NAMES:
        raise AssertionError("Expected request model classes are missing from server.py")

    namespace: dict[str, Any] = {
        **globals(),
        "__name__": __name__,
        "Any": Any,
        "BaseModel": BaseModel,
        "Field": Field,
        "List": List,
        "Optional": Optional,
        "OutputModality": OutputModality,
        "OUTPUT_MODALITIES": OUTPUT_MODALITIES,
        "field_validator": field_validator,
        "is_media_output_modality": is_media_output_modality,
        "model_validator": model_validator,
        "_AwarenessMixin": BaseModel,
    }
    exec(
        compile(ast.Module(body=nodes, type_ignores=[]), str(SERVER), "exec"),
        namespace,
    )
    for name in MODEL_NAMES:
        namespace[name].model_rebuild(force=True, _types_namespace=namespace)
    return {name: namespace[name] for name in MODEL_NAMES}


class GenerationModalityRequestModelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.models = request_models()

    def test_top_level_generation_formats_accept_the_four_outputs_only(self):
        generate_text = self.models["ApiGenerateTextRequest"]
        train_feedback = self.models["ApiTrainFeedbackRequest"]
        base = {
            "user_id": "owner-1",
            "source": "measured",
            "trigger": "measured_outcome",
            "engagement_rate": 1.0,
            "platform": "instagram",
            "content_type": "post",
            "hook_type": "hook",
            "media_type": "image",
        }
        for modality in OUTPUT_MODALITIES:
            with self.subTest(modality=modality):
                self.assertEqual(
                    generate_text(mode="planner", format=modality).format,
                    modality,
                )
                self.assertEqual(
                    train_feedback(**base, modality=modality).modality,
                    modality,
                )
        self.assertEqual(generate_text(mode="planner").format, "text")
        self.assertEqual(train_feedback(**base).modality, "text")
        for invalid in ("carousel", None):
            with self.subTest(invalid=invalid):
                with self.assertRaises(ValidationError):
                    generate_text(mode="planner", format=invalid)
                with self.assertRaises(ValidationError):
                    train_feedback(**base, modality=invalid)

    def test_media_feedback_accepts_only_the_three_media_outputs(self):
        model = self.models["ApiMediaFeedback"]
        for modality in ("image", "audio", "video"):
            with self.subTest(modality=modality):
                self.assertEqual(
                    model(modality=modality, engagement_rate=1).modality,
                    modality,
                )
        for invalid in ("text", "carousel"):
            with self.subTest(invalid=invalid):
                with self.assertRaises(ValidationError):
                    model(modality=invalid, engagement_rate=1)

    def test_parallel_request_rejects_empty_or_unknown_modalities(self):
        model = self.models["ApiParallelScriptRequest"]
        self.assertEqual(model().modalities, list(OUTPUT_MODALITIES))
        for modalities in ([], ["carousel"]):
            with self.subTest(modalities=modalities):
                with self.assertRaises(ValidationError):
                    model(modalities=modalities)


if __name__ == "__main__":
    unittest.main()
