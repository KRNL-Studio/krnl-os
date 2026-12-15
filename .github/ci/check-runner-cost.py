#!/usr/bin/env python3
"""Fail closed when a workflow can use a runner outside the CI cost policy."""

import re
import sys
from pathlib import Path

import yaml

LINUX_LABELS = {"krnl-2204", "krnl-2404", "krnl-2604", "krnl-linux"}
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
