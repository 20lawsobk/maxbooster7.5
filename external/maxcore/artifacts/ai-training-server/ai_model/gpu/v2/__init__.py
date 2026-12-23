"""Staged V2 compatibility boundary for the canonical MaxCore GPU engine."""

from .backend import HyperGPUBackendAdapter, V2ComputeBackend
from .classical import DigitalGPUV2

__all__ = ["DigitalGPUV2", "HyperGPUBackendAdapter", "V2ComputeBackend"]
