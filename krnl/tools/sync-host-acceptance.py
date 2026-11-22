#!/usr/bin/env python3
"""Exercise API writes through two enrolled loopback cores using the H1 process harness."""

import argparse
from pathlib import Path
import runpy
import tempfile
import time

h1 = runpy.run_path(str(Path(__file__).with_name("sync-harness.py")))
Harness = h1["Harness"]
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


def scenario(binary, scratch, timeout, knowledge):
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

        if knowledge:
            metadata_and_placement(harness, workspace, project)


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
    args = parser.parse_args()
    args.scratch.mkdir(parents=True, exist_ok=True)
    scenario(args.core, args.scratch.resolve(), args.timeout, args.knowledge)
