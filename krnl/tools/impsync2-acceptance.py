#!/usr/bin/env python3
"""Exercise provenance repair and shared people with genuine local hosted exports."""

import argparse
import json
from pathlib import Path
import runpy
import shlex
import subprocess
import sys

sys.dont_write_bytecode = True
tools = Path(__file__).resolve().parent
sys.path.insert(0, str(tools / "sync-acceptance"))
from support import ControlError, H1, Run, attach_invite, attach_pair, connect, control, eventually, opted_in, paired, refused, require, status

fixture_checks = runpy.run_path(str(tools / "impsync-acceptance.py"))
fetch_attachment = fixture_checks["fetch_attachment"]
verify_private_storage = fixture_checks["verify_private_storage"]
RETRY = (H1["HarnessError"],)


def load(run, label):
    return json.loads((run.args.import_fixture / f"{label}.json").read_text())


def import_archives(harness, core, importer, *archives, fresh_legacy=False):
    harness.stop(core)
    if fresh_legacy:
        # Let the historical binary create its own database and migration history.
        core.db = core.db.with_name("legacy.db")
        require(not core.db.exists(), "the historical importer requires a fresh file")
    for path, fixture in archives:
        result = subprocess.run(
            [str(importer), "--db", str(core.db), "--key-hex", core._key, "--as", fixture["ownerEmail"], str(path)],
            capture_output=True, text=True, timeout=harness.timeout, check=False,
        )
        require(result.returncode == 0, f"the product importer exited {result.returncode}: {result.stderr.strip()}")
    harness.restart(core)


def issue(core, row):
    return core.rpc("query", "issues:get", {"issueId": row})


def title(core, row):
    found = issue(core, row)
    return found["issue"]["title"] if found else None


def caught_up(cores, timeout):
    eventually("the production cores to reach up_to_date", lambda left: all(
        status(core, left)["state"] == "up_to_date" for core in cores
    ), timeout, RETRY)


def legacy(run):
    fixture = load(run, "first")
    workspace = fixture["workspaceId"]
    archive = run.args.import_fixture / "legacy.jsonl.gz"
    with run.native() as harness:
        a, b = harness.a, harness.b
        import_archives(harness, a, run.args.legacy_import_tool, (archive, fixture), fresh_legacy=True)
        owner = a.rpc("query", "users:me")["_id"]
        a.rpc("mutation", "issues:update", {"issueId": fixture["issue"], "title": "Edited after the legacy import"})
        local = a.rpc("mutation", "issues:create", {
            "projectId": fixture["projectId"], "title": "Created after the legacy import", "status": "todo", "priority": 2,
        })["id"]
        eventually("the original attachment is available on A", lambda _: fetch_attachment(a, fixture["boardId"]),
                   harness.timeout, RETRY)
        opted_in(harness, a)
        refused(a, "create", 409, "import_provenance_required", workspaceId=workspace, deviceName="Legacy owner")
        for path, error in (
            (run.args.import_fixture / "absent.jsonl.gz", "import_archive_unavailable"),
            (run.args.import_fixture / "first.jsonl.gz", "import_archive_mismatch"),
            (run.args.import_fixture / "second.jsonl.gz", "import_archive_wrong_workspace"),
        ):
            refused(a, "repair_import", 409, error, workspaceId=workspace, archivePath=str(path))
        repair = control(a, "repair_import", workspaceId=workspace, archivePath=str(archive))["repair"]
        require(repair["state"] == "verified" and repair["verifiedRows"] > 0 and repair["nativeRows"] > 0,
                "legacy repair did not distinguish existing verified rows and later local changes")
        require(control(a, "repair_import", workspaceId=workspace, archivePath=str(archive))["repair"]["alreadyVerified"],
                "retry did not recognise the installed provenance")
        require(title(a, fixture["issue"]) == "Edited after the legacy import", "repair overwrote a local edit")
        source = control(a, "create", workspaceId=workspace, deviceName="Legacy owner")
        attach_pair(harness, a, b, owner, source["status"]["personId"])
        eventually("the paired owner to read the local edit and new issue", lambda _: (
            title(b, fixture["issue"]) == title(a, fixture["issue"]) and title(b, local) == title(a, local)
        ), harness.timeout, RETRY)
        for page in (fixture["privateDoc"], fixture["publicDoc"]):
            read = lambda core: core.rpc("query", "docs:get", {"docId": page})
            expected = read(a)
            require(expected and expected["doc"]["markdown"], "source is missing the imported page text")
            def read_matches(_):
                current = read(b)
                return current and current["doc"].get("markdown") == expected["doc"]["markdown"]

            eventually("the owner replica to read the imported page", read_matches, harness.timeout, RETRY)
        eventually("the owner replica to read original attachment bytes", lambda _: fetch_attachment(b, fixture["boardId"]),
                   harness.timeout, RETRY)
        c = harness.add_core("c")
        attach_invite(harness, a, c)
        connect(b, c, harness.timeout)
        connect(c, b, harness.timeout)
        caught_up((a, b, c), harness.timeout)
        require(title(c, fixture["issue"]) == title(a, fixture["issue"]), "C missed the public edit")
        require(c.rpc("query", "docs:get", {"docId": fixture["privateDoc"]}) is None,
                "the invited member read the restricted page")
        if harness.profile_state:
            verify_private_storage(harness, b, fixture, 1)
            verify_private_storage(harness, c, fixture, 0)
        return f"verified {repair['verifiedRows']} rows, kept {repair['nativeRows']} edited or projected rows native"


