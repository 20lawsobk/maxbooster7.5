"""The single coverage config must resolve paths from the repository root."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


class CoverageConfigRootTests(unittest.TestCase):
    def load_config(self, profile: str, reports_directory: Path) -> dict:
        config_path = ROOT / "vitest.coverage.config.ts"
        script = (
            "import {loadConfigFromFile} from 'vite';"
            f"const loaded=await loadConfigFromFile({{command:'serve',mode:'test'}},{json.dumps(str(config_path))},process.cwd());"
            "const c=loaded.config;"
            "console.log(JSON.stringify({root:c.root,include:c.test.include??null,"
            "coverageInclude:c.test.coverage.include,coverageExclude:c.test.coverage.exclude,thresholds:c.test.coverage.thresholds,"
            "reportsDirectory:c.test.coverage.reportsDirectory??null}));"
        )
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(ROOT),
            "LANG": "C",
        }
        env["MAXBOOSTER_COVERAGE_PROFILE"] = profile
        env["MAXBOOSTER_TEST_COVERAGE_DIR"] = str(reports_directory)
        result = subprocess.run(
            [
                "node",
                "--input-type=module",
                "-e",
                script,
            ],
            cwd=ROOT / "tests",
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout.strip().splitlines()[-1])

    def test_unit_and_platform_profiles_are_rooted_at_repository_head(self):
        with tempfile.TemporaryDirectory(prefix="coverage-config-root-") as temporary:
            output = Path(temporary) / "reports"
            unit = self.load_config("unit", output)
            platform = self.load_config("platform", output)

        self.assertEqual(unit["root"], str(ROOT))
        self.assertEqual(platform["root"], str(ROOT))
        self.assertIn("tests/unit/**/*.test.ts", unit["include"])
        self.assertIsNone(unit["reportsDirectory"])
        self.assertIn("tests/coverage/**/*.test.ts", platform["include"])
        self.assertIn("tests/unit/**/*.test.ts", platform["include"])
        self.assertEqual(platform["reportsDirectory"], str(output))
        for config in (unit, platform):
            # No folder list: every script under the root is in scope.
            self.assertEqual(config["coverageInclude"], ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"])
            self.assertEqual(
                sorted(config["coverageExclude"]),
                sorted(["**/node_modules/**", "**/.git/**", "**/.local/**", "**/.cache/**",
                        "**/dist/**", "reports/**", "coverage/**", ".pdim-*/**"]),
            )
            self.assertEqual(
                config["thresholds"],
                {"statements": 20, "functions": 20, "lines": 20},
            )

    def test_runner_and_package_scripts_use_the_canonical_profiles(self):
        package = json.loads((ROOT / "package.json").read_text())
        self.assertIn("MAXBOOSTER_COVERAGE_PROFILE=unit", package["scripts"]["test:coverage"])
        self.assertIn("vitest.coverage.config.ts", package["scripts"]["test:coverage"])
        self.assertIn("MAXBOOSTER_COVERAGE_PROFILE=platform", package["scripts"]["test:platform:coverage"])
        self.assertIn("vitest.coverage.config.ts", package["scripts"]["test:platform:coverage"])
        self.assertFalse((ROOT / "vitest.platform.config.ts").exists())

        result = subprocess.run(
            [sys.executable, "scripts/testing/run-all.py", "--group", "coverage", "--plan"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        plan = json.loads(result.stdout)
        command = plan[0]["command"]
        self.assertIn("vitest.coverage.config.ts", command)


if __name__ == "__main__":
    unittest.main()
