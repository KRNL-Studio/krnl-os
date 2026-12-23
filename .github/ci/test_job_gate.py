import base64
import json
import os
import runpy
import shlex
import shutil
import signal
import subprocess
import tempfile
import unittest
from pathlib import Path

RUNNER = Path(__file__).resolve().with_name("runner")
GATE = RUNNER / "job-gate.sh"
REPO = "KRNL-Studio/krnl-os"
BASH = shutil.which("bash")


class Gate:
    """Runs the gate as the runner does: as the child of a process named Runner.Worker.

    The fake worker runs the gate and then records its exit code. A refusal must kill the worker before
    it gets there, as it must kill the real one before it starts the job's next step. Every run is in
    its own session, and `sudo`, `uname` and `logger` are fakes first on PATH, so a gate that cannot
    find its worker can never reach the runner of the job running these tests, switch its machine off
    or write to its system log."""

    def __init__(self, testcase):
        self.dir = Path(tempfile.mkdtemp())
        testcase.addCleanup(shutil.rmtree, self.dir)
        shutil.copy(GATE, self.dir / "job-gate.sh")
        self.started = self.dir / "started"
        # Stands in for the image's job-start.sh, which the gate runs once it lets the job through.
        (self.dir / "job-start.sh").write_text(f"#!/usr/bin/env bash\ntouch '{self.started}'\n")
        (self.dir / "job-start.sh").chmod(0o755)
        self.bin = self.dir / "bin"
        self.bin.mkdir()
        self.sudo = self.dir / "sudo.log"
        self.fake("sudo", f"printf '%s\\n' \"$*\" >> '{self.sudo}'")
        self.logged = self.dir / "logger.log"
        self.fake("logger", f"printf '%s\\n' \"$*\" >> '{self.logged}'")
        # What the fake worker itself wrote to stderr, as the runner's listener would read it.
        self.worker_err = self.dir / "worker.err"
        self.system("Linux")
        # A process that the kernel names Runner.Worker: the name is the path it was started by.
        (self.dir / "Runner.Worker").symlink_to(BASH)
        # If the system named it otherwise, a gate would walk past it, up to whatever runs these tests.
        name = subprocess.run([str(self.dir / "Runner.Worker"), "-c", 'ps -o comm= -p $$; true'],
                              capture_output=True, text=True).stdout.strip()
        if name.rsplit("/", 1)[-1] != "Runner.Worker":
            testcase.skipTest(f"this system names the fake worker {name!r}")

    def fake(self, name, body):
        (self.bin / name).write_text(f"#!/bin/sh\n{body}\n")
        (self.bin / name).chmod(0o755)

    def system(self, name):
        self.fake("uname", f"echo {name}")

    def env(self, event, repository=REPO, path=None):
        return {"PATH": f"{self.bin}:{os.environ['PATH']}", "GITHUB_EVENT_NAME": event,
                "GITHUB_EVENT_PATH": str(path or self.dir / "event.json"), "GITHUB_REPOSITORY": repository}

    def payload(self, payload):
        (self.dir / "event.json").write_text(json.dumps(payload))

    def run(self, env, *, between=()):
        """The gate's exit code (None once its worker was killed), its stderr, whether job-start.sh ran,
        and whether the worker was stopped. `between` puts other processes between the worker and the
        gate; the last of them records the gate's exit code."""
        for path in (self.started, self.logged, self.worker_err):
            path.unlink(missing_ok=True)
        code = self.dir / "code"
        code.unlink(missing_ok=True)
        # The gate's stderr goes to the pipe this reads, apart from the worker's own stderr.
        gate = f"{BASH} {self.dir / 'job-gate.sh'} 2>&1 >/dev/null; echo $? > {code}"
        for name in between:
            # An inner process records the gate's own code even when the worker above it is killed.
            gate = f"{shutil.which(name)} -c {shlex.quote(gate + '; true')}"
        with self.worker_err.open("w") as worker_err:
            worker = subprocess.Popen([str(self.dir / "Runner.Worker"), "-c", f"{gate}; true"], env=env,
                                      start_new_session=True, stdout=subprocess.PIPE, stderr=worker_err, text=True)
        with worker.stdout:
            error = worker.stdout.read()
        worker.wait()
        stopped = worker.returncode == -signal.SIGKILL
        result = int(code.read_text()) if code.exists() else None
        return result, error, self.started.exists(), stopped

    def sudo_calls(self):
        return self.sudo.read_text().splitlines() if self.sudo.exists() else []

    def logger_calls(self):
        return self.logged.read_text().splitlines() if self.logged.exists() else []


