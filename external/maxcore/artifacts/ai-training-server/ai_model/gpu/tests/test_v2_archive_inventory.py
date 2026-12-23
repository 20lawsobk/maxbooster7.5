"""Verify every member of the uploaded V2 archive by its proper role."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile


_ARCHIVE_MEMBERS = {
    "__init__.py": "archive_root/__init__.py",
    "README.md": "README.md",
    "digital_gpu.py": "classical/digital_gpu.py",
    "advanced.py": "classical/advanced.py",
    "__init__ (1).py": "classical/__init__.py",
    "quantum_kernel.py": "core/quantum_kernel.py",
    "execution_states.py": "core/execution_states.py",
    "execution_protocol.py": "core/execution_protocol.py",
    "unified_controller.py": "core/unified_controller.py",
    "__init__ (2).py": "core/__init__.py",
    "device_registry.py": "hardware/device_registry.py",
    "distributed_quantum_fabric.py": "quantum/distributed_quantum_fabric.py",
    "__init__ (3).py": "hardware/__init__.py",
    "main.py": "main.py",
    "http_provider.py": "hardware/http_provider.py",
    "provider_interface.py": "hardware/provider_interface.py",
    "hardware_capabilities.py": "hardware/hardware_capabilities.py",
    "__init__ (4).py": "verification/__init__.py",
    "__init__ (5).py": "monitoring/__init__.py",
    "quantum_classical_bridge.py": "core/quantum_classical_bridge.py",
    "diagnostics.py": "monitoring/diagnostics.py",
    "quantum_compiler.py": "quantum/quantum_compiler.py",
    "telemetry.py": "monitoring/telemetry.py",
    "quantum_error_management.py": "quantum/quantum_error_management.py",
    "quantum_gate_controller.py": "quantum/quantum_gate_controller.py",
    "quantum_instruction_engine.py": "quantum/quantum_instruction_engine.py",
    "quantum_entanglement.py": "quantum/quantum_entanglement.py",
    "quantum_memory.py": "quantum/quantum_memory.py",
    "quantum_optimizer.py": "quantum/quantum_optimizer.py",
    "quantum_measurement.py": "quantum/quantum_measurement.py",
    "quantum_processing_units.py": "quantum/quantum_processing_units.py",
    "quantum_registers.py": "quantum/quantum_registers.py",
    "quantum_scheduler.py": "quantum/quantum_scheduler.py",
    "__init__ (6).py": "quantum/__init__.py",
    "test_system.py": "test_system.py",
    "quantum_verification.py": "verification/quantum_verification.py",
}

_IMPORTS = (
    "archive_root",
    "classical.digital_gpu",
    "classical.advanced",
    "core.execution_states",
    "core.execution_protocol",
    "core.quantum_kernel",
    "core.unified_controller",
    "core.quantum_classical_bridge",
    "hardware.device_registry",
    "hardware.http_provider",
    "hardware.provider_interface",
    "hardware.hardware_capabilities",
    "monitoring.diagnostics",
    "monitoring.telemetry",
    "quantum.quantum_compiler",
    "quantum.quantum_error_management",
    "quantum.quantum_gate_controller",
    "quantum.quantum_instruction_engine",
    "quantum.quantum_entanglement",
    "quantum.quantum_memory",
    "quantum.quantum_optimizer",
    "quantum.quantum_measurement",
    "quantum.quantum_processing_units",
    "quantum.quantum_registers",
    "quantum.quantum_scheduler",
    "quantum.distributed_quantum_fabric",
    "verification.quantum_verification",
    "main",
    "test_system",
)


class V2ArchiveInventoryTests(unittest.TestCase):
    def test_all_36_archive_members_are_accounted_and_importable(self):
        archive = Path(__file__).resolve().parents[7] / "digital GPU v2.zip"
        self.assertTrue(archive.is_file(), f"archive not found: {archive}")
        with tempfile.TemporaryDirectory(prefix="v2-archive-audit-") as temp_dir:
            root = Path(temp_dir)
            with zipfile.ZipFile(archive) as source:
                names = {info.filename for info in source.infolist() if not info.is_dir()}
                self.assertEqual(names, set(_ARCHIVE_MEMBERS))
                self.assertEqual(len(names), 36)
                for original, target in _ARCHIVE_MEMBERS.items():
                    destination = root / target
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    destination.write_bytes(source.read(original))
                empty_markers = [
                    name for name in _ARCHIVE_MEMBERS
                    if name.startswith("__init__") and not source.read(name)
                ]
                readme = source.read("README.md").decode("utf-8")

            script = (
                "import importlib, unittest\n"
                f"modules = {list(_IMPORTS)!r}\n"
                "loaded = [importlib.import_module(name) for name in modules]\n"
                "assert len(loaded) == len(modules)\n"
                "suite = unittest.defaultTestLoader.loadTestsFromModule("
                "importlib.import_module('test_system'))\n"
                "result = unittest.TextTestRunner(verbosity=0).run(suite)\n"
                "raise SystemExit(0 if result.wasSuccessful() else 1)\n"
            )
            env = os.environ.copy()
            env["PYTHONPATH"] = str(root)
            result = subprocess.run(
                [sys.executable, "-c", script],
                cwd=root,
                env=env,
                capture_output=True,
                text=True,
                timeout=45,
            )
            self.assertEqual(
                result.returncode,
                0,
                msg=f"archive import/tests failed:\n{result.stdout}\n{result.stderr}",
            )

            self.assertEqual(len(empty_markers), 7)
            self.assertIn("no state-vector simulator", readme)
            self.assertIn("Not implemented", readme)


if __name__ == "__main__":
    unittest.main()
