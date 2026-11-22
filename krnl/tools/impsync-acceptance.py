#!/usr/bin/env python3
"""Run native source enrollment against a real export from the local hosted fixture."""

import argparse
import base64
import hashlib
import http.client
import json
from pathlib import Path
import subprocess
import sys
from urllib.parse import urlsplit

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).with_name("sync-acceptance")))
from profile_state import sync_key
from support import Failure, H1, Run, attach_pair, connect, control, eventually, opted_in, refused, require, status


PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")


def import_into(harness, core, run, fixture, expect_refusal=False):
    harness.stop(core)
    result = subprocess.run(
        [str(run.args.importer), "--db", str(core.db), "--key-hex", core._key,
         "--as", fixture["ownerEmail"], str(run.args.archive)],
        capture_output=True, text=True, timeout=harness.timeout, check=False,
    )
    if expect_refusal:
        require(result.returncode != 0 and "already uses device sync" in result.stderr,
                "import into an enrolled profile was not refused with the expected reason")
    else:
        require(result.returncode == 0, f"the product importer exited {result.returncode}: {result.stderr.strip()}")
    harness.restart(core)


def fetch_attachment(core, board):
    media = core.rpc("query", "boards:media", {"boardId": board})
    if not media:
        return False
    url = urlsplit(next(iter(media.values())))
    require(url.hostname in (None, "127.0.0.1") and url.port in (None, core.port), "attachment URL left the fixture core")
    route = url.path + ("?" + url.query if url.query else "")
    connection = http.client.HTTPConnection("127.0.0.1", core.port, timeout=core._timeout)
    try:
        connection.request("GET", route, headers={"Authorization": f"Bearer {core._token}"})
        with connection.getresponse() as response:
            return response.status == 200 and response.read() == PNG
    finally:
        connection.close()


def private_scope_keys(workspace, folder):
    for feature in ("workspace", "chat", "issues", "docs", "boards"):
        scope = [2, {
            "workspace": {"table": 10017, "id": workspace},
            "place": {"restricted_folder": {"table": 10100, "id": folder}},
            "feature": feature,
            "epoch": 1,
        }]
        digest = hashlib.sha256(json.dumps(scope, separators=(",", ":")).encode()).hexdigest()
        yield f"scope-key/2/{digest}"


def verify_private_storage(harness, core, fixture, expected):
    probe = harness.profile_state
    app_rows = (("folders", fixture["folderId"]), ("docs", fixture["privateDoc"]))
    for mode, row in app_rows:
        ((count,),) = probe.query(core.db, mode, core._key, harness.timeout, row)
        require(int(count) == expected, f"{core.name} has the wrong restricted {mode} row count")
    key = sync_key(probe.roots[core.name])
    sync_db = core.db.with_suffix(".db.sync") / "sync.db"
    for slot in private_scope_keys(fixture["workspaceId"], fixture["folderId"]):
        ((count,),) = probe.query(sync_db, "scope-key", key, harness.timeout, slot)
        require(int(count) == expected, f"{core.name} has the wrong restricted scope key count")


