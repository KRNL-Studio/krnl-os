"""Native removal orders and long signed cut proof fixtures."""

import json
import runpy
import subprocess

from support import (
    ControlError, Failure, H1, TOOLS, active_user, attach_invite, attach_pair, connect, control, eventually, issue, issue_row,
    provision, require, status, wait_issue,
)


def owner_gate():
    return runpy.run_path(str(TOOLS / "sync-removal-acceptance.py"))


def connect_after_admission(receiver, sender, timeout):
    # An endpoint can appear before the existing replica has received its signed admission.
    def hint(left):
        try:
            connect(receiver, sender, left)
        except ControlError as error:
            if (error.status, error.code) == (409, "profile_conflict"):
                return False
            raise
        return True

    eventually(f"{receiver.name} to admit {sender.name}'s signed endpoint", hint, timeout)


def data_before_cut(run, *, device_only=False):
    with run.native() as harness:
        a, b = harness.a, harness.b
        owner, workspace, project, person, _ = provision(harness)
        attach_invite(harness, a, b)
        retired = harness.add_core("retired")
        if device_only:
            attach_pair(harness, a, retired, owner, person)
            user = owner
        else:
            user = attach_invite(harness, a, retired)["_id"]
        connect_after_admission(b, retired, harness.timeout)
        connect_after_admission(retired, b, harness.timeout)
        warmup = issue(a, project, "All three profiles can read the pre-cut project")
        for core in (b, retired):
            wait_issue(core, warmup, "All three profiles can read the pre-cut project", harness.timeout)
        member = membership(a, workspace, user)["member"]["_id"]
        device = device_id(a, retired.name)
        baseline = "Accepted before the cut"
        row = issue(retired, project, baseline)
        for core in (a, b):
            wait_issue(core, row, baseline, harness.timeout)
        head = entitled_issue_head(harness, a, project, device, harness.timeout)
        if harness.profile_state:
            require(head is not None, "owner did not accept a head before the removal")

        control(a, "pause", paused=True)
        suffix = "Applied on B beyond the cut"
        retired.rpc("mutation", "issues:update", {"issueId": row, "title": suffix})
        wait_issue(b, row, suffix, harness.timeout)
        require(issue_row(a, row)["title"] == baseline, "the authority accepted the speculative suffix")
        if harness.profile_state:
            extra = entitled_issue_head(harness, b, project, device, harness.timeout)
            require(extra is not None and extra[0] > head[0], "B showed an edit without the speculative signed head")
        harness.stop(retired)
        if device_only:
            first = control(a, "revoke_device", deviceId=device)["removal"]
            require(control(a, "revoke_device", deviceId=device)["removal"] == first,
                    "an identical device revocation changed the signed removal hash")
        else:
            for _ in range(2):
                require(a.rpc("mutation", "members:remove", {"memberId": member}, op_id="h4-remove-member-once") is None,
                        "the repeated ordinary removal reported a different receipt")

        control(a, "pause", paused=False)
        connect(a, b, harness.timeout)
        connect(b, a, harness.timeout)
        active_user(a, harness.timeout)
        active_user(b, harness.timeout)
        title = "Written in the rotated epoch"
        replacement = issue(a, project, title)
        wait_issue(b, row, baseline, harness.timeout)
        wait_issue(b, replacement, title, harness.timeout)
        require((membership(b, workspace, user) is not None) == device_only,
                "B did not project the correct remaining member identity")
        expected = issue_row(a, row)
        require(issue_row(b, row) == expected, "the surviving app rows differ after B withdrew its suffix")
        if harness.profile_state:
            eventually("survivors to agree on the exact retained cut head", lambda left: (
                entitled_issue_head(harness, b, project, device, left) == head
            ), harness.timeout)
        harness.stop(a)
        harness.restart(retired)
        connect(retired, b, harness.timeout)
        terminal = eventually("the removed endpoint to learn its signed cut via B", lambda left: (
            current if (current := status(retired, left))["state"] == "removed" else None
        ), harness.timeout)
        require(terminal["address"] is None, "the removed endpoint still accepts peers")
        owner_gate()["assert_terminal_write"](retired, project)
        harness.restart(retired)
        require(status(retired)["state"] == "removed" and status(retired)["address"] is None,
                "restart reopened the removed endpoint")
        owner_gate()["assert_terminal_write"](retired, project)
        require(issue_row(b, row) == expected, "the retired endpoint replayed its withdrawn suffix after restart")
        return "B withdrew an observed signed suffix and retained the exact cut head; the retired endpoint stayed removed"


