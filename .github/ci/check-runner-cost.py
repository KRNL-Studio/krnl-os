#!/usr/bin/env python3
"""Fail closed when a workflow can use a runner outside the CI cost policy."""

import re
import sys
from pathlib import Path

import yaml

LINUX_LABELS = {"krnl-2204", "krnl-2404", "krnl-2604", "krnl-linux"}
# The Linux guest that holds release secrets. Only the release workflows' own jobs may name it, never
# through a matrix, and each with an `if:` that no pull request can meet. This policy stops such a job
# merging; at run time the guest's gate (runner/job-gate.sh) takes only a release tag's push and a manual
# run on main, and the release environment's rules and approval stand between a run and the secrets.
RELEASE_LABEL = "krnl-release"
RELEASE_RUNNER = ["self-hosted", "linux", "x64", RELEASE_LABEL]
MAC_RUNNER = ["self-hosted", "macOS", "ARM64", "krnl-mac"]
# Secrets that sign or publish a release, by prefix, and the GitHub environment a job that names one
# must use. Each is kept in that environment, whose rules let only the owner's refs in and need the
# owner's approval (docs/release-runbook.md). Names are matched without regard to case, as GitHub does.
ENVIRONMENTS = {"TAURI_SIGNING_": "release", "KRNL_RELEASES_TOKEN": "release", "APPLE_": "release",
                "FLY_API_TOKEN": "krnl-cloud-core"}
RELEASE_SECRETS = ("TAURI_SIGNING_", "KRNL_RELEASES_TOKEN")  # these reach only the release runner
APPLE_SECRETS = ("APPLE_",)  # and these only the Mac
SECRET = re.compile(r"\bsecrets\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)", re.IGNORECASE)
# secrets[...] and toJSON(secrets) reach a secret without naming it, so no rule above could see it.
# In an expression, with its quoted strings taken out, the secrets context is only ever followed by .NAME.
ANY_SECRET = re.compile(r"(?<![\w.-])secrets(?![\w-])(?!\s*\.\s*[A-Za-z_])", re.IGNORECASE)
QUOTED = re.compile(r"'(?:[^']|'')*'")


def templates(text):
    """The inside of each ${{ }} in a string, read as GitHub reads it: a }} in a quoted string does not
    end the expression, and an expression with no end runs to the end of the string."""
    found, start = [], text.find("${{")
    while start != -1:
        position, quoted = start + 3, False
        while position < len(text):
            if text[position] == "'":
                quoted = not quoted
            elif not quoted and text.startswith("}}", position):
                break
            position += 1
        found.append(text[start + 3:position])
        start = text.find("${{", position + 2)
    return found


def strings(value, key=None):
    """Each string in a parsed workflow, with the key it sits under."""
    if isinstance(value, dict):
        for name, item in value.items():
            yield from strings(name)
            yield from strings(item, name)
    elif isinstance(value, list):
        for item in value:
            yield from strings(item, key)
    elif isinstance(value, str):
        yield key, value


def expressions(value):
    """The expression text in a job or workflow: each ${{ }} and every whole `if:`."""
    for key, text in strings(value):
        yield from [text] if key == "if" else templates(text)


def secret_names(value):
    """Every secret named as secrets.NAME, in an expression or in plain text."""
    return sorted({name.upper() for _, text in strings(value) for name in SECRET.findall(text)})


def names_every_secret(value):
    """True when the secrets context is used whole: secrets[...], toJSON(secrets) or `secrets: inherit`."""
    if isinstance(value, dict) and isinstance(value.get("secrets"), str) and value["secrets"].strip() == "inherit":
        return True
    return any(ANY_SECRET.search(QUOTED.sub("''", text)) for text in expressions(value))


