#!/usr/bin/env python3
"""Verify the one-workspace enrollment boundary on production cores."""

import argparse
import http.client
import json
from pathlib import Path
import runpy
import sys

sys.dont_write_bytecode = True
previous = runpy.run_path(str(Path(__file__).with_name("impsync2-acceptance.py")))
from support import H1, Run, attach_pair, connect, control, eventually, opted_in, require, status

RETRY = (H1["HarnessError"],)
OTHER_WORKSPACE = "This profile is already enrolled for another workspace. Use a separate profile to sync this workspace."
LEFT = "This profile has permanently left device sync. Use a separate profile to turn on sync."


def rejected(core, workspace, code, message):
    connection = http.client.HTTPConnection("127.0.0.1", core.port, timeout=core._timeout)
    try:
        request = {"action": "create", "workspaceId": workspace, "deviceName": "Other workspace"}
        connection.request("POST", "/api/sync", json.dumps(request),
                           {"Authorization": f"Bearer {core._token}", "Content-Type": "application/json"})
        with connection.getresponse() as response:
            answer = json.loads(response.read())
            require((response.status, answer.get("error")) == (409, code),
                    f"second create returned HTTP {response.status} ({answer.get('error')}) instead of {code}")
            require(answer.get("message") == message, f"{code} did not explain how to use a separate profile")
    finally:
        connection.close()


def identity(core):
    current = status(core)
    return tuple(current.get(field) for field in ("workspaceId", "personId", "userId"))


def update_issue(core, row, title):
    core.rpc("mutation", "issues:update", {"issueId": row, "title": title})


def one_workspace(run):
    first, second = (previous["load"](run, label) for label in ("first", "second"))
    first_id, second_id = first["workspaceId"], second["workspaceId"]
    first_issue, second_issue = first["issue"], second["issue"]
    title = previous["title"]
    caught_up = previous["caught_up"]
    with run.native() as harness:
        a, b = harness.a, harness.b
        previous["import_archives"](harness, a, run.args.importer, *(
            (run.args.fixtures / f"{name}.jsonl.gz", fixture)
            for name, fixture in (("first", first), ("second", second))
        ))
        owner = a.rpc("query", "users:me")["_id"]
        opted_in(harness, a)
        a.rpc("query", "workspaces:get", {"workspaceId": second_id})
        require(title(a, second_issue), "the second archive is missing or unreadable on A")
        enrolled = control(a, "create", workspaceId=first_id, deviceName="Selected archive")
        attach_pair(harness, a, b, owner, enrolled["status"]["personId"])
        eventually("B to read the first imported issue", lambda _: title(b, first_issue) == title(a, first_issue),
                   harness.timeout, RETRY)
        caught_up((a, b), harness.timeout)
        original = identity(a)
        require(all(original), "the first profile lacked its signed workspace and sign-in")

        rejected(a, second_id, "workspace_already_enrolled", OTHER_WORKSPACE)
        retried = control(a, "create", workspaceId=first_id, deviceName="Selected archive")
        require(retried["status"]["workspaceId"] == enrolled["status"]["workspaceId"], "the original create was not idempotent")
        require(identity(a) == identity(b) == original, "the refused create changed the signed enrollment")
        update_issue(a, second_issue, "Local edit after the refused create")
        require(title(a, second_issue) == "Local edit after the refused create", "the other workspace stopped accepting local edits")
        update_issue(a, first_issue, "Sync after the refused create")
        eventually("the first workspace edit to reach B after refusal", lambda _: title(b, first_issue)
                   == "Sync after the refused create", harness.timeout, RETRY)
        caught_up((a, b), harness.timeout)
        require(title(b, second_issue) is None, "B received an issue from the second workspace")

        harness.restart(a)
        connect(a, b, harness.timeout)
        connect(b, a, harness.timeout)
        caught_up((a, b), harness.timeout)
        require(identity(a) == original and title(a, second_issue) == "Local edit after the refused create",
                "the refusal changed persisted enrollment or the local workspace")
        print("active refusal preserved the first enrollment across restart and the second workspace stayed local", flush=True)

        paused = control(a, "pause", paused=True)["status"]
        require(paused["state"] == "off" and paused["paused"] and paused["address"] is None,
                "pause did not stop the first endpoint")
        rejected(a, second_id, "workspace_already_enrolled", OTHER_WORKSPACE)
        update_issue(a, second_issue, "Local edit while the first workspace is paused")
        require(title(a, second_issue) == "Local edit while the first workspace is paused",
                "pausing the first workspace blocked edits to the local workspace")
        print("pause refused a second enrollment and preserved local writes", flush=True)
        control(a, "pause", paused=False)
        connect(a, b, harness.timeout)
        connect(b, a, harness.timeout)
        caught_up((a, b), harness.timeout)
        update_issue(a, first_issue, "Sync after resuming the first workspace")
        eventually("the first workspace edit to reach B after resuming", lambda _: title(b, first_issue)
                   == "Sync after resuming the first workspace", harness.timeout, RETRY)
        caught_up((a, b), harness.timeout)
        require(identity(a) == original and title(b, second_issue) is None, "pausing switched the enrolled workspace")
        print("resuming sync carried a new edit in the first workspace", flush=True)

        left = control(a, "leave")["status"]
        require(left["state"] == "removed" and left["address"] is None, "leave did not make the first profile terminal")
        rejected(a, second_id, "profile_left", LEFT)
        try:
            title(a, second_issue)
        except H1["HarnessError"] as error:
            require("HTTP 503" in str(error), "the left profile returned an unexpected app error")
        else:
            require(False, "permanent leave did not withdraw app access")
        harness.restart(a)
        require(status(a)["state"] == "removed" and status(a)["address"] is None,
                "the left profile restarted an endpoint")
        rejected(a, second_id, "profile_left", LEFT)
    return "active, paused and permanently left profiles refused a second enrolled workspace with the right reason"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("core", "importer", "fixtures", "scratch"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    parser.add_argument("--timeout", type=float, default=180)
    args = parser.parse_args()
    args.findings = args.profile_probe = None
    run = Run("impsync3-one-workspace", args)
    with run.scratch():
        run.check("one enrolled workspace", lambda: one_workspace(run))
    result, = run.checks
    print(f"{result['status'].upper()}: one enrolled workspace: {result.get('detail', '')}", flush=True)
    print(f"Retained profiles in {run.root}", flush=True)
    return int(result["status"] != "pass")


if __name__ == "__main__":
    sys.exit(main())