def entitled_issue_head(harness, core, project, device, timeout):
    if not harness.profile_state:
        return None
    state = harness.profile_state.sample(core, timeout)
    for route, sequence, hash_, fork in state["heads"]:
        stream = json.loads(bytes.fromhex(route)).get("batch")
        if stream is None or bytes(stream["author"]).hex() != device:
            continue
        scope = stream["scope"][1]
        place = scope["place"]
        if (scope["feature"] == "issues" and scope["epoch"] == 1 and isinstance(place, dict)
                and place.get("project", {}).get("id") == project):
            return sequence, hash_, fork
    return None


def device_id(owner, name):
    return next(device["deviceId"] for device in control(owner, "devices")["devices"] if device["name"] == name)


def membership(core, workspace, user):
    rows = core.rpc("query", "members:list", {"workspaceId": workspace})
    return next((row for row in rows if row["member"].get("userId") == user), None)


def cut_before_data(run):
    with run.native() as harness:
        a, b = harness.a, harness.b
        _, workspace, project, _, _ = provision(harness)
        attach_invite(harness, a, b)
        retired = harness.add_core("retired")
        user = attach_invite(harness, a, retired)["_id"]
        connect_after_admission(b, retired, harness.timeout)
        connect_after_admission(retired, b, harness.timeout)
        warmup = issue(a, project, "Retired author can read the project before its first write")
        wait_issue(retired, warmup, "Retired author can read the project before its first write", harness.timeout)
        device = device_id(a, retired.name)
        member = membership(a, workspace, user)["member"]["_id"]
        baseline = "Retained before the signed cut"
        row = issue(retired, project, baseline)
        for core in (a, b):
            wait_issue(core, row, baseline, harness.timeout)
        retained = entitled_issue_head(harness, a, project, device, harness.timeout)

        for core in (a, b):
            control(core, "pause", paused=True)
        retired.rpc("mutation", "issues:update", {"issueId": row, "title": "Offline suffix beyond the cut"})
        require(all(issue_row(core, row)["title"] == baseline for core in (a, b)),
                "a paused survivor received the suffix before the cut")
        if harness.profile_state:
            require(retained is not None, "the authority had no accepted pre-cut stream head")
            eventually("the author to seal its offline suffix", lambda left: (
                (seen := entitled_issue_head(harness, retired, project, device, left)) is not None
                and seen[0] > retained[0]
            ), harness.timeout)
        harness.stop(retired)
        for _ in range(2):
            control(a, "remove_member", memberId=member)
        for core in (a, b):
            control(core, "pause", paused=False)
        connect(a, b, harness.timeout)
        connect(b, a, harness.timeout)
        active_user(a, harness.timeout)
        active_user(b, harness.timeout)
        marker = issue(a, project, "Authority marker after cut-first delivery")
        wait_issue(b, marker, "Authority marker after cut-first delivery", harness.timeout)
        eventually("B's signed removal projection", lambda _: membership(b, workspace, user) is None, harness.timeout)
        before = [issue_row(core, row) for core in (a, b)]
        require(before[0] == before[1] and before[0]["title"] == baseline, "survivors did not agree after the signed cut")
        head = entitled_issue_head(harness, a, project, device, harness.timeout)
        if harness.profile_state:
            require(head == retained == entitled_issue_head(harness, b, project, device, harness.timeout),
                    "survivors did not keep the same accepted head for the cut stream")

        harness.stop(a)
        harness.restart(retired)
        connect(retired, b, harness.timeout)
        eventually("the offline author to learn its signed cut from B",
                   lambda left: status(retired, left)["state"] == "removed", harness.timeout)
        owner_gate()["assert_terminal_write"](retired, project)
        require(issue_row(b, row) == before[1], "the former author's return applied a write beyond the accepted cut")
        require(head == entitled_issue_head(harness, b, project, device, harness.timeout),
                "the former endpoint's return changed its accepted head")
        return "the ordinary app row and its accepted head stayed fixed when the removed author returned with offline work"


