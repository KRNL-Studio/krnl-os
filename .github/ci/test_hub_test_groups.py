import os
import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml


WORKFLOW_FILE = Path(__file__).resolve().parents[1] / "workflows" / "hub-ci.yml"
WORKFLOW = yaml.load(WORKFLOW_FILE.read_text(), Loader=yaml.BaseLoader)
DETECT = next(step["run"] for step in WORKFLOW["jobs"]["changes"]["steps"] if step.get("id") == "tests")


class HubTestGroupsTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.git("init", "-q", "--template=")
        self.write("hub/vitest.legacy-files.txt", "tests/backend-transport.test.ts\n")
        self.write("hub/tests/backend-transport.test.ts")
        self.git("add", "hub")
        self.git("commit", "-qm", "Base")

    def git(self, *args):
        subprocess.run(
            [
                "git", "-c", "user.name=CI Test", "-c", "user.email=ci@example.invalid",
                "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", *args,
            ],
            cwd=self.root,
            check=True,
        )

    def write(self, name, content="fixture\n"):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)

    def assert_groups(self, event, *expected):
        output = self.root / "detector-output"
        output.write_text("")
        subprocess.run(
            ["bash", "-eo", "pipefail", "-c", DETECT],
            cwd=self.root,
            env={**os.environ, "EVENT": event, "GITHUB_OUTPUT": str(output)},
            check=True,
        )
        self.assertEqual(set(output.read_text().splitlines()), set(expected))

    def test_pr_paths(self):
        both = ("app=true", "legacy=true")
        for name, expected in {
            "README.md": (),
            "hub/src/App.tsx": ("app=true",),
            ".github/workflows/backup.yml": ("app=true",),
            ".github/workflows/uptime.yml": ("app=true",),
            "hub/src/backend/client.ts": both,
            "hub/tests/setup.ts": both,
            "hub/scripts/rescrub-history.ts": both,
            "hub/tests/backend-transport.test.ts": both,
            "hub/convex/schema.ts": both,
            "hub/server/handler.ts": both,
            "hub/shared/securityHeaders.ts": both,
            "packages/devmode/src/index.ts": ("legacy=true",),
            # The screen tests in test-app start the app through the verify skill on postgres.sh's Postgres.
            ".claude/skills/verify/atlas-verify.mjs": both,
            ".github/ci/postgres.sh": both,
        }.items():
            with self.subTest(name=name):
                self.write(name, "Changed\n")
                self.git("add", "--", name)
                self.git("commit", "-qm", "Change one file")
                try:
                    self.assert_groups("pull_request", *expected)
                finally:
                    self.git("reset", "-q", "--hard", "HEAD^")

    def test_renamed_legacy_test(self):
        self.git("mv", "hub/tests/backend-transport.test.ts", "hub/tests/renamed.test.ts")
        self.git("commit", "-qm", "Rename a legacy test")
        self.assert_groups("pull_request", "app=true", "legacy=true")

    def test_nightly_and_manual(self):
        for event in ("schedule", "workflow_dispatch"):
            with self.subTest(event=event):
                self.assert_groups(event, "legacy=true")
