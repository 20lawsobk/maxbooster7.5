"""Exercise suite discovery against real Git indexes and working trees."""
import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/testing"))


class SuiteDiscovery(unittest.TestCase):
    def test_python_runner_defaults_to_packaged_application_runtime(self):
        spec = importlib.util.spec_from_file_location(
            "python_runner", ROOT / "scripts/testing/run-python-suites.py"
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory(prefix="python-runtime-default-") as temporary:
            fixture = Path(temporary)
            module.ROOT = fixture
            packaged = fixture / "python_runtime/bin/python3"
            packaged.parent.mkdir(parents=True)
            packaged.write_text("#!/bin/sh\nexit 0\n")
            packaged.chmod(0o755)
            self.assertEqual(module.default_interpreter(), str(packaged))
            packaged.unlink()
            self.assertEqual(module.default_interpreter(), sys.executable)

    def test_python_test_children_receive_only_matching_runtime_and_test_packages(self):
        spec = importlib.util.spec_from_file_location(
            "python_runner_packages", ROOT / "scripts/testing/run-python-suites.py"
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        version = f"{sys.version_info.major}.{sys.version_info.minor}"
        with tempfile.TemporaryDirectory(prefix="python-package-paths-") as temporary:
            fixture = Path(temporary)
            runtime = fixture / "python_runtime/lib" / f"python{version}" / "site-packages"
            test_packages = fixture / ".pythonlibs/lib" / f"python{version}" / "site-packages"
            tools = fixture / ".local/python-test-tools/lib" / f"python{version}" / "site-packages"
            runtime.mkdir(parents=True)
            test_packages.mkdir(parents=True)
            paths = module.python_package_paths(sys.executable, str(fixture))
            self.assertEqual(paths, (str(runtime), str(test_packages)))
            # the test tools this runner installs itself come last, from their own folder
            tools.mkdir(parents=True)
            module.python_package_paths.cache_clear()
            self.assertEqual(module.python_package_paths(sys.executable, str(fixture)), (str(runtime), str(test_packages), str(tools)))

    def test_missing_test_tools_are_installed_beside_the_runtime_only_once(self):
        spec = importlib.util.spec_from_file_location(
            "python_runner_prepare", ROOT / "scripts/testing/run-python-suites.py"
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        calls = []

        def run(answers):
            def answer(command, **_options):
                calls.append(command)
                return subprocess.CompletedProcess(command, *answers.pop(0))
            return answer

        with tempfile.TemporaryDirectory(prefix="python-prepare-") as temporary:
            fixture = Path(temporary)
            self.assertTrue(module.prepare_test_tools("python3", fixture, run([(1, ""), (0, "3.12\n"), (0, "")])))
            install = calls[-1]
            # Never into .pythonlibs: packages dropped there leave a folder that is no Python environment, and Replit's
            # publishing ("uv sync") refuses it before the build starts.
            self.assertEqual(install[install.index("--target") + 1], str(fixture / ".local/python-test-tools/lib/python3.12/site-packages"))
            self.assertFalse((fixture / ".pythonlibs").exists())
            self.assertEqual([item.split("==")[0] for item in install[-2:]], ["pytest", "httpx2"])
            calls.clear()
            self.assertFalse(module.prepare_test_tools("python3", fixture, run([(0, "")])))
            self.assertEqual(len(calls), 1)
            with self.assertRaisesRegex(SystemExit, "no network"):
                module.prepare_test_tools("python3", fixture, run([(1, ""), (0, "3.12\n"), (1, "no network")]))

    def check_discovery(self, script, extension, body, python=False, catalog=False, directory="tests"):
        spec = importlib.util.spec_from_file_location("discovery_candidate", ROOT / "scripts/testing" / script)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory(prefix="suite-discovery-") as temporary:
            fixture = Path(temporary)
            subprocess.run(["git", "init", "-q", str(fixture)], check=True)
            (fixture / directory).mkdir(parents=True)
            names = [f"{directory}/test_{name}{extension}" for name in ("tracked", "new", "ignored")]
            for name in names:
                (fixture / name).write_text(body)
            (fixture / ".gitignore").write_text(names[2] + "\n")
            subprocess.run(["git", "add", names[0]], cwd=fixture, check=True)
            module.ROOT = fixture
            if catalog:
                selected = [name for name in module.input_paths() if name.endswith(extension)]
            else:
                result = module.discover()
                selected = [suite["file"] for suite in result[0]] if python else result
            self.assertEqual(sorted(selected), sorted(names[:2]))
            self.assertEqual(len(selected), len(set(selected)))

    def test_node_includes_untracked_and_respects_ignored_files(self):
        self.check_discovery("run-node-suites.py", ".test.mjs",
                             'import test from "node:test"; test("case", () => {});\n')

    def test_python_includes_untracked_and_respects_ignored_files(self):
        self.check_discovery("run-python-suites.py", ".py",
                             "def test_case():\n    assert True\n", python=True)

    def test_catalog_includes_new_nested_first_party_tests(self):
        self.check_discovery("generate-catalog.py", ".py",
                             "def test_case():\n    assert True\n", catalog=True,
                             directory="external/maxcore/artifacts/ai-training-server/tests")


if __name__ == "__main__":
    unittest.main()
