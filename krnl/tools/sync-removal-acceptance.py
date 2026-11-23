#!/usr/bin/env python3
"""Remove an offline member or paired device through three production loopback cores."""

import argparse
import http.client
import json
import os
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
            body = json.load(response)
            assert response.status == 503 and body.get("error") == "sync_profile_unavailable", (response.status, body)
            assert body.get("state", "removed") == "removed", body
    finally:
        connection.close()


def setup(harness, device_only=False):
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

    return owner, remaining, removed, owner_id, workspace, project


def member_for(core, workspace, user):
    rows = core.rpc("query", "members:list", {"workspaceId": workspace})
    return next((row["member"] for row in rows if row["member"].get("userId") == user), None)


def scenario(harness, device_only, removal_control, bulk):
    owner, remaining, removed, owner_id, workspace, project = setup(harness, device_only)
    retired_user = status(removed)["userId"]
    assert (retired_user == owner_id) == device_only

    def member(core):
        return member_for(core, workspace, retired_user)

    row = eventually("the projected member on every peer", lambda: member(owner) if member(remaining) else None,
                     harness.timeout)
    target = {"memberId": row["_id"]}
    try:
        remaining.rpc("mutation", "members:remove", target)
    except RpcError as error:
        assert error.data["code"] == "unavailable"
    else:
        raise AssertionError("a non-authority profile removed a signed member")

    retired_key = None
    retired_agent = "codex@retired"
    if bulk:
        owner.rpc("mutation", "members:setRole", {**target, "role": "admin"})
        eventually("retiring profile projects the administrator role",
                   lambda: (member(removed) or {}).get("role") == "admin", harness.timeout)
        retired_key = removed.rpc("mutation", "keys:create", {
            "workspaceId": workspace, "label": "Retiring runner",
        })["key"]
        agent_call(removed, retired_key, retired_agent, "checkin", {})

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
    elif bulk:
        self_id = member_for(owner, workspace, owner_id)["_id"]
        ids = {"workspaceId": workspace, "memberIds": [target["memberId"], self_id, target["memberId"]]}
        op = "acceptance-bulk-removal-0001"
        expected = {"done": 1, "skipped": [{"id": self_id, "reason": "that’s you: leave in General instead"}]}
        assert owner.rpc("mutation", "members:removeMany", ids, op_id=op) == expected
        assert owner.rpc("mutation", "members:removeMany", ids, op_id=op) == expected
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
    if retired_key:
        result = agent_call(removed, retired_key, retired_agent, "checkin", {}, expected=503)
        assert result.get("error") == "sync_profile_unavailable", result
        print("PASS: the formerly working runner key cannot use the restarted terminal profile")
    print("PASS: the offline device learned its signed removal from the remaining member, stopped accepting app writes, and stayed removed after restart")



def verify_view_only(core, project, row):
    if core.rpc("query", "issues:get", {"issueId": row}) is None:
        return False
    try:
        core.rpc("mutation", "issues:update", {"issueId": row, "title": "Visible through the project grant"})
    except RpcError as error:
        assert error.data["code"] == "forbidden", error.data
        return True
    return False


def access_changes(harness):
    owner, member, witness, _, workspace, project = setup(harness)
    user = status(member)["userId"]
    target = eventually("member projected", lambda: member_for(owner, workspace, user), harness.timeout)["_id"]
    row = issue(owner, project, "Visible through the project grant")
    perms = {"issues": "view", "chat": "none", "docs": "none", "boards": "none", "agents": "none"}
    owner.rpc("mutation", "members:setAccess", {"memberId": target, "projectId": project, "perms": perms})
    eventually("the project grant allows reads and refuses writes",
               lambda: verify_view_only(member, project, row), harness.timeout)
    wide = {"memberId": target, "perms": {**perms, "issues": "edit"}}
    owner.rpc("mutation", "members:setAccess", wide, op_id="work-wide-grant-up-0001")

    def edit_when_allowed(title):
        try:
            member.rpc("mutation", "issues:update", {"issueId": row, "title": title})
            return True
        except RpcError as error:
            assert error.data["code"] in ("forbidden", "unavailable"), error.data
            return False

    eventually("workspace grant supplies project edit access",
               lambda: edit_when_allowed("Written with workspace access"), harness.timeout)
    eventually("third core sees workspace-granted edit",
               lambda: sees(witness, row, "Written with workspace access"), harness.timeout)
    lower = {"memberId": target, "perms": None}
    owner.rpc("mutation", "members:setAccess", lower, op_id="work-wide-grant-down-001")
    owner.rpc("mutation", "members:setAccess", lower, op_id="work-wide-grant-down-001")
    eventually("project view survives removal of wide edit access",
               lambda: verify_view_only(member, project, row), harness.timeout)
    print("PASS: a workspace-wide grant added edit rights, and lowering it preserved project-only view access")

    owner.rpc("mutation", "members:setRole", {"memberId": target, "role": "admin"}, op_id="raise-work-role-0001")
    eventually("promoted admin can write", lambda: edit_when_allowed("Written as admin"), harness.timeout)
    eventually("third core sees admin's write", lambda: sees(witness, row, "Written as admin"), harness.timeout)
    owner.rpc("mutation", "members:setRole", {"memberId": target, "role": "member"}, op_id="lower-work-role-0001")
    owner.rpc("mutation", "members:setRole", {"memberId": target, "role": "member"}, op_id="lower-work-role-0001")
    eventually("admin route withdrawn and project view restored",
               lambda: verify_view_only(member, project, row), harness.timeout)
    replacement = issue(witness, project, "Written by an unaffected member")
    eventually("downgraded member reads unaffected member's writes",
               lambda: sees(member, replacement, "Written by an unaffected member"), harness.timeout)
    print("PASS: raising and lowering the workspace role changed both app and signed write access on three cores")


