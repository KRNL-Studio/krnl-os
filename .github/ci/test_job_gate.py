import base64
import json
import os
import runpy
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

RUNNER = Path(__file__).resolve().with_name("runner")
GATE = RUNNER / "job-gate.sh"
REPO = "KRNL-Studio/krnl-os"


class JobGateTests(unittest.TestCase):
    """The self-hosted runners' job-started hook refuses a pull request from a fork."""

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        shutil.copy(GATE, self.dir / "job-gate.sh")
        self.started = self.dir / "started"
        # Stands in for the image's job-start.sh, which the gate runs once it lets the job through.
        (self.dir / "job-start.sh").write_text(f"#!/usr/bin/env bash\ntouch '{self.started}'\n")
        (self.dir / "job-start.sh").chmod(0o755)

    def gate(self, event, *, head=REPO, repository=REPO, payload=None):
        path = self.dir / "event.json"
        if payload is None:
            payload = {"pull_request": {"head": {"repo": {"full_name": head} if head else None}}}
        path.write_text(json.dumps(payload))
        env = {"PATH": os.environ["PATH"], "GITHUB_EVENT_NAME": event, "GITHUB_EVENT_PATH": str(path),
               "GITHUB_REPOSITORY": repository}
        result = subprocess.run(["bash", str(self.dir / "job-gate.sh")], env=env, capture_output=True, text=True)
        return result.returncode, result.stderr, self.started.exists()

    def test_runs_pushes_schedules_manual_runs_and_own_pull_requests(self):
        for event in ("push", "schedule", "workflow_dispatch", "pull_request"):
            with self.subTest(event=event):
                self.started.unlink(missing_ok=True)
                self.assertEqual(self.gate(event), (0, "", True))

    def test_refuses_a_pull_request_from_a_fork(self):
        code, error, started = self.gate("pull_request", head="someone/krnl-os")
        self.assertEqual((code, started), (1, False))
        self.assertIn("refusing a pull request from someone/krnl-os", error)

    def test_refuses_a_pull_request_whose_fork_was_deleted(self):
        self.assertEqual(self.gate("pull_request", head=None)[::2], (1, False))
        self.assertEqual(self.gate("pull_request", payload={})[::2], (1, False))

    def test_refuses_events_the_workflows_do_not_use(self):
        for event in ("pull_request_target", "workflow_run", "issue_comment", ""):
            with self.subTest(event=event):
                self.assertEqual(self.gate(event)[::2], (1, False))

    def test_refuses_any_event_whose_payload_carries_a_forks_pull_request(self):
        for event in ("push", "schedule", "workflow_dispatch"):
            with self.subTest(event=event):
                code, error, started = self.gate(event, head="someone/krnl-os")
                self.assertEqual((code, started), (1, False))
                self.assertIn("carries a pull request from someone/krnl-os", error)
        self.assertEqual(self.gate("push", payload={"ref": "refs/heads/main"}), (0, "", True))

    def test_refuses_an_event_it_cannot_read(self):
        (self.dir / "event.json").unlink(missing_ok=True)
        env = {"PATH": os.environ["PATH"], "GITHUB_EVENT_NAME": "push", "GITHUB_REPOSITORY": REPO,
               "GITHUB_EVENT_PATH": str(self.dir / "missing.json")}
        result = subprocess.run(["bash", str(self.dir / "job-gate.sh")], env=env, capture_output=True, text=True)
        self.assertEqual((result.returncode, self.started.exists()), (1, False))

    def test_refuses_another_repository(self):
        self.assertEqual(self.gate("push", repository="someone/krnl-os")[::2], (1, False))

    def test_refuses_when_the_event_cannot_be_read(self):
        env = {"PATH": os.environ["PATH"], "GITHUB_EVENT_NAME": "pull_request", "GITHUB_REPOSITORY": REPO,
               "GITHUB_EVENT_PATH": str(self.dir / "missing.json")}
        result = subprocess.run(["bash", str(self.dir / "job-gate.sh")], env=env, capture_output=True)
        self.assertEqual((result.returncode, self.started.exists()), (1, False))

    def test_without_job_start_the_gate_alone_decides(self):
        # The Mac runner has no job-start.sh beside the gate.
        (self.dir / "job-start.sh").unlink()
        self.assertEqual(self.gate("push")[0], 0)
        self.assertEqual(self.gate("pull_request", head="someone/krnl-os")[0], 1)


class GuestSeedTests(unittest.TestCase):
    """Each Linux guest gets the gate at boot and runs it as its job-started hook."""

    def test_seed_writes_the_gate_and_bootstrap_installs_it(self):
        runner = runpy.run_path(str(RUNNER / "ci-runner.py"))
        seed = runner["seed"]
        self.assertEqual(runner["JOB_GATE"], GATE)
        with tempfile.TemporaryDirectory() as tmp:
            paths = {key: Path(tmp) / key for key in ("cloud", "meta", "network", "seed", "state")}
            seed.__globals__["run"] = lambda *args, **options: None  # no xorriso here
            seed(paths, "2604")
            cloud = paths["cloud"].read_text()
        files = cloud.split("  - path: ")
        gate = next(part for part in files if part.startswith("/usr/local/lib/krnl-ci/job-gate.sh\n"))
        self.assertIn("permissions: '0755'", gate)
        content = gate.split("content: ", 1)[1].split("\n", 1)[0]
        self.assertEqual(base64.b64decode(content), GATE.read_bytes())

        bootstrap = runner["BOOTSTRAP"]
        hook = "Environment=ACTIONS_RUNNER_HOOK_JOB_STARTED=/usr/local/lib/krnl-ci/job-gate.sh"
        self.assertIn(hook, bootstrap)
        self.assertIn("test -x /usr/local/lib/krnl-ci/job-gate.sh", bootstrap)
        # The drop-in is written before the runner starts.
        self.assertLess(bootstrap.index(hook), bootstrap.index("start krnl-actions-runner.service"))
        self.assertIn(f'REPO = "https://github.com/{REPO}"', (RUNNER / "ci-runner.py").read_text())
        self.assertIn(f"repo={REPO}\n", GATE.read_text())


if __name__ == "__main__":
    unittest.main()
