import runpy
import unittest
from pathlib import Path

policy = runpy.run_path(str(Path(__file__).with_name("check-runner-cost.py")))
validate = policy["validate"]
LINUX = "[self-hosted, linux, x64, krnl-2604]"
SAME_REPO = "github.event.pull_request.head.repo.full_name == github.repository"
GUARD = f"github.event_name != 'pull_request' || {SAME_REPO}"
FORK = "example: a pull request from a fork could reach a self-hosted or Boat runner; add `if: " + GUARD + "`"


def workflow(runner=LINUX, *, trigger="pull_request", extra=""):
    # Self-hosted and Boat jobs need the fork guard on pull requests; tests of other rules pass it by default.
    if (runner.startswith("[self-hosted") or runner == "boat") and "if:" not in extra:
        extra = f"    if: {GUARD}\n{extra}"
    return f"on: {trigger}\njobs:\n  example:\n    runs-on: {runner}\n{extra}"


def job(condition, runner=LINUX, trigger="pull_request"):
    return f"on: {trigger}\njobs:\n  example:\n    runs-on: {runner}\n" + (f"    if: {condition}\n" if condition else "")


def fork_checks(condition="github.event.pull_request.head.repo.full_name != github.repository",
                trigger="pull_request", timeout="45"):
    return (f"on: {trigger}\njobs:\n  checks:\n    runs-on: ubuntu-latest\n    if: {condition}\n"
            f"    timeout-minutes: {timeout}\n")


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

    def test_allows_hosted_linux_only_for_its_named_jobs(self):
        hosted = "on: pull_request_target\njobs:\n  cla:\n    runs-on: ubuntu-latest\n"
        self.assertEqual(validate("cla.yml", hosted), [])
        self.assertEqual(validate("cla.yml", hosted.replace("  cla:", "  build:")),
                         ["pull_request_target may only start the GitHub-hosted jobs listed for cla.yml",
                          "build: runs-on is outside the allowlist"])
        self.assertEqual(validate("hub-ci.yml", hosted), ["events outside the allowlist: pull_request_target",
                                                          "cla: runs-on is outside the allowlist"])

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