def long_cut(run, *, checkpoints=False):
    with run.native(trace_path=True) as harness:
        a, b = harness.a, harness.b
        owner, workspace, project, person, _ = provision(harness)
        author = attach_invite(harness, a, b)["_id"]
        device = device_id(a, b.name)
        member = membership(a, workspace, author)
        rights = next(row["perms"] for row in member["grants"] if row["projectId"] == project)
        c = harness.add_core("reader")
        attach_pair(harness, a, c, owner, person)

        connect_after_admission(b, c, harness.timeout)
        connect_after_admission(c, b, harness.timeout)
        anchor = issue(a, project, "Long cut receives an initial project write")
        for core in (b, c):
            wait_issue(core, anchor, "Long cut receives an initial project write", harness.timeout)
        initial = "Long cut fixture 000"
        row = issue(b, project, initial)
        for core in (a, c):
            wait_issue(core, row, initial, harness.timeout)
        control(c, "pause", paused=True)
        count = 520
        for start in range(1, count + 1, 16):
            end = min(start + 16, count + 1)
            checkpoint = checkpoints and (end - 1) % 64 == 0
            ordered_last = checkpoint or end - 1 == count
            calls = [{"kind": "mutation", "path": "issues:update", "args": {
                "issueId": row, "title": f"Long cut fixture {step:03}",
            }} for step in range(start, end - int(ordered_last))]
            results = b.request("POST", "/api/rpc", {"calls": calls})["results"]
            require(len(results) == len(calls) and all(item["status"] == "success" for item in results),
                    f"author could not commit its long cut history at revision {start}")
            # A checkpoint title must follow the writes that ran concurrently inside the batch.
            if ordered_last:
                b.rpc("mutation", "issues:update", {"issueId": row, "title": f"Long cut fixture {end - 1:03}"})
            if checkpoint:
                wait_issue(a, row, f"Long cut fixture {end - 1:03}", harness.timeout)
        final = f"Long cut fixture {count:03}"
        try:
            local_title = (issue_row(b, row) or {}).get("title")
            require(local_title == final,
                    f"B returned success for all {count} edits, then read {local_title!r} instead of {final!r}")
            wait_issue(a, row, final, harness.timeout)
        except Failure as failure:
            evidence = {}
            for core in (a, b):
                state = harness.profile_state.sample(core, harness.timeout)
                evidence[core.name] = {
                    "title": (issue_row(core, row) or {}).get("title"),
                    "stream_head": entitled_issue_head(harness, core, project, device, harness.timeout),
                    "outbox": state["outbox"],
                    "sealed_through": state["sealed_through"],
                }
            (run.root / "long-cut-preflight.json").write_text(json.dumps(evidence, indent=2) + "\n")
            raise Failure(f"{failure}; pre-cut app and signed outbox evidence {evidence}") from failure
        head = entitled_issue_head(harness, a, project, device, harness.timeout)
        require(head is not None and head[0] > 512, "owner did not accept a stream spanning the old single-page limit")
        require(issue_row(c, row)["title"] == initial, "reader obtained the long cut suffix before resuming")
        a.rpc("mutation", "members:setAccess", {
            "memberId": member["member"]["_id"], "projectId": project, "perms": {**rights, "issues": "view"},
        })
        control(c, "pause", paused=False)
        connect(c, a, harness.timeout)
        connect(a, c, harness.timeout)
        active_user(c, harness.timeout)
        probe = harness.profile_state
        peak_staged = 0
        peak_rss = 0

        def catch_up(left):
            nonlocal peak_staged, peak_rss
            stage = probe.sample(c, left)["staged_bytes"]
            rss = int(subprocess.check_output(["ps", "-p", str(c._process.pid), "-o", "rss="], text=True))
            peak_staged, peak_rss = max(stage, peak_staged), max(rss, peak_rss)
            require(0 <= stage <= 256 * 1024 * 1024, f"encrypted staging exceeded its per-core cap: {stage} bytes")
            return (issue_row(c, row, left) or {}).get("title") == final

        eventually("reader to apply the long cut proof", catch_up, harness.timeout)
        eventually("reader to prove the exact old signed cut head",
                   lambda left: entitled_issue_head(harness, c, project, device, left) == head, harness.timeout)
        marker = issue(a, project, "Issue written in the advanced epoch")
        for core in (b, c):
            wait_issue(core, marker, "Issue written in the advanced epoch", harness.timeout)
        try:
            b.rpc("mutation", "issues:update", {"issueId": row, "title": "No edit after the signed cut"})
        except H1["RpcError"] as error:
            require(error.data.get("code") in ("forbidden", "not_found"), "old author reported the wrong refusal")
        else:
            require(False, "old author wrote under its reduced view-only grant")
        require(issue_row(c, row)["title"] == final, "valid pre-cut history was discarded after epoch rotation")
        return (f"fresh reader matched the exact {head[0]}-item old head and received the rotated-epoch marker; "
                f"sampled peak RSS {peak_rss} KiB and encrypted staging {peak_staged} bytes")