def compare_selected(harness, a, b, fixture):
    workspace = fixture["workspaceId"]
    args = {"workspaceId": workspace}

    def directory(core):
        data = core.rpc("query", "workspaces:get", args)
        if not data:
            return None
        return data["workspace"]["name"], sorted(
            (entry["project"]["_id"], entry["project"]["name"]) for entry in data["projects"]
        )

    def people(core):
        return {(entry["member"]["_id"], entry["member"]["name"])
                for entry in core.rpc("query", "members:list", args)}

    def labels(core):
        data = issue(core, fixture["issue"])
        if not data:
            return None
        return data["issue"]["title"], tuple(
            (data.get(role) or {}).get("name") for role in ("creator", "assignee")
        )

    for name, query in (("workspace and projects", directory), ("historical people", people), ("issue labels", labels)):
        expected = query(a)
        require(expected, f"the source lacked {name}")
        eventually(f"the paired core to match {name}", lambda _: query(b) == expected, harness.timeout, RETRY)

    if "databaseId" not in fixture:
        return

    def document(core, row):
        data = core.rpc("query", "docs:get", {"docId": row})
        return (data["doc"]["title"], data["doc"].get("markdown")) if data else None

    for row in (fixture["publicDoc"], fixture["privateDoc"]):
        expected = document(a, row)
        require(expected and expected[1], "the source lacked imported page text")
        eventually("the paired core to read the page text", lambda _: document(b, row) == expected, harness.timeout, RETRY)

    def database(core):
        response = core.rpc("query", "databases:view", {"databaseId": fixture["databaseId"], "request": {}})
        return response["rows"] if response else None

    expected = database(a)
    require(expected and len(expected) == 2, "the source lacked the two imported database rows")
    eventually("the paired core to read both database rows", lambda _: database(b) == expected, harness.timeout, RETRY)

    def activity(core):
        result = core.rpc("query", "issues:activity", {
            "issueId": fixture["issue"], "paginationOpts": {"cursor": None, "numItems": 25},
        })
        return {(entry["entry"]["body"], entry["author"]["name"]) for entry in result["page"]
                if entry["entry"].get("body") and entry.get("author")}

    expected = activity(a)
    require(expected and any(body == fixture["historicalMention"] for body, _ in expected),
            "the source lacked the archived mention")
    eventually("the paired core to read comments and the historical mention", lambda _: activity(b) == expected,
               harness.timeout, RETRY)
    eventually("the paired core to read the attachment bytes", lambda _: fetch_attachment(b, fixture["boardId"]),
               harness.timeout, RETRY)


