#!/usr/bin/env python3
"""Exercise API writes through two enrolled loopback cores using the H1 process harness."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.client
import json
from pathlib import Path
import runpy
import tempfile
import time
from urllib.parse import urlsplit

h1 = runpy.run_path(str(Path(__file__).with_name("sync-harness.py")))
Harness = h1["Harness"]
RpcError = h1["RpcError"]
remaining = h1["_remaining"]


class Loopback:
    """Pull explicitly, so flush includes every round and partition stops both endpoints."""

    def __init__(self):
        self.addresses = {}
        self.idle = set()

    @staticmethod
    def request(core, action, *, timeout, **args):
        return core.request("POST", "/api/test/sync", {"action": action, **args}, timeout=timeout)

    def set_partitioned(self, a, b, blocked, *, timeout):
        deadline = time.monotonic() + timeout
        self.idle.clear()
        for core in (a, b):
            if blocked:
                self.request(core, "stop", timeout=remaining(deadline, "shutdown"))
                self.addresses.pop(core.name, None)
            else:
                self.addresses[core.name] = self.request(core, "start", timeout=remaining(deadline, "start"))

    def flush(self, cores, *, timeout):
        deadline = time.monotonic() + timeout
        self.idle.clear()
        while True:
            progressed = False
            for core in cores:
                while True:
                    result = self.request(core, "seal", timeout=remaining(deadline, "seal"))
                    progressed |= result["sealed"] > 0
                    if result["idle"]:
                        break
            for core in cores:
                if core.name not in self.addresses:
                    continue
                peers = ((name, address) for name, address in self.addresses.items() if name != core.name)
                for _, address in peers:
                    while True:
                        result = self.request(core, "pull", peer=address, timeout=remaining(deadline, "pull"))
                        progressed |= result["committed"] > 0
                        if not result["more"]:
                            break
            if not progressed:
                self.idle.update(core.name for core in cores)
                return

    def status(self, core, *, timeout):
        return {"idle": core.name in self.idle}


def scenario(binary, scratch, timeout, knowledge, authority=False):
    tempfile.tempdir = str(scratch)
    transport = Loopback()
    with Harness(binary, timeout=timeout, keep=True, transport=transport,
                 sync_profile=True) as harness:
        a, b = harness.a, harness.b

        def control(core, action, **args):
            return transport.request(core, action, timeout=timeout, **args)

        a_user = a.sign_in()
        workspace = a.rpc("mutation", "workspaces:create", {"name": "Shared"})
        project = a.rpc("mutation", "projects:create", {"workspaceId": workspace, "name": "Follow-ups"})
        invite = control(a, "invite", workspace=workspace)
        join = control(b, "join", invite=invite)
        welcome = control(a, "enroll", workspace=workspace, project=project, join=join)
        control(b, "install", invite=invite, join=join, enrollment=welcome)
        b_user = b.rpc("query", "users:me")["_id"]
        assert a_user != b_user
        harness.heal()
        harness.flush()
        harness.wait_for_quiescence()
        print("PASS: enrolled two distinct app users and caught up over signed loopback transport")

        def create(core, title):
            return core.rpc("mutation", "issues:create", {
                "projectId": project, "title": title, "status": "todo", "priority": 2
            })["id"]

        def title(core, issue):
            row = core.rpc("query", "issues:get", {"issueId": issue})
            return row["issue"]["title"] if row else None

        issue_a = create(a, "A to B")
        issue_b = create(b, "B to A")
        harness.flush()
        harness.wait_for_quiescence()
        for core in (a, b):
            assert title(core, issue_a) == "A to B"
            assert title(core, issue_b) == "B to A"
        print("PASS: normal issue writes traveled in both directions and both APIs read them back")

        harness.partition()
        offline_a = create(a, "A offline")
        offline_b = create(b, "B offline")
        harness.flush()
        assert title(a, offline_a) == "A offline" and title(a, offline_b) is None
        assert title(b, offline_b) == "B offline" and title(b, offline_a) is None
        harness.heal()
        harness.flush()
        harness.wait_for_quiescence()
        for core in (a, b):
            assert title(core, offline_a) == "A offline"
            assert title(core, offline_b) == "B offline"
        print("PASS: both HTTP APIs stayed writable during partition and converged after heal")

        attachment_crosses_after_restart(harness, transport, workspace, project, timeout)

        if knowledge:
            replica_source_import(harness, workspace, project)
            metadata_and_placement(harness, workspace, project)
        if authority:
            replica_queue_race_and_partition(harness, workspace, project, a_user, b_user)


def raw_request(core, method, path, *, timeout, data=None, headers=None, status=200):
    connection = http.client.HTTPConnection("127.0.0.1", core.port, timeout=timeout)
    try:
        connection.request(method, path, data, headers or {})
        with connection.getresponse() as response:
            assert response.status == status, (core.name, method, response.status, status)
            return response.read()
    finally:
        connection.close()


def attachment_crosses_after_restart(harness, transport, workspace, project, timeout):
    a, b = harness.a, harness.b
    page = a.rpc("mutation", "docs:create", {
        "workspaceId": workspace, "projectId": project, "title": "Attachment transfer"
    })
    payload = bytes(range(251)) * 4181
    started = a.request("POST", "/api/attachments/start", {
        "docId": page, "name": "sync.bin", "contentType": "application/octet-stream",
        "size": len(payload), "sha256": hashlib.sha256(payload).hexdigest()
    }, timeout=timeout)
    base = f'/api/attachments/{started["uploadId"]}'
    def upload_request(method, suffix, data=None):
        headers = {"x-atlas-upload-key": started["uploadKey"], "Authorization": f"Bearer {a._token}"}
        return raw_request(a, method, f"{base}/{suffix}", timeout=timeout, data=data, headers=headers)

    chunk = started["chunkBytes"]
    assert chunk < len(payload) < 2 * chunk
    upload_request("PUT", "chunk/0", payload[:chunk])
    transport.request(a, "stop", timeout=timeout)
    harness.restart(a)
    transport.addresses[a.name] = transport.request(a, "start", timeout=timeout)
    upload_request("PUT", "chunk/0", payload[:chunk])
    upload_request("PUT", "chunk/1", payload[chunk:])
    attachment = json.loads(upload_request("POST", "finish"))
    storage = attachment["storageId"]
    harness.flush()
    assert b.rpc("query", "docs:get", {"docId": page})["doc"]["title"] == "Attachment transfer"

    def fetch():
        return transport.request(b, "fetchAttachment", timeout=timeout,
                                 storage=storage, peer=transport.addresses[a.name])["complete"]

    assert not fetch(), "a first part must stay staged"
    transport.request(b, "stop", timeout=timeout)
    harness.restart(b)
    transport.addresses[b.name] = transport.request(b, "start", timeout=timeout)
    for _ in range(8):
        if fetch():
            break
    else:
        raise AssertionError("the receiver did not resume bounded parts after restart")

    files = b.rpc("query", "filesAccess:list", {"docId": page})
    assert len(files) == 1 and files[0]["storageId"] == storage and files[0]["size"] == len(payload)
    url = urlsplit(files[0]["url"])
    path = url.path + ("?" + url.query if url.query else "")
    assert raw_request(b, "GET", path, timeout=timeout) == payload
    assert raw_request(b, "GET", path, timeout=timeout, headers={"Range": "bytes=31-103"}, status=206) == payload[31:104]
    print("PASS: resumable upload finished after restarting A, then B resumed transfer after restart")


def replica_source_import(harness, workspace, project):
    a, b = harness.a, harness.b
    # Both command clients need the current peer endpoint after the attachment restart.
    harness.flush()
    args = {"workspaceId": workspace, "projectId": project, "title": "Imported on the replica",
            "markdown": "A signed source", "sourceId": "wiki:replica-import", "sourceHash": "v1"}
    op = "replica-import-retry-0001"
    first = b.rpc("action", "knowledge:importDocument", args, op_id=op)
    page = first["docId"]
    assert a.rpc("query", "docs:get", {"docId": page})["doc"]["title"] == args["title"]
    assert b.rpc("query", "docs:get", {"docId": page}) is None
    assert b.rpc("action", "knowledge:importDocument", args, op_id=op)["docId"] == page
    assert a.rpc("action", "knowledge:importDocument", args)["docId"] == page
    harness.flush()
    assert b.rpc("query", "docs:get", {"docId": page})["doc"]["title"] == args["title"]
    print("PASS: a signed replica import and its retry used the same authority source page")


def replica_queue_race_and_partition(harness, workspace, project, a_user, b_user):
    a, b = harness.a, harness.b
    harness.flush()
    members = a.rpc("query", "members:list", {"workspaceId": workspace})
    member_ids = {row["member"]["userId"]: row["member"]["_id"] for row in members
                  if "userId" in row["member"]}

    def configure(title):
        issue_id = a.rpc("mutation", "issues:create", {"projectId": project, "title": title})["id"]
        a.rpc("mutation", "workQueue:configure", {"issueId": issue_id, "workerId": member_ids[b_user],
              "reviewerId": member_ids[a_user], "dependsOn": [], "budgetMinutes": 10, "maxAttempts": 2})
        return issue_id

    issue = configure("One queue attempt")

    def row(core, issue_id=issue):
        return core.rpc("query", "issues:get", {"issueId": issue_id})

    def refuse(core, path, args, *codes):
        try:
            core.rpc("mutation", path, args)
        except RpcError as error:
            assert isinstance(error.data, dict) and error.data.get("code") in codes, (path, error.data)
        else:
            raise AssertionError(f"{path} succeeded while it should have refused")

    def claim(op):
        return b.rpc("mutation", "workQueue:claim", {"issueId": issue, "revision": 1}, op_id=op)

    assert row(b) is None
    ids = ("queue-claim-signed-peer-1", "queue-claim-signed-peer-2")
    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = pool.map(claim, ids)
    assert first == second == claim(ids[0]) and first["revision"] == 2
    assert row(a)["issue"]["workQueue"]["attempts"] == 1 and row(b) is None
    refuse(a, "workQueue:claim", {"issueId": issue, "revision": 1}, "conflict", "forbidden")

    submit = {"issueId": issue, "revision": 2, "summary": "The worker completed one attempt",
              "pullRequest": "https://github.com/example/project/pull/1", "evidenceUrl": "https://example.com/result"}
    refuse(b, "workQueue:submit", {**submit, "revision": 1}, "conflict")
    refuse(b, "workQueue:recover", {"issueId": issue, "revision": 1, "cancel": True, "note": "Stale"}, "conflict")
    harness.partition()
    refuse(b, "workQueue:submit", submit, "unavailable")
    assert row(a)["issue"]["workQueue"]["state"] == "working" and row(b) is None
    harness.heal()
    harness.flush()
    b.rpc("mutation", "workQueue:submit", submit)
    a.rpc("mutation", "workQueue:review", {"issueId": issue, "revision": 3, "accept": True, "note": "Verified"})
    harness.flush()
    for core in (a, b):
        job = row(core)["issue"]["workQueue"]
        assert job["attempts"] == 1 and job["state"] == "accepted"

    canceled = configure("Cancel an unclaimed job")
    assert row(b, canceled) is None
    cancel = {"issueId": canceled, "revision": 1, "cancel": True, "note": "No longer required"}
    receipt = b.rpc("mutation", "workQueue:recover", cancel, op_id="queue-cancel-signed-peer-1")
    assert b.rpc("mutation", "workQueue:recover", cancel, op_id="queue-cancel-signed-peer-1") == receipt
    harness.flush()
    for core in (a, b):
        job = row(core, canceled)["issue"]["workQueue"]
        assert job["attempts"] == 0 and job["state"] == "canceled"
    print("PASS: replica queue uses one claim receipt, refuses stale and partitioned calls, and cancels on the authority")


def metadata_and_placement(harness, workspace, project):
    a, b = harness.a, harness.b

    def doc(title):
        return a.rpc("mutation", "docs:create", {"workspaceId": workspace, "projectId": project, "title": title})

    def metadata(core, page):
        return core.rpc("query", "knowledge:nativeMetadataState", {"docId": page})

    def set_metadata(core, page, state, **changes):
        return core.rpc("mutation", "knowledge:nativeMetadataWrite", {
            "docId": page, "baseToken": state["baseToken"], **changes
        })

    def shown(core, page):
        return core.rpc("query", "docs:get", {"docId": page})["doc"]

    page = doc("Metadata conflict")
    harness.wait_for_jobs()
    harness.flush()
    base_a, base_b = metadata(a, page), metadata(b, page)
    assert base_a == base_b
    harness.partition()
    set_metadata(a, page, base_a, tags=["source-tag"], reviewDueAt=1893456000000)
    set_metadata(b, page, base_b, tags=["replica-tag"])
    harness.heal()
    harness.flush()
    conflict = metadata(a, page)
    assert conflict == metadata(b, page) and len(conflict["conflicts"]["tags"]) == 2
    for core in (a, b):
        assert shown(core, page)["reviewDueAt"] == 1893456000000
    set_metadata(a, page, conflict, tags=["settled"], resolve=["tags"])
    harness.flush()
    for core in (a, b):
        assert metadata(core, page)["conflicts"] == {}
        assert shown(core, page)["tags"] == ["settled"]
    print("PASS: two offline metadata writes merged disjoint fields and resolved a same-field conflict")

    for delivery in ((a, b), (b, a)):
        left, right = doc("Left"), doc("Right")
        harness.wait_for_jobs()
        harness.flush()
        harness.partition()
        a.rpc("mutation", "knowledge:move", {"docId": left, "parentId": right})
        b.rpc("mutation", "knowledge:move", {"docId": right, "parentId": left})
        assert shown(a, left)["parentId"] == right and shown(b, right)["parentId"] == left
        harness.heal()
        harness.flush(delivery)
        parent_pair = tuple(shown(a, page).get("parentId") for page in (left, right))
        assert parent_pair == tuple(shown(b, page).get("parentId") for page in (left, right))
        assert parent_pair in ((None, left), (right, None))
    print("PASS: reciprocal offline page moves converged without a cycle in both delivery orders")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--core", required=True, type=Path)
    parser.add_argument("--scratch", required=True, type=Path, help="Directory that retains the two test profiles")
    parser.add_argument("--timeout", type=float, default=30)
    parser.add_argument("--knowledge", action="store_true", help="Also exercise offline document metadata and placement")
    parser.add_argument("--authority", action="store_true", help="Also exercise replica queue races and partitions")
    args = parser.parse_args()
    args.scratch.mkdir(parents=True, exist_ok=True)
    scenario(args.core, args.scratch.resolve(), args.timeout, args.knowledge, args.authority)
