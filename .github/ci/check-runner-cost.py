#!/usr/bin/env python3
"""Fail closed when a workflow can use a runner outside the CI cost policy."""

import re
import sys
from pathlib import Path

import yaml

LINUX_LABELS = {"krnl-2204", "krnl-2404", "krnl-2604", "krnl-linux"}
# The release's Linux builds run on a faster machine of ours, started by hand for each release
# (build-runner/start.sh). Nothing else may wait for it, and no pull request may reach it.
RELEASE_BUILD = "krnl-build"
# GitHub-hosted runners are free for a public repository's standard runners. These named jobs use
# ubuntu-latest.
HOSTED_LINUX = {"uptime.yml": {"uptime"}, "cla.yml": {"cla"}}
# The pull request and scheduled CI runs on GitHub's standard Ubuntu 24.04 runner (4 vCPU, 16 GB),
# pinned so an image change is a pull request of its own. Never a larger runner, which bills, and
# never in a release workflow. Boat is no longer used for CI.
HOSTED_CI = "ubuntu-24.04"
HOSTED_CI_WORKFLOWS = {"hub-ci.yml", "krnl-ci.yml", "krnl-mac.yml", "krnl-mac-again.yml", "krnl-smoke.yml", "repo-policy.yml"}
# These run only for a pull request, with no secrets. A job that builds or signs a release is never here.
HOSTED_PR = {("windows-ci.yml", "windows-pr"), ("krnl-cloud-image.yml", "image-pr"),
             ("krnl-release.yml", "ui-pr"), ("krnl-release.yml", "linux-pr"), ("krnl-release.yml", "update-linux-pr")}
# The same cloud image check on main and by hand. It has no secrets and publishes nothing.
HOSTED_MAIN = {("krnl-cloud-image.yml", "image")}
HOSTED_DESKTOP = {"macos-15", "macos-15-intel", "windows-2025"}
# Only these release jobs may use windows-2025, for at most this many minutes.
WINDOWS_RELEASE_LIMITS = {
    ("krnl-release.yml", "windows"): 120,
    ("krnl-release.yml", "open-windows"): 30,
}
SCHEDULES = {
    "hub-ci.yml": {"47 18 * * *"},
    "krnl-ci.yml": {"23 19 * * *"},
    "krnl-smoke.yml": {"0 21 * * *"},
    "uptime.yml": {"4-59/10 * * * *"},
}
RELEASE_TAGS = {"krnl-release.yml": "app-v", "krnld-release.yml": "krnld-v"}
MATRIX_RUNNER = "${{ matrix.runner }}"
DISPATCH = "github.event_name == 'workflow_dispatch'"
# Only these events start workflows. pull_request_target, workflow_run and the comment events run with
# the repository's secrets for code that may come from a fork, so none of them is allowed.
EVENTS = {"push", "pull_request", "schedule", "workflow_dispatch"}
# The one exception: the CLA check has to comment on and record signatures for a fork's pull request,
# which only these events allow. Its jobs may only be the GitHub-hosted ones listed in HOSTED_LINUX,
# and test_cla.py fails if it ever checks out the pull request's code.
EXTRA_EVENTS = {"cla.yml": {"pull_request_target", "issue_comment"}}
# A pull request from a fork must never reach a self-hosted runner. The runners refuse one themselves
# (runner/job-gate.sh); this keeps the job from being sent at all, so it shows as skipped. A fork's
# pull request runs on GitHub's runners instead, with no secrets and a read-only token.
SAME_REPO = "github.event.pull_request.head.repo.full_name == github.repository"
GUARD = f"github.event_name != 'pull_request' || {SAME_REPO}"
# Each of these is false for a pull request from a fork.
NOT_FORK_PR = {
    SAME_REPO,
    "github.event_name != 'pull_request'",
    "github.event_name == 'push'",
    "github.event_name == 'schedule'",
    DISPATCH,
}


def split_top(expression, operator):
    """Split at `operator` outside parentheses and quotes."""
    parts, depth, quote, start, i = [], 0, False, 0, 0
    while i < len(expression):
        char = expression[i]
        if char == "'":
            quote = not quote
        elif not quote and char == "(":
            depth += 1
        elif not quote and char == ")":
            depth -= 1
            if depth < 0:
                raise ValueError(f"unbalanced parentheses in {expression!r}")
        elif not quote and depth == 0 and expression.startswith(operator, i):
            parts.append(expression[start:i].strip())
            start = i = i + len(operator)
            continue
        i += 1
    if depth or quote:
        raise ValueError(f"unbalanced parentheses or quotes in {expression!r}")
    parts.append(expression[start:].strip())
    return parts


def excludes_pull_requests(expression):
    """True only if the condition is false for every pull request, one from this repository included."""
    return excludes_fork_prs(expression, NOT_FORK_PR - {SAME_REPO})


