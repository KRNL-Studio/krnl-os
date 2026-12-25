import json
import os
import shlex
import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml


WORKFLOW_FILE = Path(__file__).resolve().parents[1] / "workflows" / "hub-ci.yml"
WORKFLOW = yaml.load(WORKFLOW_FILE.read_text(), Loader=yaml.BaseLoader)
HUB = WORKFLOW_FILE.parents[2] / "hub"
DETECT = next(step["run"] for step in WORKFLOW["jobs"]["changes"]["steps"] if step.get("id") == "tests")


class HubTestGroupsTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.git("init", "-q", "--template=")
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
        app = ("app=true",)
        for name, expected in {
            "README.md": (),
            "hub/src/App.tsx": ("app=true",),
            ".github/workflows/uptime.yml": ("app=true",),
            "hub/src/backend/client.ts": app,
            "hub/tests/setup.ts": app,
            "hub/scripts/localCore.ts": app,
            "hub/tests/backend-transport.test.ts": app,
            "hub/shared/securityHeaders.ts": app,
            "packages/devmode/src/index.ts": ("app=true", "devmode=true"),
            "packages/connectors/src/sdk.ts": ("connectors=true",),
            "krnl/crates/krnl-api/src/functions/ui_templates/burn_tracker_v5.json": ("connectors=true",),
            ".github/workflows/hub-ci.yml": ("app=true", "devmode=true", "connectors=true"),
            ".claude/skills/verify/atlas-verify.mjs": app,
        }.items():
            with self.subTest(name=name):
                self.write(name, "Changed\n")
                self.git("add", "--", name)
                self.git("commit", "-qm", "Change one file")
                try:
                    self.assert_groups("pull_request", *expected)
                finally:
                    self.git("reset", "-q", "--hard", "HEAD^")

    def test_renamed_test(self):
        self.git("mv", "hub/tests/backend-transport.test.ts", "hub/tests/renamed.test.ts")
        self.git("commit", "-qm", "Rename an app test")
        self.assert_groups("pull_request", "app=true")

    def test_nightly_and_manual(self):
        for event in ("schedule", "workflow_dispatch"):
            with self.subTest(event=event):
                self.assert_groups(event, "app=true")


class HubCheckTests(unittest.TestCase):
    def setUp(self):
        steps = WORKFLOW["jobs"]["check"]["steps"]
        together = [shlex.split(step["run"]) for step in steps
                    if step.get("run", "").startswith("bash ../.github/ci/at-once.sh ")]
        self.assertEqual(len(together), 1)
        self.together = [command.split(" && ") for command in together[0][2:]]
        self.scripts = json.loads((HUB / "package.json").read_text())["scripts"]

    def test_the_check_job_runs_all_of_lint_and_the_build(self):
        lint = self.scripts["lint"].split(" && ")
        self.assertIn("npm run lint:code", lint)
        self.assertCountEqual([part for command in self.together for part in command], [
            *lint, "node scripts/check-vitest-files.mjs", "npx vite build", "node scripts/smoke.mjs",
        ])

    def test_only_one_command_at_a_time_fetches_the_base_commit(self):
        # Two `git fetch --depth=1` at once fail with "shallow file has changed since we read it".
        fetches = {f"npm run {name}" for name, run in self.scripts.items()
                   if run.startswith("node scripts/")
                   and "previous-baseline.mjs" in (HUB / run.split()[1]).read_text()}
        self.assertEqual(fetches, {"npm run lint:design", "npm run lint:motion"})
        self.assertEqual(len([command for command in self.together if fetches & set(command)]), 1)
