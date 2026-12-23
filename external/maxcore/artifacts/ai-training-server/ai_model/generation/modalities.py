"""Canonical output-modality contract for MaxCore generation paths."""
from __future__ import annotations

from typing import Literal, TypeGuard, get_args

OutputModality = Literal["text", "image", "audio", "video"]
OUTPUT_MODALITIES: tuple[OutputModality, ...] = get_args(OutputModality)
MEDIA_OUTPUT_MODALITIES: tuple[OutputModality, ...] = tuple(
    modality for modality in OUTPUT_MODALITIES if modality != "text"
)


def is_output_modality(value: object) -> TypeGuard[OutputModality]:
    return isinstance(value, str) and value in OUTPUT_MODALITIES


def normalize_output_modality(value: object) -> OutputModality:
    """Default an omitted modality to text, but reject invalid explicit values."""
    if value is None:
        return "text"
    if not is_output_modality(value):
        raise ValueError("Unsupported output modality")
    return value