def excludes_fork_prs(expression, never=None):
    """True only if the condition is false whenever the event is a pull request from a fork."""
    never = NOT_FORK_PR if never is None else never
    expression = expression.strip()
    if not expression:
        return False
    if len(alternatives := split_top(expression, "||")) > 1:
        return all(excludes_fork_prs(part, never) for part in alternatives)
    if len(terms := split_top(expression, "&&")) > 1:
        return any(excludes_fork_prs(part, never) for part in terms)
    if expression.startswith("(") and expression.endswith(")"):
        try:
            split_top(expression[1:-1], "||")  # "(a) == (b)" does not open and close at its ends
        except ValueError:
            return False
        return excludes_fork_prs(expression[1:-1], never)
    return expression in never


def triggers(events):
    if isinstance(events, str):
        return {events}
    if isinstance(events, (list, dict)):
        return set(events)
    raise ValueError("expected `on` to name events")


class WorkflowLoader(yaml.BaseLoader):
    """Read scalar labels as strings and reject ambiguous mapping keys."""

    def construct_mapping(self, node, deep=False):
        mapping = {}
        for key, value in node.value:
            name = self.construct_object(key, deep=deep)
            if not isinstance(name, str) or name in mapping:
                raise ValueError(f"invalid or duplicate YAML mapping key {name!r}")
            mapping[name] = self.construct_object(value, deep=deep)
        return mapping


def normalized(expression):
    expression = expression.strip()
    if expression.startswith("${{") and expression.endswith("}}"):
        expression = expression[3:-2]
    return " ".join(expression.split())


def one_expression(expression):
    """An `if:` that still holds `${{` or `}}` once its outer pair is gone is a template, such as
    `${{ a }} ${{ b }}`, and GitHub reads it as a string, which is true whenever it is not empty."""
    return "${{" not in expression and "}}" not in expression


# GitHub's Mac and Windows runners are free for a public repository, so the CI workflows run them on
# every pull request and push, but not again for a label, which leaves the code as it was.
HOSTED_DESKTOP_CONDITIONS = {
    DISPATCH,
    f"{DISPATCH} || github.event_name == 'push'",
    f"{DISPATCH} || github.event_name == 'push' || (github.event_name == 'pull_request' && github.event.action != 'labeled')",
}
# Both hosted Windows jobs must check the exact opt-in from the Linux UI job.
WINDOWS_RELEASE_CONDITION = (
    "needs.ui.outputs.windows == 'true' && !github.event.deleted && ( "
    f"(github.event_name == 'push' && startsWith(github.ref, 'refs/tags/{RELEASE_TAGS['krnl-release.yml']}')) || {DISPATCH} )"
)