class JobGateTests(unittest.TestCase):
    """The self-hosted runners' job-started hook refuses a pull request from a fork, and a refusal
    ends the job before any of its steps can run."""

    def setUp(self):
        self.g = Gate(self)
        self.dir = self.g.dir
        self.started = self.g.started

    def gate(self, event, *, head=REPO, repository=REPO, payload=None):
        if payload is None:
            payload = {"pull_request": {"head": {"repo": {"full_name": head} if head else None}}}
        self.g.payload(payload)
        code, error, started, stopped = self.g.run(self.g.env(event, repository))
        if stopped:
            # A refused job: the gate never let the job start, and nothing else was needed to stop it.
            self.assertEqual((code, started, self.g.sudo_calls()), (None, False, []))
            self.assertIn("Stopping the job.", error)
            self.assertNotIn("COULD NOT STOP", error)
            # The reason outlives the worker: in the system log, and on Linux with the listener.
            reason = error.strip().splitlines()[0]
            self.assertEqual(self.g.logger_calls(), [f"-t krnl-ci {reason}"])
            if Path("/proc/self/fd/2").exists():
                self.assertEqual(self.g.worker_err.read_text(), reason + "\n")
            return 1, error, started
        # Let through: the worker was left alone and went on to record the gate's code. A gate that
        # failed without stopping the job would let the job's `if: always()` steps run.
        self.assertEqual(code, 0, f"the gate failed but left the job running: {error}")
        self.assertEqual((self.g.logger_calls(), self.g.worker_err.read_text()), ([], ""))
        return code, error, started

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
        code, error, started, stopped = self.g.run(self.g.env("push", path=self.dir / "missing.json"))
        self.assertEqual((code, started, stopped), (None, False, True))
        self.assertIn("cannot read the event", error)

    def test_refuses_another_repository(self):
        self.assertEqual(self.gate("push", repository="someone/krnl-os")[::2], (1, False))

    def test_refuses_when_the_event_cannot_be_read(self):
        code, _, started, stopped = self.g.run(self.g.env("pull_request", path=self.dir / "missing.json"))
        self.assertEqual((code, started, stopped), (None, False, True))

    def test_refuses_when_a_variable_it_needs_is_missing(self):
        # A failure before any decision is a refusal too, not a failed hook that lets the job go on.
        env = self.g.env("push")
        del env["GITHUB_EVENT_PATH"]
        code, error, started, stopped = self.g.run(env)
        self.assertEqual((code, started, stopped), (None, False, True))

    def test_without_job_start_the_gate_alone_decides(self):
        # The Mac runner has no job-start.sh beside the gate.
        (self.dir / "job-start.sh").unlink()
        self.assertEqual(self.gate("push")[0], 0)
        self.assertEqual(self.gate("pull_request", head="someone/krnl-os")[0], 1)


class StopTests(unittest.TestCase):
    """How a refusal ends the job."""

    def setUp(self):
        self.g = Gate(self)
        self.g.payload({"pull_request": {"head": {"repo": {"full_name": "someone/krnl-os"}}}})

    def test_finds_the_worker_above_other_processes_and_exits_refused(self):
        code, error, started, stopped = self.g.run(self.g.env("pull_request"), between=("bash",))
        self.assertEqual((code, started, stopped), (1, False, True))
        self.assertEqual(self.g.sudo_calls(), [])
        self.assertIn("refusing a pull request from someone/krnl-os", error)

    def test_a_cancel_cannot_end_the_gate_before_it_stops_the_job(self):
        # The runner cancels a hook with SIGINT, then SIGTERM. Both arrive before the gate decides here.
        self.g.fake("python3", 'kill -INT "$PPID"; kill -TERM "$PPID"; exec python3 "$@"'.replace(
            "exec python3", f"exec {shutil.which('python3')}"))
        code, error, started, stopped = self.g.run(self.g.env("pull_request"))
        self.assertEqual((code, started, stopped), (None, False, True))
        self.assertIn("refusing a pull request from someone/krnl-os", error)

    def test_an_admitted_job_can_still_be_cancelled_while_it_waits_for_a_slot(self):
        # job-start.sh waits for a build slot. A cancel must reach it: the gate restores the signals.
        (self.g.dir / "job-start.sh").write_text(
            f"#!/usr/bin/env bash\ntrap 'echo cancelled > {self.g.dir}/cancelled; exit 1' INT\n"
            f"touch '{self.g.started}'\nkill -INT $$\nsleep 5\n")
        self.g.payload({"ref": "refs/heads/main"})
        code, _, started, stopped = self.g.run(self.g.env("push"))
        self.assertEqual((code, started, stopped), (1, True, False))
        self.assertTrue((self.g.dir / "cancelled").exists())

    def run_alone(self):
        """Runs the gate with no Runner.Worker above it. Its parent exits first, so it is adopted by init
        and its walk up the parents can never reach the runner of the job running these tests. The gate
        starts only once it has been adopted."""
        self.g.started.unlink(missing_ok=True)
        adopted = (f'while [ "$(ps -o ppid= -p $$ | tr -d " ")" = "$1" ]; do sleep 0.01; done; '
                   f"exec {BASH} {self.g.dir / 'job-gate.sh'}")
        launcher = f"{BASH} -c {shlex.quote(adopted)} gate $$ & exit 0"
        result = subprocess.run([BASH, "-c", launcher], env=self.g.env("pull_request"), start_new_session=True,
                                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
        return result.stderr

    def test_without_a_worker_a_linux_guest_switches_itself_off(self):
        error = self.run_alone()
        self.assertIn("COULD NOT STOP THIS JOB", error)
        self.assertEqual(self.g.sudo_calls(), ["-n systemctl poweroff --force --force"])
        self.assertFalse(self.g.started.exists())

    def test_without_a_worker_elsewhere_the_gate_ends_its_process_group(self):
        self.g.system("Darwin")
        # A process in the gate's group that must not outlive it.
        self.g.fake("python3", f"sleep 30 >/dev/null 2>&1 & echo $! > {self.g.dir}/sibling; exec {shutil.which('python3')} \"$@\"")
        error = self.run_alone()
        self.assertIn("COULD NOT STOP THIS JOB", error)
        self.assertEqual(self.g.sudo_calls(), [])
        sibling = (self.g.dir / "sibling").read_text().strip()
        # Killed: gone, or ended and not yet reaped by init.
        state = subprocess.run(["ps", "-o", "stat=", "-p", sibling], capture_output=True, text=True).stdout.strip()
        self.assertIn(state[:1], ("", "Z"))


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
        # The script the gate runs next comes the same way, so a change to it needs no new image.
        start = next(part for part in files if part.startswith("/usr/local/lib/krnl-ci/job-start.sh\n"))
        self.assertIn("permissions: '0755'", start)
        content = start.split("content: ", 1)[1].split("\n", 1)[0]
        self.assertEqual(base64.b64decode(content), (RUNNER / "job-start.sh").read_bytes())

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
