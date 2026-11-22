#!/usr/bin/env python3
"""Remove an offline member or paired device through three production loopback cores."""

import argparse
import http.client
import json
from pathlib import Path
import runpy
import secrets
import shlex
import tempfile

lifecycle = runpy.run_path(str(Path(__file__).with_name("sync-lifecycle-acceptance.py")))
Harness = lifecycle["Harness"]
RpcError = lifecycle["h1"]["RpcError"]
control = lifecycle["control"]
enroll = lifecycle["enroll"]
eventually = lifecycle["eventually"]
exchange_addrs = lifecycle["exchange_addrs"]
invite = lifecycle["invite"]
pair = lifecycle["pair"]


def status(core):
    return control(core, "status")["status"]


def issue(core, project, title):
    return core.rpc("mutation", "issues:create", {
        "projectId": project, "title": title, "status": "todo", "priority": 2,
    })["id"]


def sees(core, row, title):
    answer = core.rpc("query", "issues:get", {"issueId": row})
    return answer is not None and answer["issue"]["title"] == title


def assert_terminal_write(core, project):
    connection = http.client.HTTPConnection("127.0.0.1", core.port, timeout=core._timeout)
    try:
        request = {"calls": [{
            "kind": "mutation", "path": "issues:create",
            "args": {"projectId": project, "title": "Writing from a retired device", "status": "todo", "priority": 2},
        }]}
        connection.request("POST", "/api/rpc", json.dumps(request), {
            "Content-Type": "application/json", "Authorization": f"Bearer {core._token}",
        })
        with connection.getresponse() as response:
            assert response.status == 503 and json.load(response) == {"error": "sync_profile_unavailable"}
    finally:
        connection.close()


def scenario(harness, device_only, removal_control):
    owner, remaining = harness.a, harness.b
    removed = harness.add_core("retired")
    owner_id = owner.sign_in(name="Workspace Owner")
    workspace = owner.rpc("mutation", "workspaces:create", {"name": "Removal"})
    project = owner.rpc("mutation", "projects:create", {"workspaceId": workspace, "name": "Frontier"})
    enroll(harness, owner)
    control(owner, "create", workspaceId=workspace, deviceName="authority")
    eventually("owner activation", lambda: status(owner)["state"] == "up_to_date", harness.timeout)

    for peer in (remaining, removed):
        enroll(harness, peer)
        if peer == removed and device_only:
            pair(owner, peer, device_name=removed.name)
        else:
            invite(owner, peer, control(owner, "invite")["invitation"])
        exchange_addrs(owner, peer, harness.timeout)
        if peer == removed:
            exchange_addrs(remaining, removed, harness.timeout)
        eventually(f"{peer.name} activation", lambda: status(peer)["state"] == "up_to_date", harness.timeout)

    retired_user = status(removed)["userId"]
    assert (retired_user == owner_id) == device_only
    people = {"workspaceId": workspace}

    def member(core):
        rows = core.rpc("query", "members:list", people)
        return next((row["member"] for row in rows if row["member"].get("userId") == retired_user), None)

    row = eventually("the projected member on every peer", lambda: member(owner) if member(remaining) else None,
                     harness.timeout)
    target = {"memberId": row["_id"]}
    try:
        remaining.rpc("mutation", "members:remove", target)
    except RpcError as error:
        assert error.data["code"] == "unavailable"
    else:
        raise AssertionError("a non-authority profile removed a signed member")

    retained_title, speculative_title = "Accepted before the cut", "Applied beyond the cut"
    retained = issue(removed, project, retained_title)
    eventually("accepted issue on both surviving cores", lambda: (
        sees(owner, retained, retained_title) and sees(remaining, retained, retained_title)), harness.timeout)
    print("PASS: all three cores activated and the removed author's accepted write reached both peers")

    # A paused endpoint cannot pull the suffix. Restart the other endpoints with
    # an empty hint for A, so stale loopback sockets cannot delay every B–C round.
    owner_endpoint = status(owner)["address"]["id"]
    control(owner, "pause", paused=True)
    for peer in (remaining, removed):
        control(peer, "peer", address={"id": owner_endpoint, "addrs": []})
        harness.restart(peer)
    exchange_addrs(remaining, removed, harness.timeout)
    eventually("isolated author's API to reactivate", lambda: removed.rpc("query", "users:me"), harness.timeout)
    removed.rpc("mutation", "issues:update", {"issueId": retained, "title": speculative_title})
    eventually("speculative suffix applied on the remaining core",
               lambda: sees(remaining, retained, speculative_title), harness.timeout)
    assert sees(owner, retained, retained_title)
    harness.stop(removed)
    if device_only:
        devices = control(owner, "devices")["devices"]
        device = next(device for device in devices if device["name"] == removed.name and not device["local"])
        first = control(owner, "revoke_device", deviceId=device["deviceId"])["removal"]
        assert control(owner, "revoke_device", deviceId=device["deviceId"])["removal"] == first
    elif removal_control:
        control(owner, "remove_member", **target)
        control(owner, "remove_member", **target)
    else:
        op = "acceptance-remove-member-0001"
        assert owner.rpc("mutation", "members:remove", target, op_id=op) is None
        assert owner.rpc("mutation", "members:remove", target, op_id=op) is None
    assert (member(owner) is not None) == device_only
    assert sees(owner, retained, retained_title)

    replacement = issue(owner, project, "Written after rotation")
    control(owner, "pause", paused=False)
    exchange_addrs(owner, remaining, harness.timeout)
    eventually("remaining peer repairs the suffix and reads the new epoch", lambda: (
        sees(remaining, retained, retained_title) and sees(remaining, replacement, "Written after rotation")),
        harness.timeout)
    assert (member(remaining) is not None) == device_only
    print("PASS: the owner retained the pre-cut issue, and the remaining peer withdrew its extra edit and read a new write")

    harness.stop(owner)
    harness.restart(removed)
    control(removed, "peer", address=status(remaining)["address"])
    terminal = eventually("offline device to receive its removal", lambda: (
        current if (current := status(removed))["state"] == "removed" else None), harness.timeout)
    assert terminal["address"] is None
    assert_terminal_write(removed, project)
    harness.restart(removed)
    assert status(removed)["state"] == "removed" and status(removed)["address"] is None
    assert_terminal_write(removed, project)
    print("PASS: the offline device learned its signed removal from the remaining member, stopped accepting app writes, and stayed removed after restart")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--core", type=Path, required=True)
    parser.add_argument("--scratch", type=Path, required=True)
    parser.add_argument("--timeout", type=float, default=90)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--device", action="store_true", help="revoke a paired owner device")
    mode.add_argument("--member-control", action="store_true", help="remove through the local control")
    args = parser.parse_args()
    args.scratch.mkdir(exist_ok=True, parents=True)
    tempfile.tempdir = str(args.scratch)
    launch_dir = Path(tempfile.mkdtemp(prefix="krnl-removal-launch-"))
    launcher = launch_dir / "launch-core"
    launcher.write_text(f'#!/bin/sh\nKRNL_SYNC_ROLLOUT=1 exec {shlex.quote(str(args.core.resolve(strict=True)))} "$@"\n')
    launcher.chmod(0o700)
    roots = {}

    def launch_args(core):
        return ("--sync-loopback", "--device-root-hex", roots.setdefault(core.name, secrets.token_hex(32)))

    with Harness(launcher, timeout=args.timeout, keep=True, launch_args=launch_args) as harness:
        scenario(harness, args.device, args.member_control)


if __name__ == "__main__":
    main()