class ForkPullRequestTests(unittest.TestCase):
    def test_self_hosted_jobs_skip_pull_requests_from_forks(self):
        for condition in (
            GUARD,
            f"github.event_name == 'pull_request' && {SAME_REPO}",
            f"${{{{ ({GUARD}) && (needs.changes.outputs.app == 'true') }}}}",
            f"${{{{ !cancelled() && ({GUARD}) && (github.event_name == 'schedule' || needs.a.outputs.b == 'true') }}}}",
            f"github.event_name != 'pull_request' || ({SAME_REPO} && contains(github.event.pull_request.labels.*.name, 'x'))",
            "github.event_name == 'push' && !github.event.deleted && startsWith(github.ref, 'refs/tags/app-v')",
            "${{ !github.event.deleted && github.event_name != 'pull_request' }}",
            "${{ !github.event.deleted && ( (github.event_name == 'push' && startsWith(github.ref, 'refs/tags/app-v'))"
            " || github.event_name == 'workflow_dispatch' ) }}",
        ):
            with self.subTest(condition=condition):
                self.assertEqual(validate("pr.yml", job(condition)), [])

    def test_rejects_self_hosted_jobs_a_fork_can_reach(self):
        for condition in (
            "",
            "github.event_name == 'pull_request'",
            "needs.changes.outputs.app == 'true'",
            "always()",
            # Each of these is true for a fork's pull request despite naming the guard.
            f"({GUARD}) && x || github.event_name == 'pull_request'",
            f"{GUARD} || always()",
            f"${{{{ !({SAME_REPO}) }}}}",
            f"{SAME_REPO} || github.event_name == 'pull_request'",
            f"(github.event_name) != ('pull_request')",
            f"${{{{ '{SAME_REPO}' }}}}",  # a string, which is true
            "github.event_name != 'pull_request_target'",
            # Two templates joined make a non-empty string, which GitHub reads as true.
            "${{ github.event_name == 'push' && true }} ${{ true }}",
            f"${{{{ {GUARD} }}}} ${{{{ always() }}}}",
        ):
            with self.subTest(condition=condition):
                self.assertEqual(validate("pr.yml", job(condition)), [FORK])

    def test_guard_covers_boat_too(self):
        # Boat bills per VM second and has no runner-side gate, so the workflow guard is all there is.
        self.assertEqual(validate("hub-ci.yml", job("", "boat")), [FORK])
        self.assertEqual(validate("krnl-ci.yml", job("github.event_name != 'schedule'", "boat")), [FORK])
        self.assertEqual(validate("hub-ci.yml", job(f"({GUARD}) && (needs.changes.outputs.app == 'true')", "boat")), [])

    def test_guard_covers_the_mac_runner_too(self):
        self.assertIn(FORK, validate("pr.yml", job("", "[self-hosted, macOS, ARM64, krnl-mac]")))

    def test_guard_only_matters_for_pull_requests(self):
        for trigger in ("push", "workflow_dispatch", "[push, workflow_dispatch]"):
            with self.subTest(trigger=trigger):
                self.assertEqual(validate("pr.yml", job("", trigger=trigger)), [])
        self.assertEqual(validate("pr.yml", job("", trigger="[push, pull_request]")), [FORK])

    def test_rejects_events_that_run_fork_code_with_secrets(self):
        for event in ("pull_request_target", "workflow_run", "issue_comment"):
            with self.subTest(event=event):
                errors = validate("pr.yml", job(GUARD, trigger=f"[push, {event}]"))
                self.assertEqual(errors, [f"events outside the allowlist: {event}"])

    def test_only_the_cla_check_may_use_pull_request_target_and_comments(self):
        cla = "on:\n  pull_request_target:\n  issue_comment:\njobs:\n  cla:\n    runs-on: ubuntu-latest\n"
        self.assertEqual(validate("cla.yml", cla), [])
        self.assertEqual(validate("pr.yml", cla), ["events outside the allowlist: issue_comment, pull_request_target",
                                                   "cla: runs-on is outside the allowlist"])
        self.assertEqual(validate("cla.yml", cla.replace("issue_comment", "workflow_run")),
                         ["events outside the allowlist: workflow_run"])
        # A second job, or the CLA job on another runner, would run with a write token on a fork's event.
        guarded = f"  build:\n    if: {GUARD}\n    runs-on: [self-hosted, linux, x64, krnl-2604]\n"
        message = "issue_comment, pull_request_target may only start the GitHub-hosted jobs listed for cla.yml"
        self.assertIn(message, validate("cla.yml", cla + guarded))
        self.assertIn(message, validate("cla.yml", cla.replace("ubuntu-latest", "boat")))

    def test_fork_checks_run_only_for_forks_on_hosted_linux(self):
        self.assertEqual(validate("fork-pr.yml", fork_checks()), [])
        self.assertEqual(validate("other.yml", fork_checks()), ["checks: runs-on is outside the allowlist"])
        self.assertEqual(validate("fork-pr.yml", fork_checks(condition=SAME_REPO)),
                         ["checks: fork checks require `if: github.event.pull_request.head.repo.full_name != github.repository`"])
        self.assertEqual(validate("fork-pr.yml", fork_checks(trigger="[pull_request, push]")),
                         ["checks: fork checks run only for pull requests"])
        self.assertEqual(validate("fork-pr.yml", fork_checks(timeout="360")),
                         ["checks: fork checks require a timeout of 1 to 99 minutes"])

    def test_condition_parser_respects_quotes_and_parentheses(self):
        excludes = policy["excludes_fork_prs"]
        self.assertTrue(excludes(f"(({GUARD})) && (a || b)"))
        self.assertFalse(excludes("(a) == (b)"))
        self.assertFalse(excludes("contains(x, '||') || a"))
        with self.assertRaises(ValueError):
            excludes("(a")


if __name__ == "__main__":
    unittest.main()
