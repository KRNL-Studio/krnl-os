#!/usr/bin/env python3
"""Exercise the production loopback controls against isolated SQLCipher profiles."""

import argparse
from concurrent.futures import ThreadPoolExecutor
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


def control(core, action, *, timeout=None, **args):
    return core.request("POST", "/api/sync", {"action": action, **args}, timeout=timeout)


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


def pair(a, b, device_name=None):
    offer = control(a, "pair_offer")["offer"]
    request = control(b, "pair_request", offer=offer, deviceName=device_name or b.name)["request"]
    challenge = control(a, "pair_challenge", request=request)["challenge"]
    answered = control(b, "pair_answer", challenge=challenge)
    confirmed = control(a, "pair_compare", answer=answered["answer"])
    assert answered["code"] == confirmed["code"]
    approval = control(a, "pair_approve", code=confirmed["code"])["approval"]
    control(b, "pair_accept", approval=approval)


def invite(a, b, invitation):
    request = control(b, "accept", invitation=invitation, personName="New Member", deviceName="Second device")["request"]
    assert not control(b, "acknowledge_words")["status"]["recoveryWordsPending"]
    welcome = control(a, "accept", request=request)["welcome"]
    assert control(a, "accept", request=request)["welcome"] == welcome
    control(b, "accept", welcome=welcome)
    assert control(b, "status")["status"]["state"] == "catching_up"


def recover(a, b, words):
    recovery = control(a, "recovery_info")["recovery"]
    request = control(b, "recover", recovery=recovery, recoveryWords=words, deviceName=b.name)["request"]
    welcome = control(a, "recover", request=request)["welcome"]
    control(b, "recover", welcome=welcome)


def exchange_addrs(a, b, timeout):
    addresses = {
        core: eventually("signed endpoint", lambda: control(core, "status")["status"]["address"], min(timeout, 30))
        for core in (a, b)
    }

    def attach(owner, peer):
        control(owner, "peer", address=addresses[peer])
        return True

    for owner, peer in ((a, b), (b, a)):
        eventually(f"{owner.name} to register {peer.name}", lambda: attach(owner, peer), min(timeout, 20))


def settings_catch_up(cores):
    started = time.monotonic()
    deadline = started + 45
    transitions = []

    def poll(core):
        try:
            state = control(core, "status", timeout=max(0.1, deadline - time.monotonic()))["status"]["state"]
        except (HarnessError, TimeoutError):
            state = "status_unavailable"
        return core.name, state

    with ThreadPoolExecutor(max_workers=len(cores)) as pool:
        while time.monotonic() < deadline:
            states = dict(pool.map(poll, cores))
            if all(state == "up_to_date" for state in states.values()):
                return time.monotonic() - started
            if not transitions or states != transitions[-1]:
                transitions.append(states)
            time.sleep(min(2.5, max(0, deadline - time.monotonic())))
    raise AssertionError(f"Settings catch-up exceeded 45 seconds: {transitions}")


def quiescent(cores, timeout):
    eventually(
        "all replicas to finish a pull round",
        lambda: all(control(core, "status")["status"]["state"] == "up_to_date" for core in cores),
        timeout,
    )