def leave_workspace(harness):
    owner, witness, leaving, _, workspace, project = setup(harness)
    user = status(leaving)["userId"]
    before = issue(leaving, project, "Written before leaving")
    eventually("owner and third core read the departing member's edit",
               lambda: sees(owner, before, "Written before leaving") and sees(witness, before, "Written before leaving"),
               harness.timeout)
    assert leaving.rpc("mutation", "members:leave", {"workspaceId": workspace}, op_id="signed-leave-accept-0001") is None
    eventually("third core projects self-leave", lambda: member_for(witness, workspace, user) is None, harness.timeout)
    harness.stop(owner)
    eventually("leaving endpoint learns the signed removal",
               lambda: status(leaving)["state"] == "removed", harness.timeout)
    assert_terminal_write(leaving, project)
    assert sees(witness, before, "Written before leaving")
    print("PASS: a member left through the app and both remaining cores retained their accepted contribution")


def agent_call(core, key, agent, action, args, expected=200):
    connection = http.client.HTTPConnection("127.0.0.1", core.port, timeout=core._timeout)
    try:
        connection.request("POST", "/api/agent", json.dumps({"agent": agent, "action": action, "args": args}), {
            "Content-Type": "application/json", "Authorization": f"Bearer {key}",
        })
        with connection.getresponse() as response:
            result = json.load(response)
            assert response.status == expected, (action, response.status, result)
            return result
    finally:
        connection.close()


def agent_removal(harness):
    owner, witness, removed, _, workspace, project = setup(harness)
    target_user = status(removed)["userId"]
    target = eventually("member projected", lambda: member_for(owner, workspace, target_user), harness.timeout)
    key = owner.rpc("mutation", "keys:create", {"workspaceId": workspace, "label": "Acceptance agent"})["key"]
    caller, retired_agent = "codex@authority", "claude@authority"
    for name in (caller, retired_agent):
        agent_call(owner, key, name, "checkin", {})
    args = {"member": retired_agent, "confirm": retired_agent}
    reply = agent_call(owner, key, caller, "member_remove", args)
    assert "error" not in reply and agent_call(owner, key, caller, "member_remove", args) == reply
    agent_call(owner, key, retired_agent, "checkin", {}, expected=403)

    args = {"member": target["_id"], "confirm": target["name"]}
    reply = agent_call(owner, key, caller, "member_remove", args)
    assert "error" not in reply and agent_call(owner, key, caller, "member_remove", args) == reply
    eventually("remaining peer receives agent-authored removal",
               lambda: member_for(witness, workspace, target_user) is None, harness.timeout)
    harness.stop(owner)
    eventually("terminal state after agent-authored removal", lambda: status(removed)["state"] == "removed", harness.timeout)
    assert_terminal_write(removed, project)
    print("PASS: the authority's agent retired an agent identity and removed a human through member_remove")

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--core", type=Path, required=True)
    parser.add_argument("--scratch", type=Path, required=True)
    parser.add_argument("--timeout", type=float, default=90)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--device", action="store_true", help="revoke a paired owner device")
    mode.add_argument("--member-control", action="store_true", help="remove through the local control")
    mode.add_argument("--bulk", action="store_true", help="remove through the app's bulk operation")
    mode.add_argument("--access", action="store_true", help="raise and lower grants and roles")
    mode.add_argument("--leave", action="store_true", help="leave as a signed workspace member")
    mode.add_argument("--agent", action="store_true", help="retire identities through the agent API")
    args = parser.parse_args()
    args.scratch.mkdir(exist_ok=True, parents=True)
    tempfile.tempdir = str(args.scratch)
    launch_dir = Path(tempfile.mkdtemp(prefix="krnl-removal-launch-"))
    launcher = launch_dir / "launch-core"
    trace = shlex.quote(os.environ.get("RUST_LOG", "warn"))
    launcher.write_text(
        f'#!/bin/sh\nRUST_LOG={trace} KRNL_SYNC_ROLLOUT=1 exec {shlex.quote(str(args.core.resolve(strict=True)))} "$@"\n'
    )
    launcher.chmod(0o700)
    roots = {}

    def launch_args(core):
        return ("--sync-loopback", "--device-root-hex", roots.setdefault(core.name, secrets.token_hex(32)))

    with Harness(launcher, timeout=args.timeout, keep=True, launch_args=launch_args) as harness:
        if args.access:
            access_changes(harness)
        elif args.leave:
            leave_workspace(harness)
        elif args.agent:
            agent_removal(harness)
        else:
            scenario(harness, args.device, args.member_control, args.bulk)


if __name__ == "__main__":
    main()
