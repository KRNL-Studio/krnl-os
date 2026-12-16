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


RELEASE = "[self-hosted, linux, x64, krnl-release]"
TAG = "github.event_name == 'push' && !github.event.deleted && startsWith(github.ref, 'refs/tags/app-v')"


def secret_job(runner=RELEASE, *, condition=TAG, environment="release", secret="secrets.TAURI_SIGNING_PRIVATE_KEY",
               trigger="[push, pull_request, workflow_dispatch]", extra=""):
    lines = [f"on: {trigger}", "jobs:", "  sign:", f"    runs-on: {runner}"]
    if condition:
        lines.append(f"    if: {condition}")
    if environment:
        lines.append(f"    environment: {environment}")
    lines += ["    steps:", "      - run: sign", "        env:", f"          KEY: ${{{{ {secret} }}}}"]
    return "\n".join(lines) + "\n" + extra


class ReleaseRunnerTests(unittest.TestCase):
    """Release secrets reach only the release runner, which no pull request or branch job can reach."""

    def test_the_release_jobs_as_they_are_pass(self):
        for secret in ("secrets.TAURI_SIGNING_PRIVATE_KEY", "secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
                       "secrets.KRNL_RELEASES_TOKEN"):
            with self.subTest(secret=secret):
                self.assertEqual(validate("krnl-release.yml", secret_job(secret=secret)), [])
        krnld = secret_job(condition=TAG.replace("app-v", "krnld-v"))
        self.assertEqual(validate("krnld-release.yml", krnld), [])
        # A release tag or a manual run on main, the gate decides which.
        for condition in (
            "${{ !github.event.deleted && ( (github.event_name == 'push' && startsWith(github.ref, 'refs/tags/app-v'))"
            " || github.event_name == 'workflow_dispatch' ) }}",
            f"${{{{ !cancelled() && {TAG} && needs.linux.result == 'success' }}}}",
        ):
            with self.subTest(condition=condition):
                self.assertEqual(validate("krnl-release.yml", secret_job(condition=condition)), [])

    def test_a_release_secret_off_the_release_runner_fails(self):
        for runner in ("[self-hosted, linux, x64, krnl-2404]", "[self-hosted, linux, x64, krnl-linux]",
                       "[self-hosted, macOS, ARM64, krnl-mac]", "boat", "ubuntu-latest"):
            with self.subTest(runner=runner):
                errors = validate("krnl-release.yml", secret_job(runner, condition=f"{TAG} && {GUARD}"))
                self.assertIn("sign: TAURI_SIGNING_PRIVATE_KEY may only reach the release runner: "
                              "runs-on: [self-hosted, linux, x64, krnl-release]", errors)

    def test_secret_names_are_matched_without_regard_to_case(self):
        errors = validate("krnl-release.yml", secret_job("[self-hosted, linux, x64, krnl-2404]",
                                                         secret="SECRETS.krnl_releases_token"))
        self.assertIn("sign: KRNL_RELEASES_TOKEN may only reach the release runner: "
                      "runs-on: [self-hosted, linux, x64, krnl-release]", errors)

    def test_each_release_secret_needs_its_environment(self):
        for environment in ("", "production", "'release '", "{name: other}"):
            with self.subTest(environment=environment):
                self.assertIn("sign: a job that names TAURI_SIGNING_PRIVATE_KEY needs `environment: release`",
                              validate("krnl-release.yml", secret_job(environment=environment)))
        self.assertIn("sign: a job that names TAURI_SIGNING_PRIVATE_KEY needs `environment: release`",
                      validate("krnl-release.yml", secret_job(environment="{name: release, url: x}")))
        mac = secret_job("[self-hosted, macOS, ARM64, krnl-mac]", secret="secrets.APPLE_CERTIFICATE",
                         extra="    timeout-minutes: 60\n")
        self.assertEqual(validate("krnl-release.yml", mac), [])
        self.assertIn("sign: a job that names APPLE_CERTIFICATE needs `environment: release`",
                      validate("krnl-release.yml", mac.replace("    environment: release\n", "")))
        self.assertIn("sign: APPLE_CERTIFICATE may only reach the Mac release runner",
                      validate("krnl-release.yml", secret_job(secret="secrets.APPLE_CERTIFICATE")))
        fly = (f"on: workflow_dispatch\njobs:\n  publish:\n    runs-on: {LINUX}\n    environment: krnl-cloud-core\n"
               "    steps:\n      - run: x\n        env:\n          T: ${{ secrets.FLY_API_TOKEN }}\n")
        self.assertEqual(validate("krnl-cloud-core-publish.yml", fly), [])
        self.assertEqual(validate("krnl-cloud-core-publish.yml", fly.replace("krnl-cloud-core\n", "release\n")),
                         ["publish: a job that names FLY_API_TOKEN needs `environment: krnl-cloud-core`"])

    def test_secrets_must_be_named(self):
        named = ("sign: name each secret as secrets.NAME, not secrets[...], toJSON(secrets) "
                 "or `secrets: inherit`")
        for secret in ("secrets[format('TAURI_{0}', 'SIGNING_PRIVATE_KEY')]", "toJSON(secrets)", "toJson( secrets )",
                       "secrets", "SECRETS ['KRNL_RELEASES_TOKEN']"):
            with self.subTest(secret=secret):
                self.assertIn(named, validate("krnl-release.yml", secret_job(secret=secret)))
        condition = f"{TAG} && contains(toJSON(secrets), 'x')"
        self.assertIn(named, validate("krnl-release.yml", secret_job(condition=condition)))
        inherit = secret_job().replace("    steps:\n", "    secrets: inherit\n    steps:\n")
        self.assertIn(named, validate("krnl-release.yml", inherit))

    def test_a_quoted_closing_brace_does_not_end_the_expression(self):
        named = ("sign: name each secret as secrets.NAME, not secrets[...], toJSON(secrets) "
                 "or `secrets: inherit`")
        for value in ("'}}' && secrets['TAURI_SIGNING_PRIVATE_KEY']", "'}}' && toJSON(secrets)",
                      "'it''s }}' && secrets['X']", "toJSON(secrets"):
            with self.subTest(value=value):
                text = secret_job(LINUX, condition=GUARD, environment=None, secret="github.sha").replace(
                    "${{ github.sha }}", "\"${{ " + value + " }}\"")
                self.assertIn(named, validate("krnl-release.yml", text))
        top = "env:\n  K: \"${{ '}}' && toJSON(secrets) }}\"\n" + job(GUARD)
        self.assertIn("a release secret is named outside a job, where every job would get it", validate("pr.yml", top))

    def test_space_inside_a_secret_name_still_names_it(self):
        plain = "KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}"
        for written in ("KEY: |-\n            ${{ secrets\n            .TAURI_SIGNING_PRIVATE_KEY }}",
                        'KEY: "${{ secrets\\t.TAURI_SIGNING_PRIVATE_KEY }}"',
                        "KEY: ${{ secrets . TAURI_SIGNING_PRIVATE_KEY }}"):
            with self.subTest(written=written):
                text = secret_job(LINUX, condition=GUARD, environment=None).replace(plain, written)
                self.assertNotIn(plain, text)
                self.assertIn("sign: a job that names TAURI_SIGNING_PRIVATE_KEY needs `environment: release`",
                              validate("krnl-release.yml", text))

    def test_other_names_that_hold_the_word_secrets_are_not_the_secrets_context(self):
        for value in ("steps.secrets-check.outputs.ok", "contains(github.event.head_commit.message, 'secrets')"):
            with self.subTest(value=value):
                text = secret_job(condition=f"{TAG} && {value}", secret="secrets.KRNL_RELEASES_TOKEN")
                self.assertEqual(validate("krnl-release.yml", text), [])

    def test_the_environment_is_a_plain_name(self):
        text = secret_job(environment="{name: release, deployment: false}")
        self.assertIn("sign: a job that names TAURI_SIGNING_PRIVATE_KEY needs `environment: release`",
                      validate("krnl-release.yml", text))

    def test_names_that_start_like_a_release_secret_follow_its_rules(self):
        text = secret_job(LINUX, condition=GUARD, secret="secrets.KRNL_RELEASES_TOKEN_OLD")
        self.assertIn("sign: KRNL_RELEASES_TOKEN_OLD may only reach the release runner: "
                      "runs-on: [self-hosted, linux, x64, krnl-release]", validate("krnl-release.yml", text))

    def test_plain_text_about_secrets_is_not_an_expression(self):
        text = secret_job().replace("      - run: sign\n",
                                    "      - run: echo \"no key (in this repository's secrets)\"\n")
        self.assertEqual(validate("krnl-release.yml", text), [])

    def test_no_release_secret_outside_a_job(self):
        text = "env:\n  KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}\n" + job(GUARD)
        self.assertIn("a release secret is named outside a job, where every job would get it", validate("pr.yml", text))

    def test_the_release_runner_takes_only_the_release_workflows(self):
        for filename in ("krnl-ci.yml", "krnl-smoke.yml", "krnl-cloud-core-publish.yml", "probe.yml"):
            with self.subTest(filename=filename):
                self.assertIn("sign: krnl-release takes only the release workflows' jobs",
                              validate(filename, secret_job()))

    def test_no_pull_request_can_start_a_job_on_the_release_runner(self):
        message = ("sign: a pull request could start a job on krnl-release; "
                   "its `if:` must be false for every pull request")
        for condition in ("", GUARD, SAME_REPO, "always()", "!github.event.deleted",
                          f"github.event_name == 'pull_request' && {SAME_REPO}",
                          f"{TAG} || github.event_name == 'pull_request'",
                          "${{ github.event_name == 'push' }} ${{ true }}"):
            with self.subTest(condition=condition):
                self.assertIn(message, validate("krnl-release.yml", secret_job(condition=condition)))
        # Even in a workflow that pull requests do not start today: one may tomorrow.
        self.assertIn(message, validate("krnl-release.yml", secret_job(condition="", trigger="push")))

    def test_the_release_runner_is_never_in_a_matrix(self):
        extra = "    strategy:\n      matrix:\n        include:\n          - runner: krnl-release\n"
        text = workflow("[self-hosted, linux, x64, '${{ matrix.runner }}']", trigger="push", extra=extra)
        self.assertEqual(validate("krnl-release.yml", text), ["example: runner matrix has a label outside the allowlist"])

    def test_the_release_runner_has_no_docker_either(self):
        self.assertIn("sign: the isolated runner has no Docker socket",
                      validate("krnl-release.yml", secret_job(extra="    container: ubuntu:24.04\n")))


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
            "(github.event_name) != ('pull_request')",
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
