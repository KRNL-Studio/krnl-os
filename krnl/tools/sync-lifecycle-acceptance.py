#!/usr/bin/env python3
"""Exercise the production loopback controls against isolated SQLCipher profiles."""

import argparse
import http.client
import json
from queue import Empty
import re
from pathlib import Path
import runpy
import secrets
import shlex
import tempfile
import time

h1 = runpy.run_path(str(Path(__file__).with_name("sync-harness.py")))
HarnessError = h1["HarnessError"]


class NativeCore(h1["Core"]):
    def _ready(self, startup):
        try:
            line = startup.get(timeout=self._timeout)
        except Empty:
            raise HarnessError(f"{self.name}: no startup announcement (see {self.log})") from None
        try:
            launch = json.loads(line)
            address = re.fullmatch(r"http://127\.0\.0\.1:([0-9]{1,5})", launch["url"])
            port = int(address[1]) if address else 0
            token = launch["token"]
            if not 0 < port <= 65535 or not isinstance(token, str) or not token:
                raise ValueError
        except (TypeError, ValueError, KeyError):
            raise HarnessError(f"{self.name}: invalid startup announcement (see {self.log})") from None
        self.port, self._token = port, token
        health = self.request("GET", "/api/health")
        if health.get("ok") is not True or health.get("people"):
            raise HarnessError(f"{self.name}: the lifecycle suite needs a healthy production core")


class Harness(h1["Harness"]):
    def add_core(self, name):
        if not self._active or not re.fullmatch(r"[a-z][a-z0-9-]*", name) or name in self.cores:
            raise ValueError(f"invalid core name or inactive harness: {name!r}")
        core = NativeCore(name, self.root / name, self.binary, self.timeout)
        self.cores[name] = core
        return self._start(core)


def control(core, action, **args):
    return core.request("POST", "/api/sync", {"action": action, **args})


def refuses_unauthenticated_words(core):
    connection = http.client.HTTPConnection("127.0.0.1", core.port, timeout=core._timeout)
    try:
        connection.request("POST", "/api/sync", '{"action":"read_pending_words"}',
                           {"Content-Type": "application/json"})
        with connection.getresponse() as response:
            return response.status == 401 and json.load(response) == {"error": "unauthorized"}
    finally:
        connection.close()


