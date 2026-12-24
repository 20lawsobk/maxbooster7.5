#!/usr/bin/env python3
"""Run the repository's Vitest unit suites in isolated frontend/backend services."""
import argparse
import datetime
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import uuid
import xml.etree.ElementTree as ElementTree

from common import ROOT, run_command, source_revision, write_json


VITEST_EXCLUDES = {
    "tests/unit/example.test.ts",
    "tests/unit/beat-sale-money-loop.test.ts",
    "server/simulations/__tests__/verifyKPIs.test.ts",
}
VITEST_IMPORT = re.compile(
    r"""(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\bvi\.mock\s*\()\s*["']([^"']+)["']"""
)


def slug(value):
    value = re.sub(r"([a-z0-9])([A-Z])", r"\1-\2", value)
    return re.sub(r"[^a-zA-Z0-9]+", "-", value).strip("-").lower() or "service"


def normalize_service(value):
    return "/".join(slug(part) for part in value.split("/"))


def discover_test_files():
    """Mirror the include/exclude contract in vitest.config.ts using Git-visible files."""
    tracked = subprocess.check_output(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard"],
        cwd=ROOT,
        text=True,
    ).splitlines()
    result = []
    for name in sorted(set(tracked)):
        if name in VITEST_EXCLUDES:
            continue
        suffix = PurePosixPath(name).suffix
        if (
            name.startswith("server/")
            and "/__tests__/" in name
            and suffix in {".ts"}
            and name.endswith((".test.ts", ".spec.ts"))
        ) or (
            name.startswith("tests/unit/")
            and name.endswith(".test.ts")
        ):
            path = ROOT / name
            if path.is_file() and not path.is_symlink():
                result.append(name)
    return result


def import_references(source):
    return sorted(set(VITEST_IMPORT.findall(source)))


def quoted_strings(source):
    """Read ordinary JS string/template literals while skipping comments."""
    index = 0
    while index < len(source):
        if source.startswith("//", index):
            newline = source.find("\n", index + 2)
            index = len(source) if newline < 0 else newline + 1
            continue
        if source.startswith("/*", index):
            closing = source.find("*/", index + 2)
            index = len(source) if closing < 0 else closing + 2
            continue
        quote = source[index]
        if quote not in {"'", '"', "`"}:
            index += 1
            continue
        index += 1
        value = []
        while index < len(source):
            character = source[index]
            if character == "\\" and index + 1 < len(source):
                value.append(source[index + 1])
                index += 2
                continue
            if character == quote:
                index += 1
                yield "".join(value)
                break
            if character == "\n" and quote != "`":
                index += 1
                break
            value.append(character)
            index += 1


def source_references(source):
    references = set(import_references(source))
    for reference in quoted_strings(source):
        if (
            client_module(reference) is not None
            or server_module(reference) is not None
        ):
            references.add(reference)
    return sorted(references)


def client_module(reference):
    if reference.startswith("@/"):
        return reference[2:]
    marker = "client/src/"
    if marker in reference:
        return reference.split(marker, 1)[1]
    return None


def server_module(reference):
    match = re.search(r"(?:^|/)server/(.+)$", reference)
    if match:
        return match.group(1)
    if "external/maxcore/" in reference:
        return "maxcore"
    if "external/pdim/" in reference:
        return "pdim"
    return None


def client_service(module):
    module = re.sub(r"\.(?:mjs|cjs|tsx?|jsx?)$", "", module, flags=re.IGNORECASE)
    parts = list(PurePosixPath(module).parts)
    if not parts:
        return "client"
    # Keep the page/component domain intact while allowing sibling units to
    # execute in one process (for example, pages/analytics or lib/queryClient).
    return "/".join(parts[:2]) if len(parts) > 1 else parts[0]


