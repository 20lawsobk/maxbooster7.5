#!/usr/bin/env python3
"""Conservatively translate old page-ledger IDs to exact current register IDs."""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import hashlib
import json
import os
from pathlib import Path
import tempfile


REGISTER_COLLECTIONS = {
    "interactions": "interactions",
    "frontendContracts": "frontendContracts",
    "backendRoutes": "backendRoutes",
}
PAGE_COLLECTIONS = {
    "interactions": "uiInteractionIds",
    "frontendContracts": "frontendContractIds",
    "backendRoutes": "backendRouteIds",
}
REFERENCE_FIELDS = {
    "interactions": {
        "interactionIds",
        "registeredPageInteractionIds",
        "sourceLocalInteractionIds",
    },
    "frontendContracts": {
        "frontendContractIds",
        "registeredPageFrontendContractIds",
        "knownFrontendContracts",
    },
    "backendRoutes": {
        "backendRouteIds",
        "registeredPageBackendRouteIds",
        "knownBackendRoutes",
    },
}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def identity_key(kind: str, row: dict) -> tuple:
    source = row.get("source") or {}
    if kind == "interactions":
        return (
            source.get("file"),
            row.get("tag"),
            json.dumps(row.get("labels", {}), sort_keys=True, separators=(",", ":")),
            json.dumps(row.get("eventBindings", []), sort_keys=True, separators=(",", ":")),
        )
    if kind == "frontendContracts":
        return (source.get("file"), row.get("method"), row.get("path"))
    return (
        source.get("file"),
        row.get("method"),
        row.get("path"),
        row.get("processScope"),
    )


def build_index(registry: dict) -> dict:
    result = {}
    for kind, collection in REGISTER_COLLECTIONS.items():
        rows = registry.get(collection, [])
        by_id = {row.get("id"): row for row in rows if isinstance(row, dict)}
        by_key = defaultdict(list)
        for row in rows:
            if isinstance(row, dict) and isinstance(row.get("id"), str):
                by_key[identity_key(kind, row)].append(row)
        result[kind] = {"byId": by_id, "byKey": by_key}
    return result


def remap_reference(
    kind: str,
    identifier: str,
    page_ids: set[str],
    source_index: dict,
    target_index: dict,
) -> tuple[str, str]:
    """Return the new ID and method; ambiguous or cross-page matches stay open."""
    if identifier in target_index[kind]["byId"]:
        if identifier in page_ids:
            return identifier, "exact"
        return identifier, "unresolved"

    old_row = source_index[kind]["byId"].get(identifier)
    if not old_row:
        return identifier, "unresolved"

    candidates = target_index[kind]["byKey"].get(identity_key(kind, old_row), [])
    candidates = [row for row in candidates if row.get("id") in page_ids]
    if len(candidates) != 1:
        return identifier, "unresolved"
    return candidates[0]["id"], "remapped"


def refresh_page(page: dict, source_index: dict, target_index: dict, target_page: dict) -> dict:
    allowed = {
        kind: set(target_page.get(PAGE_COLLECTIONS[kind], []))
        for kind in REGISTER_COLLECTIONS
    }
    counts = {kind: Counter() for kind in REGISTER_COLLECTIONS}

    def walk(value):
        if isinstance(value, dict):
            for kind, fields in REFERENCE_FIELDS.items():
                for field in fields:
                    refs = value.get(field)
                    if not isinstance(refs, list):
                        continue
                    updated = []
                    for reference in refs:
                        if not isinstance(reference, str):
                            updated.append(reference)
                            continue
                        replacement, method = remap_reference(
                            kind, reference, allowed[kind], source_index, target_index
                        )
                        counts[kind][method] += 1
                        updated.append(replacement)
                    value[field] = updated
            for child in value.values():
                walk(child)
        elif isinstance(value, list):
            for child in value:
                walk(child)

    walk(page)
    return {
        kind: {key: counts[kind][key] for key in ("exact", "remapped", "unresolved")}
        for kind in REGISTER_COLLECTIONS
    }


def refresh_supplement(path: Path, source_index: dict, target_registry: dict, target_index: dict,
                       source_digest: str, target_digest: str, apply: bool) -> dict:
    data = json.loads(path.read_text())
    if data.get("idReferenceRemapping"):
        raise ValueError(f"{path}: already contains ID-remapping provenance")
    current_pages = {row.get("path"): row for row in target_registry.get("pages", [])}
    totals = {kind: Counter() for kind in REGISTER_COLLECTIONS}
    page_results = []
    for page in data.get("pages", []):
        target_page = current_pages.get(page.get("path"))
        if not target_page:
            for kind in REGISTER_COLLECTIONS:
                totals[kind]["unresolved"] += 1
            page_results.append({"path": page.get("path"), "status": "NO_CURRENT_ROUTE"})
            continue
        result = refresh_page(page, source_index, target_index, target_page)
        for kind, counts in result.items():
            totals[kind].update(counts)
        page_results.append({"path": page.get("path"), "counts": result})

    data["idReferenceRemapping"] = {
        "sourceRegisterSha256": source_digest,
        "targetRegisterSha256": target_digest,
        "method": (
            "Preserved exact IDs or used a unique source/method/path signature "
            "restricted to the current page's registered IDs. Ambiguous, missing, "
            "and cross-page references were left unchanged and remain unresolved."
        ),
        "counts": {
            kind: {key: totals[kind][key] for key in ("exact", "remapped", "unresolved")}
            for kind in REGISTER_COLLECTIONS
        },
        "meaning": "ID reconciliation only; no implementation or behavioral acceptance status changed.",
    }
    if apply:
        encoded = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, temp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                stream.write(encoded)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temp_name, path)
        finally:
            if os.path.exists(temp_name):
                os.unlink(temp_name)
    return {
        "path": str(path),
        "pages": len(page_results),
        "counts": data["idReferenceRemapping"]["counts"],
        "applied": apply,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-register", type=Path, required=True,
                        help="Older register containing the referenced IDs and source signatures")
    parser.add_argument("--target-register", type=Path, required=True,
                        help="Fresh register whose IDs will be used for uniquely verified matches")
    parser.add_argument("--page-work", type=Path, action="append", required=True,
                        help="Supplement JSON to inspect or update; repeat for each file")
    parser.add_argument("--apply", action="store_true", help="Atomically update supplements; default is dry-run")
    args = parser.parse_args()

    source_registry = json.loads(args.source_register.read_text())
    target_registry = json.loads(args.target_register.read_text())
    source_index = build_index(source_registry)
    target_index = build_index(target_registry)
    source_digest = sha256(args.source_register)
    target_digest = sha256(args.target_register)
    results = [
        refresh_supplement(path, source_index, target_registry, target_index,
                           source_digest, target_digest, args.apply)
        for path in args.page_work
    ]
    print(json.dumps({"status": "applied" if args.apply else "dry_run", "results": results}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
