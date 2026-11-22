#!/usr/bin/env python3
"""Exercise pre-enrollment deletions against production loopback cores."""

import argparse
import hashlib
import http.client
import json
from pathlib import Path
import runpy
import sys

sys.dont_write_bytecode = True
tools = Path(__file__).resolve().parent
previous = runpy.run_path(str(tools / "impsync2-acceptance.py"))
from support import H1, Run, attach_pair, control, eventually, opted_in, require, status

RETRY = (H1["HarnessError"],)
IMPORT_ARCHIVES = previous["import_archives"]
CAUGHT_UP = previous["caught_up"]


def call(core, kind, endpoint, **args):
    return core.rpc(kind, endpoint, args)


def mutate(core, endpoint, **args):
    return call(core, "mutation", endpoint, **args)


def query(core, endpoint, **args):
    return call(core, "query", endpoint, **args)


def upload(core, doc):
    contents = b"An attachment deleted from the page before enrollment."

    def transfer(method, path, body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", core.port, timeout=core._timeout)
        try:
            connection.request(method, path, body, {"Authorization": f"Bearer {core._token}", **(headers or {})})
            with connection.getresponse() as reply:
                require(reply.status == 200, f"attachment {method} returned HTTP {reply.status}")
                return json.loads(reply.read())
        finally:
            connection.close()

    session = transfer("POST", "/api/attachments/start", json.dumps({
        "docId": doc, "name": "gone.bin", "contentType": "application/octet-stream",
        "size": len(contents), "sha256": hashlib.sha256(contents).hexdigest(),
    }), {"Content-Type": "application/json"})
    prefix = f"/api/attachments/{session['uploadId']}"
    headers = {"X-Atlas-Upload-Key": session["uploadKey"], "Content-Type": "application/octet-stream"}
    transfer("PUT", f"{prefix}/chunk/0", contents, headers)
    return transfer("POST", f"{prefix}/finish", headers=headers)["storageId"]


def includes(value, target):
    if isinstance(value, dict):
        return any(includes(item, target) for item in value.values())
    if isinstance(value, list):
        return any(includes(item, target) for item in value)
    return value == target


def remove(core, kind, row, confirmation):
    reply = mutate(core, "deleteForever:remove", target={"kind": kind, "id": row}, confirm=confirmation)
    require(reply["done"] is True, f"the isolated {kind} delete did not finish")


def search(core, workspace, title, row):
    return includes(query(core, "search:all", workspaceId=workspace, q=title), row)


def new_issue(core, project, title):
    return mutate(core, "issues:create", projectId=project, title=title, status="todo", priority=2)


def counterexamples(core, workspace, project, fixture):
    if fixture:
        before = query(core, "issues:get", issueId=fixture["issue"])
        preview = query(core, "deleteForever:whatGoes", target={"kind": "issue", "id": fixture["issue"]})
        gone_issue = {"id": fixture["issue"], "key": preview["name"]}
        issue_title = before["issue"]["title"]
        database = fixture["databaseId"]
        anchor = fixture["publicDoc"]
    else:
        issue_title = "Tombstoned zephyric issue"
        gone_issue = new_issue(core, project, issue_title)
        database = mutate(core, "databases:create", workspaceId=workspace, projectId=project, name="Deletion checklist")
        anchor = mutate(core, "docs:create", workspaceId=workspace, projectId=project, title="Surviving anchor")
    doc_title, row_title = "Tombstoned verdant page", "Tombstoned periwinkle row"
    gone_doc = mutate(core, "docs:create", workspaceId=workspace, projectId=project, title=doc_title)
    markdown = f"[Anchor](atlas://doc/{anchor})"
    eventually("write the page backlink", lambda _: call(
        core, "action", "docs:write", docId=gone_doc, markdown=markdown, mode="append"
    ) is not None, core._timeout, RETRY)
    eventually("the page backlink to exist", lambda _: includes(
        query(core, "knowledge:details", docId=anchor)["backlinks"], gone_doc
    ), core._timeout, RETRY)
    gone_row, live_row = mutate(core, "databases:rowsAdd", databaseId=database, rows=[
        {"title": row_title}, {"title": "Surviving database row"},
    ])["ids"]
    comment = mutate(core, "databasePages:comment", databaseId=database, rowId=live_row, body="Tombstoned comment")
    live_comment = mutate(core, "databasePages:comment", databaseId=database, rowId=live_row, body="Surviving comment")
    blob = upload(core, anchor)
    require(query(core, "filesAccess:read", storageId=blob), "the attachment was unreadable before deletion")
    require(includes(query(core, "filesAccess:list", docId=anchor), blob), "the attachment did not have a claim")
    for title, row in ((issue_title, gone_issue["id"]), (doc_title, gone_doc), (row_title, gone_row)):
        require(search(core, workspace, title, row), f"search could not see the row before deleting {title}")
    remove(core, "issue", gone_issue["id"], gone_issue["key"])
    remove(core, "doc", gone_doc, doc_title)
    remove(core, "row", gone_row, row_title)
    mutate(core, "databasePages:removeComment", commentId=comment)
    mutate(core, "filesAccess:detach", docId=anchor, storageId=blob)
    return {
        "issue": gone_issue["id"], "doc": gone_doc, "row": gone_row, "comment": comment, "file": blob,
        "anchor": anchor, "database": database, "live_row": live_row, "live_comment": live_comment,
        "searches": ((issue_title, gone_issue["id"]), (doc_title, gone_doc), (row_title, gone_row)),
    }


def assert_absent(core, workspace, project, rows):
    direct = {
        "issue": query(core, "issues:get", issueId=rows["issue"]),
        "doc": query(core, "docs:get", docId=rows["doc"]),
        "row": query(core, "databases:row", databaseId=rows["database"], rowId=rows["row"]),
        "file": query(core, "filesAccess:read", storageId=rows["file"]),
    }
    for item, value in direct.items():
        require(value is None, f"{core.name} read the deleted {item} by id")

    listing = {
        "issue": query(core, "issues:list", projectId=project),
        "doc": query(core, "docs:list", workspaceId=workspace),
        "row": query(core, "databases:view", databaseId=rows["database"], request={}),
        "comment": query(core, "databasePages:comments", databaseId=rows["database"], rowId=rows["live_row"]),
        "file": query(core, "filesAccess:list", docId=rows["anchor"]),
    }
    for item, value in listing.items():
        require(not includes(value, rows[item]), f"{core.name} listed the deleted {item}")
    require(includes(listing["comment"], rows["live_comment"]), f"{core.name} did not read the live comment")
    require(includes(listing["row"], rows["live_row"]), f"{core.name} did not read the live database row")
    details = query(core, "knowledge:details", docId=rows["anchor"])
    require(details and not includes(details["backlinks"], rows["doc"]), f"{core.name} showed the deleted backlink")
    for title, row in rows["searches"]:
        require(not search(core, workspace, title, row), f"{core.name} found deleted data in search for {title}")


def wait_for_survivors(harness, a, b, rows):
    def replica_ready(left):
        require(query(b, "issues:get", issueId=rows["issue"]) is None, "B exposed the deleted issue during catch-up")
        require(query(b, "docs:get", docId=rows["doc"]) is None, "B exposed the deleted page during catch-up")
        require(query(b, "filesAccess:read", storageId=rows["file"]) is None,
                "B exposed the deleted attachment during catch-up")
        ready = all(status(core, left)["state"] == "up_to_date" for core in (a, b))
        return ready and query(b, "databases:row", databaseId=rows["database"], rowId=rows["live_row"])

    eventually("the surviving database row and caught-up status", replica_ready, harness.timeout, RETRY)


def deletions(run, profile):
    fixture = None if profile == "native" else previous["load"](run, "first")
    with run.native() as harness:
        a, b = harness.a, harness.b
        if fixture:
            legacy = profile == "repaired"
            archive = run.args.fixtures / ("legacy.jsonl.gz" if legacy else "first.jsonl.gz")
            importer = run.args.legacy_importer if legacy else run.args.importer
            IMPORT_ARCHIVES(harness, a, importer, (archive, fixture), fresh_legacy=legacy)
            owner = query(a, "users:me")["_id"]
            workspace, project = fixture["workspaceId"], fixture["projectId"]
            eventually("the imported page to finish move-in", lambda _: query(
                a, "docs:get", docId=fixture["publicDoc"]
            )["doc"]["markdown"], harness.timeout, RETRY)
        else:
            owner = a.sign_in()
            workspace = mutate(a, "workspaces:create", name="Native deletion source")
            project = mutate(a, "projects:create", workspaceId=workspace, name="Deletion checks")

        rows = counterexamples(a, workspace, project, fixture)
        assert_absent(a, workspace, project, rows)
        print(f"{profile}: all five deletions confirmed on A before opt-in", flush=True)
        opted_in(harness, a)
        if profile == "repaired":
            result = control(a, "repair_import", workspaceId=workspace, archivePath=str(archive))
            require(result["repair"]["state"] == "verified", "the legacy archive was not verified")
            print(f"{profile}: provenance repair verified", flush=True)
        source = control(a, "create", workspaceId=workspace, deviceName=f"{profile} source")
        print(f"{profile}: create returned HTTP 200", flush=True)
        attach_pair(harness, a, b, owner, source["status"]["personId"])
        wait_for_survivors(harness, a, b, rows)
        print(f"{profile}: both cores reached up_to_date with live data on B", flush=True)
        assert_absent(b, workspace, project, rows)
        later = new_issue(a, project, "Deleted after pairing")
        eventually("the new issue to reach B", lambda _: query(b, "issues:get", issueId=later["id"]),
                   harness.timeout, RETRY)
        remove(a, "issue", later["id"], later["key"])
        eventually("the subsequent issue deletion to reach B", lambda _: query(
            b, "issues:get", issueId=later["id"]
        ) is None, harness.timeout, RETRY)
        CAUGHT_UP((a, b), harness.timeout)
        assert_absent(b, workspace, project, rows)
        return "B read surviving data, saw no deleted rows, and applied a later signed deletion"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("core", "importer", "legacy-importer", "fixtures", "scratch"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    parser.add_argument("--profile-probe", type=Path)
    parser.add_argument("--timeout", type=float, default=180)
    cases = ("native", "imported", "repaired")
    parser.add_argument("--case", choices=cases, action="append")
    args = parser.parse_args()
    args.findings = None
    failed = False
    for name in args.case or cases:
        run = Run("impsync3-" + name, args)
        with run.scratch():
            run.check(name, lambda: deletions(run, name))
        result, = run.checks
        failed |= result["status"] != "pass"
        print(f"{result['status'].upper()}: {name}: {result.get('detail', '')}", flush=True)
        print(f"Retained profiles in {run.root}", flush=True)
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