def server_service(module):
    module = re.sub(r"\.(?:mjs|cjs|tsx?|jsx?)$", "", module, flags=re.IGNORECASE)
    parts = list(PurePosixPath(module).parts)
    if not parts:
        return "server"
    area = parts[0]
    if area in {"services", "routes"}:
        if len(parts) > 1:
            return f"{area}/{Path(parts[1]).stem}"
        return area
    if area in {"middleware", "lib", "models", "repositories", "jobs", "realtime"}:
        return "/".join(parts[:2]) if len(parts) > 1 else area
    return area


def server_test_service(path):
    parts = PurePosixPath(path).parts
    test_index = parts.index("__tests__")
    scope = list(parts[1:test_index])
    stem = PurePosixPath(path).name
    stem = re.sub(r"\.(?:test|spec)\.ts$", "", stem)
    if not scope:
        return f"server/{slug(stem)}"
    if len(scope) == 1:
        return f"{scope[0]}/{slug(stem)}"
    return "/".join(scope[:2])


def classify_test(path, source):
    """Assign each suite exactly once; cross-layer contracts live in backend."""
    refs = source_references(source)
    client_modules = sorted(
        {module for ref in refs if (module := client_module(ref)) is not None}
    )
    server_modules = sorted(
        {module for ref in refs if (module := server_module(ref)) is not None}
    )
    if path.startswith("server/"):
        return "backend", normalize_service(server_test_service(path))
    if client_modules and server_modules:
        stem = re.sub(r"\.test\.ts$", "", PurePosixPath(path).name)
        return "backend", f"cross-layer/{slug(stem)}"
    if client_modules:
        modules = sorted({client_service(module) for module in client_modules})
        page_or_component = next(
            (module for module in modules if module.split("/", 1)[0] in {"pages", "components"}),
            None,
        )
        service = page_or_component or (modules[0] if len(modules) == 1 else None)
        if service is None:
            stem = re.sub(r"\.test\.ts$", "", PurePosixPath(path).name)
            service = f"cross-service/{slug(stem)}"
        return "frontend", normalize_service(service)
    if server_modules:
        services = sorted({server_service(module) for module in server_modules})
        if len(services) == 1:
            return "backend", normalize_service(services[0])
        stem = re.sub(r"\.test\.ts$", "", PurePosixPath(path).name)
        return "backend", f"cross-service/{slug(stem)}"
    stem = re.sub(r"\.test\.ts$", "", PurePosixPath(path).name)
    if path.startswith("tests/unit/"):
        domain = re.split(r"[-_]", stem, maxsplit=1)[0]
        return "backend", f"contracts/{slug(domain)}"
    return "backend", f"contracts/{slug(stem)}"


def build_manifest(files):
    groups = {}
    assignment_count = {}
    for name in files:
        source = (ROOT / name).read_text(encoding="utf-8", errors="replace")
        area, service = classify_test(name, source)
        groups.setdefault((area, service), []).append(name)
        assignment_count[name] = assignment_count.get(name, 0) + 1
    missing = sorted(set(files) - set(assignment_count))
    duplicate = sorted(name for name, count in assignment_count.items() if count != 1)
    if missing or duplicate:
        raise ValueError(f"Test manifest is not exhaustive: missing={missing}, duplicate={duplicate}")
    return [
        {"area": area, "service": service, "files": sorted(paths)}
        for (area, service), paths in sorted(groups.items())
    ]


