import importlib.util
import pathlib
import unittest


MODULE_PATH = pathlib.Path(__file__).resolve().parents[2] / "scripts/testing/refresh_platform_page_work_ids.py"
SPEC = importlib.util.spec_from_file_location("refresh_platform_page_work_ids", MODULE_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(MODULE)


class PageWorkIdRefreshTests(unittest.TestCase):
    def setUp(self):
        self.source = {
            "interactions": [{
                "id": "ui-old",
                "source": {"file": "client/Page.tsx"},
                "tag": "button",
                "labels": {"text": "Save"},
                "eventBindings": ["onClick"],
            }],
            "frontendContracts": [{
                "id": "call-old",
                "source": {"file": "client/Page.tsx"},
                "method": "POST",
                "path": "/api/save",
            }],
            "backendRoutes": [{
                "id": "api-old",
                "source": {"file": "server/routes.ts"},
                "method": "POST",
                "path": "/api/save",
                "processScope": "main",
            }],
        }
        self.target = {
            "interactions": [{
                "id": "ui-new",
                "source": {"file": "client/Page.tsx", "line": 99},
                "tag": "button",
                "labels": {"text": "Save"},
                "eventBindings": ["onClick"],
            }],
            "frontendContracts": [{
                "id": "call-new",
                "source": {"file": "client/Page.tsx", "line": 101},
                "method": "POST",
                "path": "/api/save",
            }],
            "backendRoutes": [{
                "id": "api-new",
                "source": {"file": "server/routes.ts", "line": 202},
                "method": "POST",
                "path": "/api/save",
                "processScope": "main",
            }],
        }
        self.source_index = MODULE.build_index(self.source)
        self.target_index = MODULE.build_index(self.target)

    def test_unique_source_signatures_remap_only_within_current_page(self):
        page_ids = {
            "interactions": {"ui-new"},
            "frontendContracts": {"call-new"},
            "backendRoutes": {"api-new"},
        }
        self.assertEqual(
            MODULE.remap_reference("interactions", "ui-old", page_ids["interactions"],
                                   self.source_index, self.target_index),
            ("ui-new", "remapped"),
        )
        self.assertEqual(
            MODULE.remap_reference("frontendContracts", "call-old", page_ids["frontendContracts"],
                                   self.source_index, self.target_index),
            ("call-new", "remapped"),
        )
        self.assertEqual(
            MODULE.remap_reference("backendRoutes", "api-old", page_ids["backendRoutes"],
                                   self.source_index, self.target_index),
            ("api-new", "remapped"),
        )
        self.assertEqual(
            MODULE.remap_reference("interactions", "ui-old", set(),
                                   self.source_index, self.target_index),
            ("ui-old", "unresolved"),
        )

    def test_ambiguous_and_unknown_references_stay_open(self):
        self.target["interactions"].append({
            "id": "ui-another",
            "source": {"file": "client/Page.tsx", "line": 100},
            "tag": "button",
            "labels": {"text": "Save"},
            "eventBindings": ["onClick"],
        })
        self.target_index = MODULE.build_index(self.target)
        self.assertEqual(
            MODULE.remap_reference("interactions", "ui-old", {"ui-new", "ui-another"},
                                   self.source_index, self.target_index),
            ("ui-old", "unresolved"),
        )
        self.assertEqual(
            MODULE.remap_reference("interactions", "ui-not-in-source-register", {"ui-new"},
                                   self.source_index, self.target_index),
            ("ui-not-in-source-register", "unresolved"),
        )

    def test_page_refresh_preserves_status_and_counts_each_reference(self):
        page = {
            "status": "UNVERIFIED",
            "businessSections": [{
                "interactionIds": ["ui-old"],
                "frontendContractIds": ["call-old"],
                "backendRouteIds": ["api-old"],
            }],
            "coverageOfSource": {"registeredPageInteractionIds": ["ui-old"]},
        }
        target_page = {
            "uiInteractionIds": ["ui-new"],
            "frontendContractIds": ["call-new"],
            "backendRouteIds": ["api-new"],
        }
        counts = MODULE.refresh_page(
            page, self.source_index, self.target_index, target_page
        )
        self.assertEqual(page["status"], "UNVERIFIED")
        self.assertEqual(page["businessSections"][0]["interactionIds"], ["ui-new"])
        self.assertEqual(page["coverageOfSource"]["registeredPageInteractionIds"], ["ui-new"])
        self.assertEqual(counts["interactions"]["remapped"], 2)
        self.assertEqual(counts["frontendContracts"]["remapped"], 1)
        self.assertEqual(counts["backendRoutes"]["remapped"], 1)


if __name__ == "__main__":
    unittest.main()