def validate(filename, text):
    workflow = yaml.load(text, Loader=WorkflowLoader)
    if not isinstance(workflow, dict) or not isinstance(workflow.get("jobs"), dict) or not workflow["jobs"]:
        raise ValueError("expected a workflow with jobs")

    errors = []
    events = workflow.get("on")
    names = triggers(events)
    extra = EXTRA_EVENTS.get(filename, set())
    if names - EVENTS - extra:
        errors.append(f"events outside the allowlist: {', '.join(sorted(names - EVENTS - extra))}")
    if names & extra and any(not isinstance(job, dict) or job.get("runs-on") != "ubuntu-latest" or
                             job_id not in HOSTED_LINUX.get(filename, ()) for job_id, job in workflow["jobs"].items()):
        errors.append(f"{', '.join(sorted(names & extra))} may only start the GitHub-hosted jobs listed for {filename}")
    pull_requests = "pull_request" in names
    if isinstance(events, dict) and "schedule" in events:
        schedule = events["schedule"]
        if (not isinstance(schedule, list) or not schedule or
                any(not isinstance(entry, dict) or entry.keys() != {"cron"} or
                    entry["cron"] not in SCHEDULES.get(filename, ()) for entry in schedule)):
            errors.append("schedule is outside the allowlist")
    elif events == "schedule" or isinstance(events, list) and "schedule" in events:
        errors.append("schedule is outside the allowlist")

    for job_id, job in workflow["jobs"].items():
        if not isinstance(job, dict):
            raise ValueError(f"{job_id}: expected a job mapping")
        runner = job.get("runs-on")
        condition = job.get("if", "")
        windows_limit = WINDOWS_RELEASE_LIMITS.get((filename, job_id))
        if windows_limit is not None and runner != "windows-2025":
            errors.append(f"{job_id}: requires windows-2025")
            continue
        if (pull_requests and isinstance(runner, list) and runner[:1] == ["self-hosted"] and
                (not isinstance(condition, str) or not one_expression(normalized(condition)) or
                 not excludes_fork_prs(normalized(condition)))):
            errors.append(f"{job_id}: a pull request from a fork could reach a self-hosted runner; "
                          f"add `if: {GUARD}`")
        if isinstance(runner, list) and runner[:3] == ["self-hosted", "linux", "x64"] and len(runner) == 4:
            label = runner[3]
            if label == MATRIX_RUNNER:
                matrix = (job.get("strategy") or {}).get("matrix")
                if not isinstance(matrix, dict) or matrix.keys() != {"include"}:
                    errors.append(f"{job_id}: runner matrix must use a literal include-only list")
                    continue
                rows = matrix["include"]
                if not isinstance(rows, list) or not rows or any(
                    not isinstance(row, dict) or not isinstance(row.get("runner"), str) or
                    row["runner"] not in LINUX_LABELS for row in rows
                ):
                    errors.append(f"{job_id}: runner matrix has a label outside the allowlist")
            elif label == RELEASE_BUILD:
                if filename not in RELEASE_TAGS or not isinstance(condition, str) or not excludes_pull_requests(normalized(condition)):
                    errors.append(f"{job_id}: {RELEASE_BUILD} is only for the release workflows' builds, never a pull request")
            elif not isinstance(label, str) or label not in LINUX_LABELS:
                errors.append(f"{job_id}: Linux runner label is outside the allowlist")
            if "services" in job or "container" in job:
                errors.append(f"{job_id}: the isolated runner has no Docker socket")
        elif runner == ["self-hosted", "macOS", "ARM64", "krnl-mac"]:
            tag_name = RELEASE_TAGS.get(filename)
            tag = f"github.event_name == 'push' && !github.event.deleted && startsWith(github.ref, 'refs/tags/{tag_name}')"
            release = tag.replace(" && !github.event.deleted", "")
            gated = f"!github.event.deleted && ( ({release}) || {DISPATCH} )"
            # Narrower: a rehearsal of main alone, for a job that is given the signing certificate.
            from_main = f"!github.event.deleted && ( ({release}) || ({DISPATCH} && github.ref == 'refs/heads/main') )"
            condition = job.get("if", "")
            allowed = {tag, gated, from_main, f"!cancelled() && {gated}"}
            if not tag_name or not isinstance(condition, str) or normalized(condition) not in allowed:
                errors.append(f"{job_id}: krnl-mac requires a release tag or manual release rehearsal")
            timeout = job.get("timeout-minutes", "")
            if not isinstance(timeout, str) or not re.fullmatch(r"[1-9][0-9]{0,2}", timeout) or int(timeout) > 120:
                errors.append(f"{job_id}: krnl-mac requires a timeout of 1 to 120 minutes")
        elif runner == "ubuntu-latest" and job_id in HOSTED_LINUX.get(filename, ()):
            continue
        elif runner == HOSTED_CI and (filename, job_id) in HOSTED_PR:
            if not isinstance(condition, str) or normalized(condition) != f"github.event_name == 'pull_request' && {SAME_REPO}":
                errors.append(f"{job_id}: expected a pull request from this repository")
        elif runner == HOSTED_CI and (filename, job_id) in HOSTED_MAIN:
            if not isinstance(condition, str) or normalized(condition) != "github.event_name != 'pull_request'":
                errors.append(f"{job_id}: expected no pull request")
        elif runner == HOSTED_CI and filename in HOSTED_CI_WORKFLOWS:
            continue
        elif isinstance(runner, str) and runner in HOSTED_DESKTOP:
            condition = job.get("if", "")
            if windows_limit is not None:
                if not isinstance(condition, str) or normalized(condition) != WINDOWS_RELEASE_CONDITION:
                    errors.append(f"{job_id}: hosted Windows requires the opt-in switch and a release tag or rehearsal")
            elif filename not in HOSTED_CI_WORKFLOWS:
                errors.append(f"{job_id}: hosted Mac or Windows is outside the allowlist")
            elif not isinstance(condition, str) or normalized(condition) not in HOSTED_DESKTOP_CONDITIONS:
                errors.append(f"{job_id}: hosted Mac or Windows must not run for a label or on a schedule")
            timeout = job.get("timeout-minutes", "")
            limit = windows_limit if windows_limit is not None else 120
            if not isinstance(timeout, str) or not re.fullmatch(r"[1-9][0-9]{0,2}", timeout) or int(timeout) > limit:
                errors.append(f"{job_id}: hosted Mac or Windows requires a timeout of 1 to {limit} minutes")
        else:
            errors.append(f"{job_id}: runs-on is outside the allowlist")
    return errors


def main(workflows):
    errors = []
    paths = sorted(path for path in workflows.iterdir() if path.suffix in (".yml", ".yaml"))
    if not paths:
        errors.append("expected at least one workflow")
    for path in paths:
        try:
            errors.extend(f"{path.name}: {problem}" for problem in validate(path.name, path.read_text()))
        except (ValueError, TypeError, AttributeError, yaml.YAMLError) as problem:
            errors.append(f"{path.name}: {problem}")
    if errors:
        print("CI runner restrictions cap cost; edit the allowlists in .github/ci/check-runner-cost.py to change the policy.", file=sys.stderr)
        for error in errors:
            print(error, file=sys.stderr)
        return 1
    print(f"CI runner cost policy passed for {len(paths)} workflows")
    return 0


if __name__ == "__main__":
    sys.exit(main(Path(__file__).resolve().parent.parent / "workflows"))