def world(run):
    fixture = json.loads(run.args.fixture.read_text())
    with run.native() as harness:
        a, b = harness.a, harness.b
        import_into(harness, a, run, fixture)
        workspace, project = fixture["workspaceId"], fixture["projectId"]
        public_issue = fixture["issue"]
        owner = a.rpc("query", "users:me")["_id"]
        eventually("the product mover to materialize the source attachment",
                   lambda _: fetch_attachment(a, fixture["boardId"]), harness.timeout, (H1["HarnessError"],))
        native = a.rpc("mutation", "issues:create", {
            "projectId": project, "title": "Created natively after import", "status": "todo", "priority": 2,
        })["id"]
        opted_in(harness, a)
        source = control(a, "create", workspaceId=workspace, deviceName="Imported source")
        attach_pair(harness, a, b, owner, source["status"]["personId"])

        def issue(core, row_id):
            return core.rpc("query", "issues:get", {"issueId": row_id})

        def issue_labels(core):
            value = issue(core, public_issue)
            if not value:
                return None
            return value["issue"]["title"], value["creator"]["name"], value["assignee"]["name"]

        def activity(core):
            result = core.rpc("query", "issues:activity", {
                "issueId": public_issue, "paginationOpts": {"cursor": None, "numItems": 25},
            })
            return {(row["entry"]["body"], row["author"]["name"]) for row in result["page"]
                    if row["entry"].get("body") and row.get("author")}

        def doc(core, row_id):
            result = core.rpc("query", "docs:get", {"docId": row_id})
            if not result:
                return None
            row = result["doc"]
            return row["title"], row.get("markdown", "").strip()

        def database(core):
            return (core.rpc("query", "databases:view", {"databaseId": fixture["databaseId"], "request": {}}) or {}).get("rows")

        def projects(core):
            payload = core.rpc("query", "workspaces:get", {"workspaceId": workspace})
            return [(row["project"]["_id"], row["project"]["name"]) for row in payload["projects"]]

        retry = (H1["HarnessError"],)
        expected_projects = projects(a)
        require(any(row_id == project for row_id, _ in expected_projects), "the imported project was missing on the source")
        eventually("the paired owner sees the same imported projects", lambda _: projects(b) == expected_projects,
                   harness.timeout, retry)
        expected = issue_labels(a)
        require(expected and expected[1] != expected[2], "fixture did not preserve distinct imported authors and assignees")
        initially = activity(a)
        require(len(initially) >= 2, "fixture lacks the two imported comments")
        require(any(body == fixture["historicalMention"] for body, _ in initially), "fixture lost the historical mention")
        def people(core):
            return {row["member"]["_id"]: row["member"]["name"]
                    for row in core.rpc("query", "members:list", {"workspaceId": workspace})}
        require(people(a)[fixture["historicalMember"]] == expected[1], "imported mention names a missing member")
        eventually("signed baseline preserved historical member IDs and display names", lambda _: people(b) == people(a),
                   harness.timeout, retry)
        eventually("paired imports with authors and activity", lambda _: issue_labels(b) == expected and activity(b) == initially,
                   harness.timeout, retry)
        pages = (fixture["privateDoc"], fixture["publicDoc"])
        titles = tuple(doc(a, row) for row in pages)
        require(all(titles) and [page[1] for page in titles] == [fixture["privateContent"], fixture["publicContent"]],
                "the source is missing imported page content")
        eventually("native row and both imported pages", lambda _: issue(b, native)
                   and tuple(doc(b, row) for row in pages) == titles, harness.timeout, retry)
        expected_database = database(a)
        require(len(expected_database) == 2, "fixture did not import its database rows")
        try:
            eventually("imported database rows", lambda _: database(b) == expected_database, harness.timeout, retry)
        except Failure as error:
            raise H1["HarnessError"](f"{error}\nSource rows: {expected_database}\nReplica rows: {database(b)}") from error
        search = {"databaseId": fixture["databaseId"], "request": {"search": "Schedule"}}
        matches = a.rpc("query", "databases:view", search)["rows"]
        require(len(matches) == 1 and matches[0]["values"]["title"] == "Schedule", "fixture search did not find exactly one row")
        require(b.rpc("query", "databases:view", search)["rows"] == matches, "the replica search index differs from the source")
        require(fetch_attachment(a, fixture["boardId"]), "source could not open the attachment")
        eventually("the paired replica to read the imported file bytes", lambda _: fetch_attachment(b, fixture["boardId"]),
                   harness.timeout, retry)
        eventually("the paired devices to reach up_to_date", lambda left: all(
            status(core, left)["state"] == "up_to_date" for core in (a, b)
        ), harness.timeout)
        if harness.profile_state:
            verify_private_storage(harness, b, fixture, 1)
        print("PASS: paired owner matched imported authors, assignees, comments, pages, database rows and attachment bytes",
              flush=True)

        c = harness.add_core("c")
        opted_in(harness, c)
        invitation = control(a, "invite")["invitation"]
        request = control(c, "accept", invitation=invitation, personName=expected[1], deviceName="Historical member")["request"]
        args = {"request": request, "memberId": fixture["historicalMember"]}
        owner_member = next(row["member"]["_id"] for row in a.rpc("query", "members:list", {"workspaceId": workspace})
                            if row["member"]["userId"] == owner)
        refused(a, "accept_historical", 409, "historical_member_unavailable", request=request, memberId=owner_member)
        welcome = control(a, "accept_historical", **args)["welcome"]
        require(control(a, "accept_historical", **args)["welcome"] == welcome, "historical admission minted a new welcome on retry")
        control(c, "accept", welcome=welcome)
        for peer in (a, b):
            connect(peer, c, harness.timeout)
            connect(c, peer, harness.timeout)
        eventually("historical member to sign in and receive shared issues", lambda _: issue_labels(c) == expected,
                   harness.timeout, retry)
        identity = c.rpc("query", "users:me")["_id"]
        matches = [row["member"] for row in a.rpc("query", "members:list", {"workspaceId": workspace})
                   if row["member"]["userId"] == identity]
        require([member["_id"] for member in matches] == [fixture["historicalMember"]], "historical admission duplicated the member")
        visible = c.rpc("query", "workspaces:get", {"workspaceId": workspace})["folders"]
        require(fixture["folderId"] not in {folder["_id"] for folder in visible}, "private folder reached the invited person")
        require(doc(c, fixture["privateDoc"]) is None, "the invited person read the private page")
        eventually("the historical member can read the public page content", lambda _: doc(c, fixture["publicDoc"]) == titles[1],
                   harness.timeout, retry)
        eventually("each core to reach up_to_date", lambda left: all(
            status(core, left)["state"] == "up_to_date" for core in (a, b, c)
        ), harness.timeout)
        if harness.profile_state:
            verify_private_storage(harness, c, fixture, 0)
        comments = ("Change on original source", "Change on paired replica", "Change on historically admitted replica")
        for core, text in zip((a, b, c), comments):
            core.rpc("mutation", "issues:comment", {"issueId": public_issue, "body": text})
        for core in (a, b, c):
            eventually(f"all new comments on {core.name}", lambda _: set(comments) <= {body for body, _ in activity(core)},
                       harness.timeout, retry)
        print("PASS: distinct historical member took over its ID, stayed outside the restricted scope and wrote back",
              flush=True)
        import_into(harness, a, run, fixture, expect_refusal=True)
        for peer in (b, c):
            connect(a, peer, harness.timeout)
            connect(peer, a, harness.timeout)
        eventually("the original issue remained readable after refusal and restart", lambda _: issue_labels(a) == expected,
                   harness.timeout, retry)
        print("PASS: import into an already-synced profile was refused and the original issue remained readable", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("core", "importer", "fixture", "archive", "scratch"):
        parser.add_argument("--" + arg, type=Path, required=True)
    parser.add_argument("--profile-probe", type=Path)
    parser.add_argument("--timeout", type=float, default=180)
    args = parser.parse_args()
    args.findings = None
    args.scratch.mkdir(parents=True, exist_ok=True)
    run = Run("impsync", args)
    with run.scratch():
        run.check("imported source, pairing and historical admission", lambda: world(run))
    status, = run.checks
    print(status["status"].upper(), status.get("detail", ""), flush=True)
    print(f"Retained profiles in {run.root}", flush=True)
    return int(status["status"] != "pass")


if __name__ == "__main__":
    sys.exit(main())