def two_archives(run, selected):
    first, second = load(run, "first"), load(run, "second")
    active, inactive = (first, second) if selected == "first" else (second, first)
    require(first["ownerEmail"] == second["ownerEmail"], "the hosted fixture did not reuse the archive owner")
    with run.native() as harness:
        a, b = harness.a, harness.b
        both = [(run.args.import_fixture / name, fixture) for name, fixture in (
            ("first.jsonl.gz", first), ("second.jsonl.gz", second),
        )]
        import_archives(harness, a, run.args.import_tool, *both)
        owner = a.rpc("query", "users:me")["_id"]
        require(owner == second["ownerId"], "the second import replaced the shared person")
        source_issue = title(a, active["issue"])
        require(source_issue and title(a, inactive["issue"]), "the two verified archives are missing from A")
        opts = {"docId": first["publicDoc"]}
        eventually("A's first archive to finish local editor promotion", lambda _: (
            a.rpc("query", "docs:get", opts)["doc"].get("markdown")
        ), harness.timeout, RETRY)
        opted_in(harness, a)
        source = control(a, "create", workspaceId=active["workspaceId"], deviceName="Two-archive source")
        attach_pair(harness, a, b, owner, source["status"]["personId"])
        compare_selected(harness, a, b, active)
        refused(a, "create", 409, "workspace_already_enrolled", workspaceId=inactive["workspaceId"], deviceName="Other source")
        a.rpc("mutation", "issues:update", {"issueId": inactive["issue"], "title": "An edit to the local-only archive"})
        require(title(a, inactive["issue"]) == "An edit to the local-only archive", "the second archive was not editable")
        caught_up((a, b), harness.timeout)
        require(issue(b, inactive["issue"]) is None, "the replica received the other workspace's issue")
        require(a.rpc("query", "users:me")["_id"] == b.rpc("query", "users:me")["_id"] == owner,
                "source and replica disagreed on the person carried in both archives")
        return "the selected archive synced under the original user ID and the other archive remained local"


def older_device(run):
    first, second = load(run, "first"), load(run, "second")
    launcher = run.root / "older-core"
    launcher.write_text(f'#!/bin/sh\nKRNL_SYNC_ROLLOUT=1 exec {shlex.quote(str(run.args.older_core))} "$@"\n')
    launcher.chmod(0o700)

    def start_old_receiver(core):
        if core.name == "b":
            core._binary = launcher

    with run.native(prepare=start_old_receiver) as harness:
        a, b = harness.a, harness.b
        import_archives(harness, a, run.args.import_tool, *(
            (run.args.import_fixture / f"{name}.jsonl.gz", fixture) for name, fixture in (("first", first), ("second", second))
        ))
        opted_in(harness, a)
        control(a, "create", workspaceId=second["workspaceId"], deviceName="New manifest source")
        opted_in(harness, b)
        try:
            paired(a, b)
        except ControlError as error:
            require((error.status, error.code) == (409, "profile_conflict") and "pair_accept" in str(error),
                    f"unexpected refusal from the old core: {error}")
        else:
            require(False, "the older core accepted an unsupported manifest")
        require(status(b)["state"] == "off" and issue(b, second["issue"]) is None,
                "the incompatible welcome installed state on the older device")
        return "the v2-only core refused the v3 welcome before installing any application rows"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for flag, dest in (("core", "core"), ("importer", "import_tool"), ("legacy-importer", "legacy_import_tool"),
                       ("fixtures", "import_fixture"), ("scratch", "scratch")):
        parser.add_argument(f"--{flag}", dest=dest, type=Path, required=True)
    parser.add_argument("--profile-probe", type=Path)
    parser.add_argument("--older-core", type=Path)
    parser.add_argument("--timeout", type=float, default=180)
    args = parser.parse_args()
    args.findings = None
    failed = False
    cases = (("legacy repair", legacy), ("select first archive", lambda run: two_archives(run, "first")),
             ("select second archive", lambda run: two_archives(run, "second")))
    if args.older_core:
        cases += (("older device refuses", older_device),)
    for name, case in cases:
        run = Run("impsync2", args)
        with run.scratch():
            run.check(name, lambda: case(run))
        result, = run.checks
        failed |= result["status"] != "pass"
        print(f"{result['status'].upper()}: {name}: {result.get('detail', '')}", flush=True)
        print(f"Retained profiles in {run.root}", flush=True)
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
