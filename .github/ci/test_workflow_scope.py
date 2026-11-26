import re
import unittest
from pathlib import Path

import yaml


WORKFLOWS = Path(__file__).resolve().parents[1] / "workflows"
DESKTOP = "krnl-release"
RUNNER = "krnld-release"
HUB = "hub-ci"
SMOKE = "krnl-smoke"
CORE_WORKFLOWS = {"krnl-ci", SMOKE}
SCOPED = [HUB, *sorted(CORE_WORKFLOWS), DESKTOP, RUNNER]
WILDCARDS = {"**/": r"(?:.*/)?", "**": r".*", "*": r"[^/]*"}


def read_workflow(name):
    return yaml.load((WORKFLOWS / f"{name}.yml").read_text(), Loader=yaml.BaseLoader)


def matches_paths(path, patterns):
    # These filters use literals, * and **. GitHub applies the patterns in order.
    included = False
    for pattern in patterns:
        negative = pattern.startswith("!")
        parts = re.split(r"(\*\*/|\*\*|\*)", pattern.lstrip("!"))
        regex = "".join(WILDCARDS.get(part, re.escape(part)) for part in parts)
        if re.fullmatch(regex, path):
            included = not negative
    return included


class WorkflowScopeTests(unittest.TestCase):
    def test_pr_paths(self):
        filters = {name: read_workflow(name)["on"]["pull_request"]["paths"] for name in SCOPED}
        for path, expected in {
            "hub/src/app/App.tsx": {HUB, SMOKE},
            "hub/desktop/authkit.tsx": {HUB, SMOKE},
            "hub/shared/legal.ts": {HUB, SMOKE},
            "hub/public/theme-init.js": {HUB, SMOKE},
            "hub/convex/_generated/api.js": {HUB, SMOKE},
            "hub/convex/schema.ts": {HUB},
            "hub/vite.desktop.config.ts": {HUB, DESKTOP, SMOKE},
            "hub/vite.config.ts": {HUB, SMOKE},
            "hub/server/devmodeBundle.ts": {HUB, SMOKE},
            "hub/index.html": {HUB, SMOKE},
            "hub/package-lock.json": {HUB, SMOKE},
            "hub/tsconfig.app.json": {HUB, SMOKE},
            "hub/src/pages/legal/privacy.md": {HUB, SMOKE},
            "krnl/crates/krnl-mcp/src/tools.json": CORE_WORKFLOWS,
            "krnl/crates/krnl-desktop/tauri.conf.json": CORE_WORKFLOWS | {DESKTOP},
            "krnl/crates/krnl-desktop/src/main.rs": CORE_WORKFLOWS | {DESKTOP},
            "krnl/crates/krnl-desktop/src/remote_homes/tests.rs": CORE_WORKFLOWS,
            "krnl/crates/krnld/src/main.rs": CORE_WORKFLOWS | {RUNNER},
            "krnl/crates/krnld/tests/update.rs": CORE_WORKFLOWS,
            "krnl/tools/update-test.sh": CORE_WORKFLOWS | {DESKTOP},
            "krnl/tools/verify-linux-deletion-packages.sh": CORE_WORKFLOWS | {DESKTOP},
            "krnl/tools/smoke.mjs": CORE_WORKFLOWS | {DESKTOP},
            "krnl/tools/release-files-test.sh": CORE_WORKFLOWS | {RUNNER},
            "krnl/Cargo.lock": CORE_WORKFLOWS | {DESKTOP, RUNNER},
            "docs/release-notes/0.1.0.md": set(),
            "docs/self-hosting.md": {HUB},
            "SECURITY.md": {HUB},
            "hub/AGENTS.md": set(),
            "krnl/README.md": set(),
            ".github/workflows/krnl-release.yml": {DESKTOP},
            ".github/workflows/krnld-release.yml": {RUNNER},
        }.items():
            with self.subTest(path=path):
                triggered = {name for name, patterns in filters.items() if matches_paths(path, patterns)}
                self.assertEqual(triggered, expected)

    def test_concurrency_keeps_latest_pending_main_push(self):
        for name in sorted(CORE_WORKFLOWS):
            with self.subTest(workflow=name):
                workflow = read_workflow(name)
                self.assertEqual(workflow["on"]["push"]["branches"], ["main"])
                self.assertTrue(workflow["concurrency"]["group"].startswith(
                    "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && "
                    f"'{name}-main' || "
                ))

    def test_concurrency_keeps_pr_groups_and_run_id_fallback(self):
        for name in [*SCOPED, "side-by-side", "repo-policy"]:
            with self.subTest(workflow=name):
                workflow = read_workflow(name)
                concurrency = workflow["concurrency"]
                self.assertIn("github.event.pull_request.number", concurrency["group"])
                if workflow["on"].keys() != {"pull_request"}:
                    self.assertIn("|| github.run_id", concurrency["group"])
                    self.assertEqual(
                        concurrency["cancel-in-progress"],
                        "${{ github.event_name == 'pull_request' }}",
                    )


if __name__ == "__main__":
    unittest.main()
