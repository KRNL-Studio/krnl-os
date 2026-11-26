import runpy
import unittest
from pathlib import Path

validate = runpy.run_path(str(Path(__file__).with_name("check-runner-cost.py")))["validate"]
LINUX = "[self-hosted, linux, x64, krnl-2604]"


def workflow(runner=LINUX, *, trigger="pull_request", extra=""):
    return f"on: {trigger}\njobs:\n  example:\n    runs-on: {runner}\n{extra}"


class RunnerCostTests(unittest.TestCase):
    def test_rejects_runner_outside_allowlist(self):
        for label in ("blacksmith-2vcpu-ubuntu-2604", "ubuntu-latest", "${{ inputs.runner }}"):
            with self.subTest(label=label):
                self.assertEqual(validate("pr.yml", workflow(label)), ["example: runs-on is outside the allowlist"])

    def test_rejects_unapproved_schedule(self):
        trigger = "\n  schedule:\n    - cron: '0 0 * * *'"
        self.assertEqual(validate("pr.yml", workflow(trigger=trigger)), ["schedule is outside the allowlist"])

    def test_rejects_hosted_desktop_without_opt_in(self):
        for label in ("macos-15", "windows-2025"):
            with self.subTest(label=label):
                self.assertEqual(validate("krnl-ci.yml", workflow(label, extra="    timeout-minutes: 60\n")),
                                 ["example: hosted Mac or Windows requires an approved tag or opt-in condition"])

    def test_rejects_opt_in_bypassed_by_plain_pr(self):
        extra = "    timeout-minutes: 60\n    if: github.event_name == 'workflow_dispatch' || github.event_name == 'pull_request'\n"
        self.assertTrue(validate("krnl-ci.yml", workflow("macos-15", extra=extra)))

    def test_rejects_dynamic_matrix_labels(self):
        extra = "    strategy:\n      matrix:\n        include:\n          - runner: ${{ inputs.runner }}\n"
        runner = "[self-hosted, linux, x64, '${{ matrix.runner }}']"
        self.assertTrue(validate("pr.yml", workflow(runner, extra=extra)))
        self.assertEqual(validate("pr.yml", workflow(runner, extra=extra.replace("${{ inputs.runner }}", "krnl-2204"))), [])

    def test_allows_known_linux_job_and_manual_windows(self):
        self.assertEqual(validate("pr.yml", workflow()), [])
        extra = "    timeout-minutes: 60\n    if: github.event_name == 'workflow_dispatch'\n"
        self.assertEqual(validate("krnl-ci.yml", workflow("windows-2025", extra=extra)), [])

    def test_allows_shared_linux_runner(self):
        self.assertEqual(validate("pr.yml", workflow(LINUX.replace("krnl-2604", "krnl-linux"))), [])

    def test_self_hosted_mac_requires_a_release_gate_and_timeout(self):
        runner = "[self-hosted, macOS, ARM64, krnl-mac]"
        gate = "github.event_name == 'push' && !github.event.deleted && startsWith(github.ref, 'refs/tags/app-v')"
        extra = f"    timeout-minutes: 60\n    if: {gate}\n"
        self.assertEqual(validate("krnl-release.yml", workflow(runner, extra=extra)), [])
        self.assertTrue(validate("krnl-ci.yml", workflow(runner, extra=extra)))
        self.assertTrue(validate("krnl-release.yml", workflow(runner, extra="    timeout-minutes: 60\n")))
        self.assertTrue(validate("krnl-release.yml", workflow(runner, extra=f"    if: {gate}\n")))


if __name__ == "__main__":
    unittest.main()