# GitHub-hosted Linux bills a whole minute a run while the repository is private. The CLA check skips
# the owner's and bots' pull requests, so it runs only for outside contributors.
HOSTED_LINUX = {"backup.yml": {"backup", "restore-check"}, "uptime.yml": {"uptime"}, "cla.yml": {"cla"}}
# Boat (boat.dev) VMs, a paid third-party runner the owner approved on 5 December 2026. Only the
# plain `boat` label (4 vCPU, 8 GB), and only in these pull request workflows: never a release.
BOAT = "boat"
BOAT_WORKFLOWS = {"hub-ci.yml", "krnl-ci.yml", "krnl-smoke.yml", "repo-policy.yml", "side-by-side.yml"}
HOSTED_DESKTOP = {"macos-15", "macos-15-intel", "windows-2025"}
SCHEDULES = {
    "backup.yml": {"17 2 * * *", "47 3 1 * *"},
    "hub-ci.yml": {"47 18 * * *"},
    "krnl-ci.yml": {"23 19 * * *"},
    "krnl-smoke.yml": {"0 21 * * *"},
    "side-by-side.yml": {"47 22 * * *"},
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
# A pull request from a fork must never reach a self-hosted runner or a paid Boat VM. The self-hosted
# runners refuse one themselves (runner/job-gate.sh); this keeps the job from being sent at all, so it
# shows as skipped. A fork runs its own copy of the workflows and could drop the guard, so the real
# stop is the repository's approval of a fork's workflows; Boat has no gate of its own (AGENTS.md).
SAME_REPO = "github.event.pull_request.head.repo.full_name == github.repository"
FORK_ONLY = "github.event.pull_request.head.repo.full_name != github.repository"
GUARD = f"github.event_name != 'pull_request' || {SAME_REPO}"
# Each of these is false for a pull request from a fork.
NOT_FORK_PR = {
    SAME_REPO,
    "github.event_name != 'pull_request'",
    "github.event_name == 'push'",
    "github.event_name == 'schedule'",
    DISPATCH,
}
# The one GitHub-hosted Linux job that pull requests reach: fork-pr.yml's checks, only for forks.
# A private repository has no forks, so it never runs, and so never bills, until the repository is public.
FORK_CHECKS = ("fork-pr.yml", "checks")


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


def excludes_fork_prs(expression, false_terms=NOT_FORK_PR):
    """True only if the condition is false whenever the event is a pull request from a fork (or, with
    NOT_PR, whenever it is any pull request)."""
    expression = expression.strip()
    if not expression:
        return False
    if len(alternatives := split_top(expression, "||")) > 1:
        return all(excludes_fork_prs(part, false_terms) for part in alternatives)
    if len(terms := split_top(expression, "&&")) > 1:
        return any(excludes_fork_prs(part, false_terms) for part in terms)
    if expression.startswith("(") and expression.endswith(")"):
        try:
            split_top(expression[1:-1], "||")  # "(a) == (b)" does not open and close at its ends
        except ValueError:
            return False
        return excludes_fork_prs(expression[1:-1], false_terms)
    return expression in false_terms


# Each of these is false for every pull request, a same-repository one included.
NOT_PR = NOT_FORK_PR - {SAME_REPO}


def environment_name(job):
    """The job's environment, written as a plain name: a mapping could add settings that weaken it."""
    environment = job.get("environment")
    return environment if isinstance(environment, str) else None


def check_secrets(job_id, job, runner):
    """A job that names a release secret runs where only the owner's refs reach, in its environment."""
    errors = []
    if names_every_secret(job):
        errors.append(f"{job_id}: name each secret as secrets.NAME, not secrets[...], toJSON(secrets) "
                      "or `secrets: inherit`")
    names = secret_names(job)
    for name in names:
        wanted = next((env for prefix, env in ENVIRONMENTS.items() if name.startswith(prefix)), None)
        if wanted and environment_name(job) != wanted:
            errors.append(f"{job_id}: a job that names {name} needs `environment: {wanted}`")
    release = [name for name in names if name.startswith(RELEASE_SECRETS)]
    if release and runner != RELEASE_RUNNER:
        errors.append(f"{job_id}: {', '.join(release)} may only reach the release runner: "
                      f"runs-on: [{', '.join(RELEASE_RUNNER)}]")
    apple = [name for name in names if name.startswith(APPLE_SECRETS)]
    if apple and runner != MAC_RUNNER:
        errors.append(f"{job_id}: {', '.join(apple)} may only reach the Mac release runner")
    return errors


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


def allowed_conditions(filename):
    if filename in RELEASE_TAGS:
        tag = f"github.event_name == 'push' && !github.event.deleted && startsWith(github.ref, 'refs/tags/{RELEASE_TAGS[filename]}')"
        release = tag.replace(" && !github.event.deleted", "")
        label = "github.event_name == 'pull_request' && contains(github.event.pull_request.labels.*.name, 'mac smoke')"
        gated = f"!github.event.deleted && ( ({release}) || {DISPATCH} || ({label}) )"
        return {tag, gated, f"!cancelled() && {gated}"}

    label = "mac windows" if filename == "krnl-ci.yml" else "mac smoke"
    return {
        DISPATCH,
        f"{DISPATCH} || (github.event_name == 'pull_request' && "
        f"contains(github.event.pull_request.labels.*.name, '{label}') && "
        f"(github.event.action != 'labeled' || github.event.label.name == '{label}'))",
    }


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

    top = {key: value for key, value in workflow.items() if key != "jobs"}
    if names_every_secret(top) or any(name.startswith(tuple(ENVIRONMENTS)) for name in secret_names(top)):
        errors.append("a release secret is named outside a job, where every job would get it")

    for job_id, job in workflow["jobs"].items():
        if not isinstance(job, dict):
            raise ValueError(f"{job_id}: expected a job mapping")
        runner = job.get("runs-on")
        condition = job.get("if", "")
        errors.extend(check_secrets(job_id, job, runner))
        if runner == RELEASE_RUNNER:
            if filename not in RELEASE_TAGS:
                errors.append(f"{job_id}: {RELEASE_LABEL} takes only the release workflows' jobs")
            if (not isinstance(condition, str) or not one_expression(normalized(condition)) or
                    not excludes_fork_prs(normalized(condition), NOT_PR)):
                errors.append(f"{job_id}: a pull request could start a job on {RELEASE_LABEL}; "
                              "its `if:` must be false for every pull request")
            if "services" in job or "container" in job:
                errors.append(f"{job_id}: the isolated runner has no Docker socket")
            continue
        if (pull_requests and (isinstance(runner, list) and runner[:1] == ["self-hosted"] or runner == BOAT) and
                (not isinstance(condition, str) or not one_expression(normalized(condition)) or
                 not excludes_fork_prs(normalized(condition)))):
            errors.append(f"{job_id}: a pull request from a fork could reach a self-hosted or Boat runner; "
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
            elif not isinstance(label, str) or label not in LINUX_LABELS:
                errors.append(f"{job_id}: Linux runner label is outside the allowlist")
            if "services" in job or "container" in job:
                errors.append(f"{job_id}: the isolated runner has no Docker socket")
        elif runner == ["self-hosted", "macOS", "ARM64", "krnl-mac"]:
            tag_name = RELEASE_TAGS.get(filename)
            tag = f"github.event_name == 'push' && !github.event.deleted && startsWith(github.ref, 'refs/tags/{tag_name}')"
            release = tag.replace(" && !github.event.deleted", "")
            gated = f"!github.event.deleted && ( ({release}) || {DISPATCH} )"
            condition = job.get("if", "")
            if not tag_name or not isinstance(condition, str) or normalized(condition) not in {tag, gated, f"!cancelled() && {gated}"}:
                errors.append(f"{job_id}: krnl-mac requires a release tag or manual release rehearsal")
            timeout = job.get("timeout-minutes", "")
            if not isinstance(timeout, str) or not re.fullmatch(r"[1-9][0-9]{0,2}", timeout) or int(timeout) > 120:
                errors.append(f"{job_id}: krnl-mac requires a timeout of 1 to 120 minutes")
        elif runner == "ubuntu-latest" and job_id in HOSTED_LINUX.get(filename, ()):
            continue
        elif runner == BOAT and filename in BOAT_WORKFLOWS:
            continue
        elif runner == "ubuntu-latest" and (filename, job_id) == FORK_CHECKS:
            if names != {"pull_request"}:
                errors.append(f"{job_id}: fork checks run only for pull requests")
            if not isinstance(condition, str) or normalized(condition) != FORK_ONLY:
                errors.append(f"{job_id}: fork checks require `if: {FORK_ONLY}`")
            timeout = job.get("timeout-minutes", "")
            if not isinstance(timeout, str) or not re.fullmatch(r"[1-9][0-9]?", timeout):
                errors.append(f"{job_id}: fork checks require a timeout of 1 to 99 minutes")
        elif isinstance(runner, str) and runner in HOSTED_DESKTOP:
            condition = job.get("if", "")
            if not isinstance(condition, str) or normalized(condition) not in allowed_conditions(filename):
                errors.append(f"{job_id}: hosted Mac or Windows requires an approved tag or opt-in condition")
            timeout = job.get("timeout-minutes", "")
            if not isinstance(timeout, str) or not re.fullmatch(r"[1-9][0-9]{0,2}", timeout) or int(timeout) > 120:
                errors.append(f"{job_id}: hosted Mac or Windows requires a timeout of 1 to 120 minutes")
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