def world(harness, args, first_enrollment):
    a, b = harness.a, harness.b
    owner = a.sign_in(name="Sync Owner")
    workspace = a.rpc("mutation", "workspaces:create", {"name": "Shared"})
    project = a.rpc("mutation", "projects:create", {"workspaceId": workspace, "name": "Follow-ups"})
    people = {"workspaceId": workspace}
    if first_enrollment is invite:
        source_member = a.rpc("query", "members:list", people)[0]["member"]
        original_issue = a.rpc("mutation", "issues:create", {
            "projectId": project, "title": "Before sync", "status": "todo", "priority": 2,
            "assigneeId": source_member["_id"],
        })["id"]
    enroll(harness, a)
    created = control(a, "create", workspaceId=workspace, deviceName="First device")
    words = created["recoveryWords"]
    assert len(words.split()) == 24 and created["status"]["recoveryWordsPending"]
    print("PASS: workspace owner created a signed source")

    assert control(a, "status")["status"]["recoveryWordsPending"]
    harness.restart(a)
    status = control(a, "status")
    assert status["status"]["recoveryWordsPending"]
    assert "recoveryWords" not in status and "recoveryWords" not in status["status"]
    assert refuses_unauthenticated_words(a)
    assert control(a, "read_pending_words")["recoveryWords"] == words
    assert not control(a, "acknowledge_words")["status"]["recoveryWordsPending"]
    assert not control(a, "status")["status"]["recoveryWordsPending"]
    eventually("source to catch up", lambda: control(a, "status")["status"]["state"] == "up_to_date", args.timeout)

    if first_enrollment is invite:
        invitation = control(a, "invite")["invitation"]
        enroll(harness, b)
        invite(a, b, invitation)
    else:
        enroll(harness, b)
        pair(a, b, device_name="Second device")
    print("PASS: opt-in persisted and both fresh profiles had no sync endpoint")
    exchange_addrs(a, b, args.timeout)
    elapsed = settings_catch_up((a, b))
    assert a.rpc("query", "users:me")["_id"] == owner
    b_identity = b.rpc("query", "users:me")
    b_user = b_identity["_id"]
    assert (b_user == owner) == (first_enrollment is pair)
    left, right = (control(core, "status")["status"] for core in (a, b))
    assert left["personId"] and right["personId"]
    assert left["userId"] == owner and right["userId"] == b_user
    assert (left["personId"] == right["personId"]) == (first_enrollment is pair)
    print(f"PASS: both Settings reached up_to_date in {elapsed:.1f}s before app writes with the expected signed users")

    def create(core, title, **fields):
        return core.rpc("mutation", "issues:create", {
            "projectId": project, "title": title, "status": "todo", "priority": 2, **fields,
        })["id"]

    def has(core, issue, title):
        row = core.rpc("query", "issues:get", {"issueId": issue})
        return row and row["issue"]["title"] == title

    def b_member(core):
        rows = core.rpc("query", "members:list", people)
        return next(row for row in rows if row["member"].get("userId") == b_user)

    admitted = b_member(a)
    member = admitted["member"]
    if first_enrollment is invite:
        seeded = b.rpc("query", "issues:get", {"issueId": original_issue})
        assert seeded["assignee"]["_id"] == source_member["_id"]
        assert seeded["creator"]["_id"] == source_member["_id"]
        assert member == b_member(b)["member"]
        assert member["role"] == "member" and member["name"] == "New Member"
        assert b_identity["name"] == "New Member"
        assert any(grant.get("projectId") == project and grant["perms"]["issues"] == "edit"
                   for grant in admitted["grants"])
        assert a.rpc("query", "members:mentionable", people) == b.rpc("query", "members:mentionable", people)
    title = "Change from the first device"
    assignment = {"assigneeId": member["_id"]} if first_enrollment is invite else {}
    issue = create(a, title, **assignment)

    def issue_on_b():
        rows = b.rpc("query", "issues:list", {"projectId": project})["rows"]
        return any(row["issue"]["_id"] == issue and row["issue"]["title"] == title for row in rows)

    eventually("source issue on the second device", issue_on_b, args.timeout)
    if first_enrollment is invite:
        received = b.rpc("query", "issues:get", {"issueId": issue})
        assert received["issue"]["assigneeId"] == received["assignee"]["_id"] == member["_id"]
    comment = "Reply from the second device"
    b.rpc("mutation", "issues:comment", {"issueId": issue, "body": comment})

    def comment_from_b():
        activity = a.rpc("query", "issues:activity", {
            "issueId": issue, "paginationOpts": {"cursor": None, "numItems": 20},
        })
        return any(
            line["entry"].get("body") == comment
            and line.get("author", {}).get("_id") == member["_id"]
            and line["author"].get("name") == member["name"]
            for line in activity["page"]
        )

    eventually("second device's comment and author on the source", comment_from_b, args.timeout)
    reverse = create(b, "Write from the second device")
    eventually("second device's issue on the source", lambda: has(a, reverse, "Write from the second device"), args.timeout)
    quiescent((a, b), args.timeout)
    print("PASS: issues crossed in both directions, the comment arrived under the signed author, and both replicas quiesced")
    if first_enrollment is invite:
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
            assert b_member(peer) == b_member(a)
        control(peer, "leave")
        status = control(peer, "status")["status"]
        assert status["state"] == "removed" and status["address"] is None
        harness.stop(peer)
        print(f"PASS: {name} device bound the same signed person to the same app user and stopped on leave")

    harness.restart(a)
    assert not control(a, "status")["status"]["recoveryWordsPending"]
    assert control(a, "read_pending_words")["recoveryWords"] is None
    print("PASS: pending words survived relaunch, required authentication, and stayed cleared after acknowledgement")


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