def eventually(description, check, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            result = check()
            if result:
                return result
        except HarnessError:
            pass
        time.sleep(0.1)
    raise AssertionError(f"timed out waiting for {description}")


def enroll(harness, core):
    assert control(core, "status")["status"]["address"] is None
    assert control(core, "opt_in")["status"]["restartRequired"] is True
    assert control(core, "status")["status"]["address"] is None
    harness.restart(core)
    status = control(core, "status")["status"]
    assert status["optedIn"] and status["state"] == "off" and status["address"] is None


def pair(a, b):
    offer = control(a, "pair_offer")["offer"]
    request = control(b, "pair_request", offer=offer, deviceName=b.name)["request"]
    challenge = control(a, "pair_challenge", request=request)["challenge"]
    answered = control(b, "pair_answer", challenge=challenge)
    confirmed = control(a, "pair_compare", answer=answered["answer"])
    assert answered["code"] == confirmed["code"]
    approval = control(a, "pair_approve", code=confirmed["code"])["approval"]
    control(b, "pair_accept", approval=approval)


def invite(a, b):
    invitation = control(a, "invite")["invitation"]
    request = control(b, "accept", invitation=invitation, personName="New Member", deviceName=b.name)["request"]
    welcome = control(a, "accept", request=request)["welcome"]
    assert control(a, "accept", request=request)["welcome"] == welcome
    control(b, "accept", welcome=welcome)


def recover(a, b, words):
    recovery = control(a, "recovery_info")["recovery"]
    request = control(b, "recover", recovery=recovery, recoveryWords=words, deviceName=b.name)["request"]
    welcome = control(a, "recover", request=request)["welcome"]
    control(b, "recover", welcome=welcome)


def exchange_addrs(a, b, timeout):
    for owner, peer in ((a, b), (b, a)):
        address = eventually("signed endpoint", lambda: control(peer, "status")["status"]["address"], timeout)
        control(owner, "peer", address=address)


def quiescent(cores, timeout):
    eventually(
        "all replicas to finish a pull round",
        lambda: all(control(core, "status")["status"]["state"] == "up_to_date" for core in cores),
        timeout,
    )


def world(harness, args, first_enrollment):
    a, b = harness.a, harness.b
    owner = a.sign_in()
    workspace = a.rpc("mutation", "workspaces:create", {"name": "Shared"})
    project = a.rpc("mutation", "projects:create", {"workspaceId": workspace, "name": "Follow-ups"})
    if first_enrollment is invite:
        source_member = a.rpc("query", "members:list", {"workspaceId": workspace})[0]["member"]
        original_issue = a.rpc("mutation", "issues:create", {
            "projectId": project, "title": "Before sync", "status": "todo", "priority": 2,
            "assigneeId": source_member["_id"],
        })["id"]
    enroll(harness, a)
    enroll(harness, b)
    print("PASS: opt-in persisted and both fresh profiles had no sync endpoint")
    created = control(a, "create", workspaceId=workspace, deviceName="Source")
    words = created["recoveryWords"]
    assert len(words.split()) == 24 and created["status"]["recoveryWordsPending"]
    print("PASS: workspace owner created a signed source")

    harness.restart(a)
    status = control(a, "status")
    assert status["status"]["recoveryWordsPending"]
    assert "recoveryWords" not in status and "recoveryWords" not in status["status"]
    assert refuses_unauthenticated_words(a)
    assert control(a, "read_pending_words")["recoveryWords"] == words
    assert not control(a, "acknowledge_words")["status"]["recoveryWordsPending"]
    harness.restart(a)
    assert not control(a, "status")["status"]["recoveryWordsPending"]
    assert control(a, "read_pending_words")["recoveryWords"] is None
    eventually("source to catch up", lambda: control(a, "status")["status"]["state"] == "up_to_date", args.timeout)
    print("PASS: pending words survived relaunch, required authentication, and stayed cleared after acknowledgement")

    first_enrollment(a, b)
    exchange_addrs(a, b, args.timeout)
    b_user = eventually("signed replica sign-in", lambda: b.rpc("query", "users:me"), args.timeout)["_id"]
    assert (b_user == owner) == (first_enrollment is pair)
    if first_enrollment is pair:
        assert control(a, "status")["status"]["personId"] == control(b, "status")["status"]["personId"]
    print("PASS: replica activated with the expected signed app user")

    def create(core, title):
        return core.rpc("mutation", "issues:create", {
            "projectId": project, "title": title, "status": "todo", "priority": 2
        })["id"]

    def has(core, issue, title):
        row = core.rpc("query", "issues:get", {"issueId": issue})
        return row and row["issue"]["title"] == title

    for writer, reader in ((a, b), (b, a)):
        title = f"Write from {writer.name}"
        issue = create(writer, title)
        eventually(title, lambda: has(reader, issue, title), args.timeout)
    quiescent((a, b), args.timeout)
    print("PASS: ordinary writes crossed in both directions and both replicas quiesced")

    if first_enrollment is invite:
        assert control(a, "status")["status"]["personId"] != control(b, "status")["status"]["personId"]

        def new_member(core):
            rows = core.rpc("query", "members:list", {"workspaceId": workspace})
            return next(row for row in rows if row["member"].get("userId") == b_user)

        seeded = b.rpc("query", "issues:get", {"issueId": original_issue})
        assert seeded["assignee"]["_id"] == source_member["_id"]
        assert seeded["creator"]["_id"] == source_member["_id"]
        admitted = new_member(a)
        member = admitted["member"]
        assert member == new_member(b)["member"]
        assert member["role"] == "member" and member["name"] == "New Member"
        assert b.rpc("query", "users:me")["name"] == "New Member"
        assert any(grant.get("projectId") == project and grant["perms"]["issues"] == "edit"
                   for grant in admitted["grants"])
        people = {"workspaceId": workspace}
        assert a.rpc("query", "members:mentionable", people) == b.rpc("query", "members:mentionable", people)
        assigned = a.rpc("mutation", "issues:create", {
            "projectId": project, "title": "Assigned to the new member", "status": "todo",
            "priority": 2, "assigneeId": member["_id"],
        })["id"]

        def assigned_to_b():
            row = b.rpc("query", "issues:get", {"issueId": assigned})
            return (row and row["issue"].get("assigneeId") == member["_id"]
                    and row.get("assignee", {}).get("_id") == member["_id"])

        eventually("new member's assignment", assigned_to_b, args.timeout)
        b.rpc("mutation", "issues:comment", {"issueId": assigned, "body": "New member reply"})

        def comment_from_b():
            activity = a.rpc("query", "issues:activity", {
                "issueId": assigned, "paginationOpts": {"cursor": None, "numItems": 20},
            })
            return any(
                line["entry"].get("body") == "New member reply"
                and line.get("author", {}).get("_id") == member["_id"]
                and line["author"].get("name") == "New Member"
                for line in activity["page"]
            )

        eventually("new member's comment and author", comment_from_b, args.timeout)
        quiescent((a, b), args.timeout)
        print("PASS: a distinct member signed in, appeared on both cores, received an assignment, and authored a comment")

    harness.stop(b)
    after = create(a, "After restart")
    eventually("offline retry", lambda: control(a, "status")["status"]["state"] == "offline_retrying", args.timeout)
    harness.restart(b)
    exchange_addrs(a, b, args.timeout)
    eventually("restart catch-up", lambda: has(b, after, "After restart"), args.timeout)
    assert b.rpc("query", "users:me")["_id"] == b_user
    control(b, "pause", paused=True)
    assert control(b, "status")["status"]["address"] is None
    control(b, "pause", paused=False)
    exchange_addrs(a, b, args.timeout)
    print("PASS: failed peer retried and an enrolled profile resumed on restart")

    for name, enrollment in (("paired", pair), ("recovered", lambda a, c: recover(a, c, words))):
        peer = harness.add_core(name)
        enroll(harness, peer)
        enrollment(a, peer)
        exchange_addrs(a, peer, args.timeout)
        assert eventually(f"{name} sign-in", lambda: peer.rpc("query", "users:me"), args.timeout)["_id"] == owner
        assert control(peer, "status")["status"]["personId"] == control(a, "status")["status"]["personId"]
        if first_enrollment is invite:
            assert new_member(peer) == new_member(a)
        control(peer, "leave")
        status = control(peer, "status")["status"]
        assert status["state"] == "removed" and status["address"] is None
        harness.stop(peer)
        print(f"PASS: {name} device bound the same signed person to the same app user and stopped on leave")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--core", type=Path, required=True)
    parser.add_argument("--scratch", type=Path, required=True)
    parser.add_argument("--timeout", type=float, default=90)
    parser.add_argument("--pair-first", action="store_true", help="exercise the same runtime with pairing as the first enrollment")
    args = parser.parse_args()
    args.scratch.mkdir(exist_ok=True, parents=True)
    tempfile.tempdir = str(args.scratch)
    directory = Path(tempfile.mkdtemp(prefix="krnl-lifecycle-launch-"))
    launcher = directory / "launch-core"
    launcher.write_text(f'#!/bin/sh\nKRNL_SYNC_ROLLOUT=1 exec {shlex.quote(str(args.core.resolve(strict=True)))} "$@"\n')
    launcher.chmod(0o700)
    roots = {}

    def launch_args(core):
        return ("--sync-loopback", "--device-root-hex", roots.setdefault(core.name, secrets.token_hex(32)))

    with Harness(launcher, timeout=args.timeout, keep=True, launch_args=launch_args) as harness:
        world(harness, args, pair if args.pair_first else invite)


if __name__ == "__main__":
    main()
