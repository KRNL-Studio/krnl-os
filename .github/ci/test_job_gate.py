import base64
import importlib.util
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

RUNNER = Path(__file__).resolve().with_name("runner")
GATE = RUNNER / "job-gate.sh"
REPO = "KRNL-Studio/krnl-os"
LOADED = []


def load_runner():
    """ci-runner.py's globals. The module is kept, since Python clears a module's globals when it goes."""
    spec = importlib.util.spec_from_file_location(f"ci_runner_gate_{len(LOADED)}", RUNNER / "ci-runner.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    LOADED.append(module)
    return vars(module)


class JobGateTests(unittest.TestCase):
    """The self-hosted runners' job-started hook refuses a pull request from a fork."""

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        shutil.copy(GATE, self.dir / "job-gate.sh")
        (self.dir / "krnl-ci-role").write_text("build\n")
        self.started = self.dir / "started"
        # Stands in for the image's job-start.sh, which the gate runs once it lets the job through.
        (self.dir / "job-start.sh").write_text(f"#!/usr/bin/env bash\ntouch '{self.started}'\n")
        (self.dir / "job-start.sh").chmod(0o755)

    def gate(self, event, *, head=REPO, repository=REPO, payload=None, ref=None):
        path = self.dir / "event.json"
        if payload is None:
            payload = {"pull_request": {"head": {"repo": {"full_name": head} if head else None}}}
        path.write_text(json.dumps(payload))
        env = {"PATH": os.environ["PATH"], "GITHUB_EVENT_NAME": event, "GITHUB_EVENT_PATH": str(path),
               "GITHUB_REPOSITORY": repository}
        if ref is not None:
            env["GITHUB_REF"] = ref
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

    def test_a_runner_takes_no_job_without_a_role_it_knows(self):
        for role in (None, "", "build \n", "Build\n", "release build\n"):
            with self.subTest(role=role):
                (self.dir / "krnl-ci-role").unlink(missing_ok=True)
                if role is not None:
                    (self.dir / "krnl-ci-role").write_text(role)
                code, error, started = self.gate("push", payload={"ref": "refs/heads/main"})
                self.assertEqual((code, started), (1, False))
                self.assertIn("role" if role is not None else "no krnl-ci-role file", error)

    def test_the_gate_must_be_named_by_its_full_path(self):
        path = self.dir / "event.json"
        path.write_text(json.dumps({"ref": "refs/heads/main"}))
        env = {"PATH": os.environ["PATH"], "GITHUB_EVENT_NAME": "push", "GITHUB_EVENT_PATH": str(path),
               "GITHUB_REPOSITORY": REPO}
        result = subprocess.run(["bash", "job-gate.sh"], env=env, cwd=self.dir, capture_output=True, text=True)
        self.assertEqual((result.returncode, self.started.exists()), (1, False))
        self.assertIn("full path", result.stderr)

    def test_refuses_a_ref_with_a_line_break(self):
        for ref in ("refs/heads/main\nrefs/tags/app-v1", "refs/tags/app-v1\n"):
            with self.subTest(ref=ref):
                self.assertEqual(self.gate("push", payload={"ref": ref})[::2], (1, False))


class ReleaseRunnerGateTests(JobGateTests):
    """A runner whose role is `release` holds release secrets: it takes only a release tag's push and a
    manual run on main, the refs only the owner can move. Every other job is refused before any step."""

    def setUp(self):
        super().setUp()
        (self.dir / "krnl-ci-role").write_text("release\n")

    def push(self, ref, **extra):
        self.started.unlink(missing_ok=True)
        return self.gate("push", payload={"ref": ref, **extra}, ref=ref)

    def dispatch(self, ref):
        self.started.unlink(missing_ok=True)
        return self.gate("workflow_dispatch", payload={"ref": ref, "inputs": {}}, ref=ref)

    # The build runners' rules, which this runner does not follow.
    def test_runs_pushes_schedules_manual_runs_and_own_pull_requests(self):
        self.skipTest("a build runner's rule")

    def test_refuses_any_event_whose_payload_carries_a_forks_pull_request(self):
        fork = {"pull_request": {"head": {"repo": {"full_name": "someone/krnl-os"}}}}
        for event, ref in (("push", "refs/tags/app-v0.1.0"), ("workflow_dispatch", "refs/heads/main")):
            with self.subTest(event=event):
                code, error, started = self.gate(event, payload={"ref": ref, **fork}, ref=ref)
                self.assertEqual((code, started), (1, False))
                self.assertIn("carries a pull request from someone/krnl-os", error)

    def test_without_job_start_the_gate_alone_decides(self):
        (self.dir / "job-start.sh").unlink()
        self.assertEqual(self.push("refs/tags/app-v0.1.0")[0], 0)
        self.assertEqual(self.push("refs/heads/main")[0], 1)

    def test_runs_a_release_tag_push_and_a_manual_run_on_main(self):
        for ref in ("refs/tags/app-v0.1.0", "refs/tags/krnld-v0.1.0", "refs/tags/app-v1.2.3-rc.1"):
            with self.subTest(ref=ref):
                self.assertEqual(self.push(ref), (0, "", True))
        self.assertEqual(self.dispatch("refs/heads/main"), (0, "", True))

    def test_refuses_a_push_of_any_branch_or_other_tag(self):
        for ref in ("refs/heads/main", "refs/heads/feature", "refs/heads/app-v0.1.0", "refs/tags/v0.1.0",
                    "refs/tags/app-v", "refs/tags/app-v1/../../heads/x", "refs/tags/app-v1/x",
                    "refs/tags/xapp-v1", "refs/tags/app-v1 x", "refs/tags/app-v1\tx", ""):
            with self.subTest(ref=ref):
                code, error, started = self.push(ref)
                self.assertEqual((code, started), (1, False))
                self.assertIn("takes only a push of a release tag and a manual run on main", error)

    def test_refuses_a_tag_being_deleted(self):
        self.assertEqual(self.push("refs/tags/app-v0.1.0", deleted=True)[::2], (1, False))

    def test_refuses_a_manual_run_on_any_other_branch(self):
        for ref in ("refs/heads/feature", "refs/heads/main2", "refs/tags/app-v0.1.0", ""):
            with self.subTest(ref=ref):
                self.assertEqual(self.dispatch(ref)[::2], (1, False))

    def test_refuses_every_pull_request_and_schedule(self):
        for event in ("pull_request", "schedule"):
            with self.subTest(event=event):
                code, error, started = self.gate(event)
                self.assertEqual((code, started), (1, False))
                self.assertIn(f"refusing the {event} event", error)

    def test_refuses_a_ref_that_disagrees_with_the_runner_s_own(self):
        self.started.unlink(missing_ok=True)
        result = self.gate("push", payload={"ref": "refs/tags/app-v0.1.0"}, ref="refs/heads/feature")
        self.assertEqual(result[::2], (1, False))
        result = self.gate("workflow_dispatch", payload={"ref": "refs/heads/main"}, ref="refs/heads/feature")
        self.assertEqual(result[::2], (1, False))

    def test_refuses_an_unknown_role(self):
        (self.dir / "krnl-ci-role").write_text("anything\n")
        self.assertEqual(self.push("refs/tags/app-v0.1.0")[::2], (1, False))


class BuildGuestReleaseCacheTests(unittest.TestCase):
    """A Linux build guest building a release tag sets the shared build cache aside before any step."""

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        shutil.copy(GATE, self.dir / "job-gate.sh")
        (self.dir / "krnl-ci-role").write_text("build\n")
        self.started = self.dir / "started"
        self.dropped = self.dir / "dropped"
        for name, body in (("job-start.sh", f"touch '{self.started}'"), ("drop-cache.sh", f"touch '{self.dropped}'")):
            (self.dir / name).write_text(f"#!/usr/bin/env bash\n{body}\n")
            (self.dir / name).chmod(0o755)
        bin_dir = self.dir / "bin"
        bin_dir.mkdir()
        # The guest's ci user may run anything as root without a password. Here sudo just runs it.
        (bin_dir / "sudo").write_text('#!/usr/bin/env bash\n[ "$1" = -n ] || exit 2\nshift\nexec "$@"\n')
        (bin_dir / "sudo").chmod(0o755)
        self.path = f"{bin_dir}:{os.environ['PATH']}"

    def gate(self, event, ref):
        (self.dir / "event.json").write_text(json.dumps({"ref": ref}))
        env = {"PATH": self.path, "GITHUB_EVENT_NAME": event, "GITHUB_EVENT_PATH": str(self.dir / "event.json"),
               "GITHUB_REPOSITORY": REPO, "GITHUB_REF": ref}
        result = subprocess.run(["bash", str(self.dir / "job-gate.sh")], env=env, capture_output=True, text=True)
        return result.returncode, self.dropped.exists(), self.started.exists()

    def test_a_release_build_starts_without_the_shared_cache(self):
        for event, ref in (("push", "refs/tags/app-v0.1.0"), ("push", "refs/tags/krnld-v0.1.0"),
                           ("workflow_dispatch", "refs/heads/main")):
            with self.subTest(event=event, ref=ref):
                self.started.unlink(missing_ok=True)
                self.dropped.unlink(missing_ok=True)
                self.assertEqual(self.gate(event, ref), (0, True, True))

    def test_other_jobs_keep_the_cache(self):
        for event, ref in (("push", "refs/heads/main"), ("push", "refs/heads/feature"),
                           ("workflow_dispatch", "refs/heads/feature"), ("push", "refs/tags/other"),
                           ("schedule", "refs/heads/main")):
            with self.subTest(event=event, ref=ref):
                self.started.unlink(missing_ok=True)
                self.assertEqual(self.gate(event, ref), (0, False, True))

    def test_a_release_tag_build_is_refused_if_the_cache_stays(self):
        (self.dir / "drop-cache.sh").write_text("#!/usr/bin/env bash\nexit 1\n")
        self.assertEqual(self.gate("push", "refs/tags/krnld-v0.1.0"), (1, False, False))

    def test_the_mac_has_no_cache_to_set_aside(self):
        (self.dir / "drop-cache.sh").unlink()
        self.assertEqual(self.gate("push", "refs/tags/app-v0.1.0"), (0, False, True))


class GuestSeedTests(unittest.TestCase):
    """Each Linux guest gets the gate at boot and runs it as its job-started hook."""

    def test_seed_writes_the_gate_and_bootstrap_installs_it(self):
        runner = load_runner()
        seed = runner["seed"]
        self.assertEqual(runner["JOB_GATE"], GATE)
        with tempfile.TemporaryDirectory() as tmp:
            paths = {key: Path(tmp) / key for key in ("cloud", "meta", "network", "seed", "jit")}
            runner["run"] = lambda *args, **options: None  # no xorriso here
            seed(paths, "2604", "registration")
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
        self.assertIn(f'REPO_SLUG = "{REPO}"', (RUNNER / "ci-runner.py").read_text())
        self.assertIn(f"repo={REPO}\n", GATE.read_text())
        # The gate finds drop-cache.sh beside itself, where the bootstrap writes it.
        self.assertIn("cat > /usr/local/lib/krnl-ci/drop-cache.sh <<'EOF'", bootstrap)

    def test_each_guest_gets_its_role_and_only_build_guests_a_cache(self):
        runner = load_runner()
        runner["run"] = lambda *args, **options: None
        with tempfile.TemporaryDirectory() as tmp:
            for name, role in (("2204", "build"), ("2404", "build"), ("2604", "build"), ("release", "release")):
                with self.subTest(guest=name):
                    paths = {key: Path(tmp) / key for key in ("cloud", "meta", "network", "seed", "jit")}
                    runner["seed"](paths, name, "registration")
                    files = paths["cloud"].read_text().split("  - path: ")
                    part = next(part for part in files if part.startswith("/usr/local/lib/krnl-ci/krnl-ci-role\n"))
                    content = part.split("content: ", 1)[1].split("\n", 1)[0]
                    self.assertEqual(base64.b64decode(content), f"{role}\n".encode())
                    self.assertEqual(runner["paths"](name)["cache"] is None, role == "release")
        self.assertIn('if [ "$role" = build ]; then\n  cache_disk', runner["BOOTSTRAP"])


if __name__ == "__main__":
    unittest.main()