def junit_summary(path, expected_files):
    if not path.is_file():
        return {"valid": False, "error": "Vitest did not produce a JUnit report"}
    try:
        root = ElementTree.parse(path).getroot()
    except ElementTree.ParseError as error:
        return {"valid": False, "error": f"Invalid JUnit XML: {error}"}
    if root.tag != "testsuites":
        return {"valid": False, "error": "JUnit root element must be testsuites"}
    suites = root.findall(".//testsuite")
    names = [suite.attrib.get("name", "").replace("\\", "/") for suite in suites]
    missing = [
        file for file in expected_files
        if not any(name.endswith(file) for name in names)
    ]
    unexpected = [
        name for name in names
        if not any(name.endswith(file) for file in expected_files)
    ]
    counts = {"tests": 0, "failures": 0, "errors": 0, "skipped": 0}
    for suite in suites:
        cases = suite.findall("./testcase")
        suite_counts = dict.fromkeys(counts, 0)
        for case in cases:
            suite_counts["tests"] += 1
            outcomes = [
                child.tag for child in case
                if child.tag in {"failure", "error", "skipped"}
            ]
            if len(set(outcomes)) > 1:
                return {"valid": False, "error": "JUnit case has conflicting outcomes"}
            if outcomes:
                outcome_key = {
                    "failure": "failures",
                    "error": "errors",
                    "skipped": "skipped",
                }[outcomes[0]]
                suite_counts[outcome_key] += 1
        for key, value in suite_counts.items():
            try:
                reported = int(suite.attrib.get(key, "0"))
            except ValueError:
                return {"valid": False, "error": f"Invalid JUnit {key} counter"}
            if reported != value:
                return {"valid": False, "error": f"JUnit suite {key} counter disagrees with test cases"}
            counts[key] += value
    counts["passed"] = counts["tests"] - counts["failures"] - counts["errors"] - counts["skipped"]
    return {
        "valid": bool(suites) and counts["tests"] > 0 and not missing and not unexpected,
        "suiteCount": len(suites),
        "missingFiles": missing,
        "unexpectedSuites": unexpected,
        "counts": counts,
    }


def self_test():
    examples = [
        (
            "tests/unit/market-page.test.ts",
            'import Market from "../../client/src/pages/Market";',
            ("frontend", "pages/market"),
        ),
        (
            "tests/unit/market-page-source-contract.test.ts",
            'const source = readFileSync("client/src/pages/Market.tsx", "utf8");',
            ("frontend", "pages/market"),
        ),
        (
            "tests/unit/market-route-contract.test.ts",
            'const page = readFileSync("client/src/pages/Market.tsx", "utf8"); const route = readFileSync("server/routes/market.ts", "utf8");',
            ("backend", "cross-layer/market-route-contract"),
        ),
        (
            "tests/unit/auth-contract.test.ts",
            'import { policy } from "@/lib/authPolicy";',
            ("frontend", "lib/auth-policy"),
        ),
        (
            "tests/unit/commerce-contract.test.ts",
            'import { CommerceRepository } from "../../server/services/commerce/repository";',
            ("backend", "services/commerce"),
        ),
        (
            "tests/unit/stripe-lifecycle.test.ts",
            'import Page from "../../client/src/lib/stripeConnectUrl"; import { route } from "../../server/routes/stripe";',
            ("backend", "cross-layer/stripe-lifecycle"),
        ),
        (
            "server/services/__tests__/collaborationMediaPlane.test.ts",
            'import { describe } from "vitest";',
            ("backend", "services/collaboration-media-plane"),
        ),
        (
            "tests/unit/maxcore-proxy.test.ts",
            'import { state } from "../../external/maxcore/artifacts/api-server/src/server-state.js";',
            ("backend", "maxcore"),
        ),
    ]
    for path, source, expected in examples:
        actual = classify_test(path, source)
        if actual != expected:
            raise AssertionError(f"Expected {expected} for {path}, got {actual}")
    files = discover_test_files()
    if not files:
        raise AssertionError("No Vitest unit test files were discovered")
    manifest = build_manifest(files)
    assigned = [name for group in manifest for name in group["files"]]
    if sorted(assigned) != sorted(files) or len(assigned) != len(set(assigned)):
        raise AssertionError("Discovered tests are not assigned exactly once")
    return {"classificationCases": len(examples), "discoveredFiles": len(files), "serviceGroups": len(manifest)}


