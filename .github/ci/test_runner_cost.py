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

    def test_allows_boat_only_in_its_pull_request_workflows(self):
        for filename in ("hub-ci.yml", "krnl-ci.yml", "krnl-smoke.yml", "repo-policy.yml", "side-by-side.yml"):
            with self.subTest(filename=filename):
                self.assertEqual(validate(filename, workflow("boat")), [])
        for filename in ("krnl-release.yml", "krnld-release.yml", "backup.yml", "uptime.yml", "pr.yml"):
            with self.subTest(filename=filename):
                self.assertEqual(validate(filename, workflow("boat")), ["example: runs-on is outside the allowlist"])

    def test_rejects_boat_as_a_list_a_larger_size_or_with_options(self):
        for runner in ("[boat]", "[boat, linux]", "[self-hosted, boat]", "[self-hosted, linux, x64, boat]",
                       "boat-large", "boat-xlarge", "boat-small", "boat/debug", "boat-large/from=ci-base",
                       "Boat", "' boat'", "${{ inputs.runner }}"):
            with self.subTest(runner=runner):
                self.assertTrue(validate("krnl-ci.yml", workflow(runner)))

    def test_rejects_boat_through_a_matrix(self):
        extra = "    strategy:\n      matrix:\n        include:\n          - runner: boat\n"
        self.assertTrue(validate("krnl-ci.yml", workflow("${{ matrix.runner }}", extra=extra)))
        self.assertTrue(validate("krnl-ci.yml", workflow("[self-hosted, linux, x64, '${{ matrix.runner }}']", extra=extra)))

    def test_self_hosted_linux_keeps_the_no_docker_rule(self):
        for key in ("services:\n      db:\n        image: postgres", "container: ubuntu:24.04"):
            with self.subTest(key=key):
                self.assertEqual(validate("krnl-ci.yml", workflow(extra=f"    {key}\n")),
                                 ["example: the isolated runner has no Docker socket"])

    def test_self_hosted_mac_requires_a_release_gate_and_timeout(self):
        runner = "[self-hosted, macOS, ARM64, krnl-mac]"
        gate = "github.event_name == 'push' && !github.event.deleted && startsWith(github.ref, 'refs/tags/app-v')"
        extra = f"    timeout-minutes: 60\n    if: {gate}\n"
        self.assertEqual(validate("krnl-release.yml", workflow(runner, extra=extra)), [])
        self.assertTrue(validate("krnl-ci.yml", workflow(runner, extra=extra)))
        self.assertTrue(validate("krnl-release.yml", workflow(runner, extra="    timeout-minutes: 60\n")))
        self.assertTrue(validate("krnl-release.yml", workflow(runner, extra=f"    if: {gate}\n")))

    def test_hosted_windows_in_a_release_only_on_a_tag_or_a_manual_run(self):
        release = ("!github.event.deleted && ( (github.event_name == 'push' && startsWith(github.ref, 'refs/tags/app-v'))"
                   " || github.event_name == 'workflow_dispatch' )")
        extra = f"    timeout-minutes: 120\n    if: ${{{{ {release} }}}}\n"
        self.assertEqual(validate("krnl-release.yml", workflow("windows-2025", extra=extra)), [])
        # Not in another workflow, and not on every push.
        self.assertTrue(validate("krnl-ci.yml", workflow("windows-2025", extra=extra)))
        plain = extra.replace("'refs/tags/app-v'))", "'refs/'))")
        self.assertTrue(validate("krnl-release.yml", workflow("windows-2025", extra=plain)))
        self.assertTrue(validate("krnl-release.yml", workflow("windows-2025", extra=extra.replace("120", "180"))))


if __name__ == "__main__":
    unittest.main()
