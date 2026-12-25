import runpy
import unittest
from pathlib import Path

policy = runpy.run_path(str(Path(__file__).with_name("check-runner-cost.py")))
validate = policy["validate"]
LINUX = "[self-hosted, linux, x64, krnl-2604]"
SAME_REPO = "github.event.pull_request.head.repo.full_name == github.repository"
GUARD = f"github.event_name != 'pull_request' || {SAME_REPO}"
FORK = "example: a pull request from a fork could reach a self-hosted runner; add `if: " + GUARD + "`"


def workflow(runner=LINUX, *, trigger="pull_request", extra=""):
    # Self-hosted jobs need the fork guard on pull requests; tests of other rules pass it by default.
    if runner.startswith("[self-hosted") and "if:" not in extra:
        extra = f"    if: {GUARD}\n{extra}"
    return f"on: {trigger}\njobs:\n  example:\n    runs-on: {runner}\n{extra}"


def job(condition, runner=LINUX, trigger="pull_request"):
    return f"on: {trigger}\njobs:\n  example:\n    runs-on: {runner}\n" + (f"    if: {condition}\n" if condition else "")


class RunnerCostTests(unittest.TestCase):
    def test_rejects_runner_outside_allowlist(self):
        for label in ("blacksmith-2vcpu-ubuntu-2604", "ubuntu-latest", "${{ inputs.runner }}"):
            with self.subTest(label=label):
                self.assertEqual(validate("pr.yml", workflow(label)), ["example: runs-on is outside the allowlist"])

    def test_rejects_unapproved_schedule(self):
        trigger = "\n  schedule:\n    - cron: '0 0 * * *'"
        self.assertEqual(validate("pr.yml", workflow(trigger=trigger)), ["schedule is outside the allowlist"])

    def test_rejects_hosted_desktop_without_a_condition(self):
        for label in ("macos-15", "windows-2025"):
            with self.subTest(label=label):
                self.assertEqual(validate("krnl-ci.yml", workflow(label, extra="    timeout-minutes: 60\n")),
                                 ["example: hosted Mac or Windows must not run for a label or on a schedule"])

    def test_rejects_hosted_desktop_that_runs_again_for_a_label(self):
        extra = "    timeout-minutes: 60\n    if: github.event_name == 'workflow_dispatch' || github.event_name == 'pull_request'\n"
        self.assertTrue(validate("krnl-ci.yml", workflow("macos-15", extra=extra)))

    def test_rejects_unlisted_hosted_desktop_jobs_outside_ci(self):
        tag = "github.event_name == 'push' && !github.event.deleted && startsWith(github.ref, 'refs/tags/app-v')"
        for filename, condition in (("krnl-release.yml", tag), ("krnl-release.yml", "github.event_name == 'workflow_dispatch'"),
                                    ("krnld-release.yml", "github.event_name == 'workflow_dispatch'"),
                                    ("pr.yml", "github.event_name == 'workflow_dispatch'")):
            for label in ("macos-15", "windows-2025"):
                with self.subTest(filename=filename, condition=condition, label=label):
                    extra = f"    timeout-minutes: 60\n    if: {condition}\n"
                    self.assertEqual(validate(filename, workflow(label, trigger="push", extra=extra)),
                                     ["example: hosted Mac or Windows is outside the allowlist"])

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

    def test_the_release_build_runner_takes_only_release_builds_and_no_pull_request(self):
        runner = LINUX.replace("krnl-2604", "krnl-build")
        release = "    if: github.event_name != 'pull_request'\n"
        for filename in ("krnl-release.yml", "krnld-release.yml"):
            self.assertEqual(validate(filename, workflow(runner, extra=release)), [])
        for filename in ("krnl-ci.yml", "hub-ci.yml", "pr.yml"):
            self.assertTrue(validate(filename, workflow(runner, extra=release)), filename)
        for condition in ("", f"    if: {GUARD}\n", f"    if: github.event_name == 'pull_request' && {SAME_REPO}\n"):
            with self.subTest(condition=condition):
                self.assertTrue(validate("krnl-release.yml", workflow(runner, extra=condition)))
        # Nor through a matrix, whose jobs have no such check.
        extra = "    strategy: {matrix: {include: [{runner: krnl-build}]}}\n"
        self.assertTrue(validate("krnl-release.yml", workflow("[self-hosted, linux, x64, '${{ matrix.runner }}']", extra=extra)))

    def test_allows_hosted_ubuntu_only_in_the_ci_workflows(self):
        for filename in ("hub-ci.yml", "krnl-ci.yml", "krnl-mac.yml", "krnl-mac-again.yml", "krnl-smoke.yml", "repo-policy.yml"):
            with self.subTest(filename=filename):
                self.assertEqual(validate(filename, workflow("ubuntu-24.04")), [])
        for filename in ("krnl-release.yml", "krnld-release.yml", "uptime.yml", "pr.yml"):
            with self.subTest(filename=filename):
                self.assertEqual(validate(filename, workflow("ubuntu-24.04")), ["example: runs-on is outside the allowlist"])
        # Only the pinned x64 label: a larger runner bills even for a public repository, and the Arm
        # and floating labels are not what the jobs were checked on.
        for label in ("ubuntu-24.04-arm", "ubuntu-24.04-16core", "[ubuntu-24.04]", "ubuntu-latest"):
            with self.subTest(label=label):
                self.assertTrue(validate("hub-ci.yml", workflow(label)))

    def test_only_the_named_pr_checks_may_use_hosted_ubuntu_in_these_workflows(self):
        for filename, name in (("windows-ci.yml", "windows-pr"), ("krnl-cloud-image.yml", "image-pr"),
                               ("krnl-release.yml", "ui-pr"), ("krnl-release.yml", "linux-pr"),
                               ("krnl-release.yml", "update-linux-pr")):
            with self.subTest(filename=filename):
                condition = f"github.event_name == 'pull_request' && {SAME_REPO}"
                text = job(condition, "ubuntu-24.04").replace("example:", f"{name}:")
                self.assertEqual(validate(filename, text), [])
                for change in (text.replace(name, "another"), text.replace(condition, "true"),
                               text.replace(condition, "github.event_name == 'pull_request'"),
                               text.replace("ubuntu-24.04", "ubuntu-latest"),
                               text.replace("ubuntu-24.04", "ubuntu-24.04-16core"),
                               text.replace("ubuntu-24.04", "macos-15")):
                    self.assertTrue(validate(filename, change))
                self.assertTrue(validate("krnld-release.yml", text))

    def test_only_the_cloud_image_check_may_use_hosted_ubuntu_on_main(self):
        condition = "github.event_name != 'pull_request'"
        text = job(condition, "ubuntu-24.04", trigger="push").replace("example:", "image:")
        self.assertEqual(validate("krnl-cloud-image.yml", text), [])
        for change in (text.replace("image:", "another:"), text.replace(condition, "true"),
                       text.replace("ubuntu-24.04", "ubuntu-latest"),
                       text.replace("ubuntu-24.04", "ubuntu-24.04-16core")):
            self.assertTrue(validate("krnl-cloud-image.yml", change))
        for filename in ("krnl-server-image.yml", "krnl-cloud-core-publish.yml", "krnl-release.yml"):
            self.assertTrue(validate(filename, text))

    def test_hosted_mac_and_windows_run_on_every_pull_request_but_not_for_a_label(self):
        condition = ("github.event_name == 'workflow_dispatch' || github.event_name == 'push' || "
                     "(github.event_name == 'pull_request' && github.event.action != 'labeled')")
        for filename in ("krnl-ci.yml", "krnl-mac.yml"):
            for label in ("macos-15", "windows-2025"):
                with self.subTest(filename=filename, label=label):
                    extra = f"    timeout-minutes: 60\n    if: {condition}\n"
                    self.assertEqual(validate(filename, workflow(label, extra=extra)), [])
                    extra = f"    timeout-minutes: 600\n    if: {condition}\n"
                    self.assertTrue(validate(filename, workflow(label, extra=extra)))

    def test_boat_is_no_longer_a_ci_runner(self):
        for filename in ("hub-ci.yml", "krnl-ci.yml", "krnl-smoke.yml", "repo-policy.yml", "pr.yml"):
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
        for runner in ("boat", "[boat]", "[boat, linux]", "[self-hosted, boat]", "[self-hosted, linux, x64, boat]",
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

    def test_the_release_mac_may_be_kept_to_a_tag_or_a_rehearsal_of_main(self):
        # Narrower than a rehearsal of any branch, for a job that is given the signing certificate.
        gate = ("!github.event.deleted && ( (github.event_name == 'push' && startsWith(github.ref, 'refs/tags/krnld-v'))"
                " || (github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main') )")
        template = workflow("[self-hosted, macOS, ARM64, krnl-mac]", trigger="[push, workflow_dispatch, pull_request]",
                            extra=f"    timeout-minutes: 60\n    if: ${{{{ {gate} }}}}\n")
        self.assertEqual(validate("krnld-release.yml", template), [])
        self.assertTrue(validate("krnl-ci.yml", template))
        for original, replacement in (("workflow_dispatch' &&", "pull_request' &&"), ("refs/tags/krnld-v", "refs/"),
                                      ("refs/heads/main", "refs/heads/"), ("&& github.ref ==", "|| github.ref ==")):
            self.assertTrue(validate("krnld-release.yml", template.replace(original, replacement)), original)

    def test_only_the_two_opted_in_windows_release_jobs_may_use_hosted_windows(self):
        switch = "needs.ui.outputs.windows == 'true' && "
        gate = ("!github.event.deleted && ( (github.event_name == 'push' && startsWith(github.ref, 'refs/tags/app-v'))"
                " || github.event_name == 'workflow_dispatch' )")
        for name, limit in (("windows", 120), ("open-windows", 30)):
            with self.subTest(name=name):
                extra = f"    needs: ui\n    timeout-minutes: {limit}\n    if: ${{{{ {switch}{gate} }}}}\n"
                template = workflow("windows-2025", trigger="[push, workflow_dispatch, pull_request]", extra=extra)
                self.assertTrue(validate("krnl-release.yml", template))
                job = template.replace("example:", f"{name}:")
                self.assertEqual(validate("krnl-release.yml", job), [])
                for filename in ("krnld-release.yml", "krnl-ci.yml", "other.yml"):
                    self.assertTrue(validate(filename, job))
                for original, replacement in ((switch, ""), ("needs.ui.outputs.windows", "vars.KRNL_WINDOWS_RELEASE"),
                                              ("refs/tags/app-v", "refs/"), ("workflow_dispatch", "pull_request"),
                                              (f"minutes: {limit}", f"minutes: {limit + 1}")):
                    self.assertTrue(validate("krnl-release.yml", job.replace(original, replacement)), original)

    def test_windows_release_jobs_refuse_runner_substitutions(self):
        for name in ("windows", "open-windows"):
            for runner in (LINUX, "macos-15", "windows-2025-16core"):
                with self.subTest(name=name, runner=runner):
                    template = workflow(runner, trigger="workflow_dispatch").replace("example:", f"{name}:")
                    self.assertEqual(validate("krnl-release.yml", template), [f"{name}: requires windows-2025"])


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

    def test_hosted_ci_runs_a_forks_pull_request(self):
        # GitHub's runners give a fork's pull request no secrets and a read-only token, so no guard.
        self.assertEqual(validate("hub-ci.yml", job("", "ubuntu-24.04")), [])
        self.assertEqual(validate("krnl-ci.yml", job("github.event_name != 'schedule'", "ubuntu-24.04")), [])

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

    def test_condition_parser_respects_quotes_and_parentheses(self):
        excludes = policy["excludes_fork_prs"]
        self.assertTrue(excludes(f"(({GUARD})) && (a || b)"))
        self.assertFalse(excludes("(a) == (b)"))
        self.assertFalse(excludes("contains(x, '||') || a"))
        with self.assertRaises(ValueError):
            excludes("(a")


if __name__ == "__main__":
    unittest.main()