def run_area(area, files, manifest, output, timeout):
    output.mkdir(parents=True, exist_ok=True)
    selected = [group for group in manifest if group["area"] == area]
    expected_files = sorted(name for group in selected for name in group["files"])
    other_files = sorted(set(files) - set(expected_files))
    if not selected:
        raise ValueError(f"No Vitest unit suites were assigned to {area}")
    if len(expected_files) + len(other_files) != len(files) or set(expected_files) & set(other_files):
        raise ValueError("Frontend/backend partition is not complete and disjoint")

    report = {
        "schemaVersion": 1,
        "runId": uuid.uuid4().hex,
        "sourceRevision": source_revision(),
        "area": area,
        "startedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "discoveredFiles": len(files),
        "selectedFiles": len(expected_files),
        "otherAreaFiles": len(other_files),
        "manifest": selected,
        "runs": [],
    }
    write_json(output / "manifest.json", report)

    for group in selected:
        service_slug = (
            f"{slug(group['service'])}-"
            f"{hashlib.sha256(group['service'].encode()).hexdigest()[:8]}"
        )
        junit_path = output / "junit" / report["runId"] / f"{service_slug}.xml"
        log_path = output / "logs" / report["runId"] / f"{service_slug}.txt"
        junit_path.parent.mkdir(parents=True, exist_ok=True)
        command = [
            "node",
            "node_modules/vitest/vitest.mjs",
            "run",
            "--config",
            "vitest.config.ts",
            "--reporter=junit",
            f"--outputFile={junit_path}",
            *group["files"],
        ]
        result = run_command(command, log_path, timeout)
        result.update(
            area=area,
            service=group["service"],
            files=group["files"],
            junit=str(junit_path.relative_to(ROOT)),
        )
        result["junitSummary"] = junit_summary(junit_path, group["files"])
        if not result["junitSummary"]["valid"]:
            result["status"] = "failed"
        report["runs"].append(result)
        report["finishedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        write_json(output / "results.json", report)
        print(f"{result['status']}: {area}/{group['service']} ({len(group['files'])} files)", flush=True)

    report["summary"] = {
        "serviceGroups": len(report["runs"]),
        "failedGroups": sum(row["status"] != "passed" for row in report["runs"]),
        "files": sum(len(row["files"]) for row in report["runs"]),
        "tests": sum(row["junitSummary"].get("counts", {}).get("tests", 0) for row in report["runs"]),
        "failedTests": sum(
            row["junitSummary"].get("counts", {}).get("failures", 0)
            + row["junitSummary"].get("counts", {}).get("errors", 0)
            for row in report["runs"]
        ),
    }
    report["finishedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    write_json(output / "results.json", report)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--area", choices=("frontend", "backend", "all"), help="Run one or both product areas")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--timeout", type=int, default=600, help="Per-service timeout in seconds")
    parser.add_argument("--list", action="store_true", help="Print the exact service/file manifest without running tests")
    parser.add_argument("--self-test", action="store_true", help="Validate classifier examples and exhaustive assignment")
    args = parser.parse_args()

    if args.self_test:
        print(json.dumps(self_test(), indent=2))
        return 0

    files = discover_test_files()
    manifest = build_manifest(files)
    if args.list:
        listed = manifest if not args.area or args.area == "all" else [
            group for group in manifest if group["area"] == args.area
        ]
        print(json.dumps(listed, indent=2))
        return 0
    if not args.area:
        parser.error("--area is required unless --list or --self-test is used")

    base_output = (
        args.output.resolve()
        if args.output
        else ROOT / ".local/repository-verification/unit-services"
    )
    areas = ("frontend", "backend") if args.area == "all" else (args.area,)
    reports = []
    for area in areas:
        area_output = (
            base_output / area
            if args.area == "all" or not args.output
            else base_output
        )
        reports.append(run_area(area, files, manifest, area_output, args.timeout))
    return int(any(report["summary"]["failedGroups"] for report in reports))


if __name__ == "__main__":
    sys.exit(main())
