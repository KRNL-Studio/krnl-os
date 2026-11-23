#!/usr/bin/env python3
"""Exercise native restricted baselines using ordinary loopback controls and app reads."""

import argparse
import hashlib
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).with_name("sync-acceptance")))
from profile_state import sync_key
from support import Run, attach_invite, attach_pair, control, eventually, issue, issue_row, opted_in, require, status


def private_scope_keys(workspace, folder, epoch=1):
    for feature in ("workspace", "chat", "issues", "docs", "boards"):
        scope = [2, {
            "workspace": {"table": 10017, "id": workspace},
            "place": {"restricted_folder": {"table": 10100, "id": folder}},
            "feature": feature,
            "epoch": epoch,
        }]
        digest = hashlib.sha256(json.dumps(scope, separators=(",", ":")).encode()).hexdigest()
        yield f"scope-key/2/{digest}"


def prove(run, admitted):
    with run.native() as harness:
        a, b = harness.a, harness.b
        owner = a.sign_in(name="Restricted source owner")
        workspace = a.rpc("mutation", "workspaces:create", {"name": "Restricted onboarding"})
        project = a.rpc("mutation", "projects:create", {"workspaceId": workspace, "name": "Source project"})
        folder = a.rpc("mutation", "folders:create", {"projectId": project, "name": "Private plans"})
        member = a.rpc("query", "members:list", {"workspaceId": workspace})[0]["member"]["_id"]
        a.rpc("mutation", "folders:setAccess", {"folderId": folder, "members": [member]})
        private = a.rpc("mutation", "issues:create", {
            "projectId": project, "folderId": folder, "title": "Private issue", "status": "todo", "priority": 2,
        })["id"]
        page = a.rpc("mutation", "docs:create", {
            "workspaceId": workspace, "projectId": project, "folderId": folder, "title": "Private page",
        })
        channel = a.rpc("mutation", "channels:create", {
            "workspaceId": workspace, "projectId": project, "folderId": folder, "name": "private-channel",
        })
        secret_body = "The restricted channel baseline body"
        root = a.rpc("mutation", "messages:send", {"channelId": channel, "body": secret_body})
        reply = a.rpc("mutation", "messages:send", {
            "channelId": channel, "parentId": root, "body": "The private reply",
        })
        database = a.rpc("mutation", "databases:create", {
            "workspaceId": workspace, "projectId": project, "folderId": folder, "name": "Private database",
            "properties": [{"id": "title", "name": "Name", "type": "title"}],
        })
        private_form = "Restricted form name stays in the folder"
        a.rpc("mutation", "databaseForms:save", {
            "databaseId": database, "name": private_form, "defaults": {}, "thankYou": "Sent",
            "fields": [{"propertyId": "title", "label": "Name", "help": "", "required": True}],
        })
        public = issue(a, project, "Public issue")

        opted_in(harness, a)
        source = control(a, "create", workspaceId=workspace, deviceName="First device")
        if admitted:
            attach_pair(harness, a, b, owner, source["status"]["personId"])
        else:
            require(attach_invite(harness, a, b)["_id"] != owner, "the outsider signed in as the owner")

        eventually("both cores caught up", lambda left: all(
            status(core, left)["state"] == "up_to_date" for core in (a, b)
        ), harness.timeout)
        eventually("public issue reached the second core", lambda _: issue_row(b, public), harness.timeout)
        require(issue_row(b, public)["title"] == issue_row(a, public)["title"], "the public positive control did not arrive")
        workspace_args = {"workspaceId": workspace}
        names = lambda core: {row["name"] for row in core.rpc("query", "workspaces:get", workspace_args)["folders"]}
        contents = lambda core: core.rpc("query", "folders:contents", {"projectId": project})
        chat = lambda core: core.rpc("query", "messages:thread", {"rootId": root})
        require("Private plans" in names(a), "source lost the folder")
        require(secret_body in json.dumps(chat(a)), "source lost the private thread")
        if admitted:
            eventually("private issue and thread reached the paired owner", lambda _: (
                issue_row(b, private) and secret_body in json.dumps(chat(b))
            ), harness.timeout)
            require(names(a) == names(b), "the owner device did not receive the restricted folder name")
            require(issue_row(b, private)["title"] == issue_row(a, private)["title"], "the owner device did not get the issue")
            require(b.rpc("query", "docs:get", {"docId": page})["doc"]["title"] == "Private page",
                    "the owner device did not get the private page")
            require(chat(a) == chat(b), "the paired owner did not receive the channel thread")
            forms = b.rpc("query", "databaseForms:list", {"databaseId": database})
            require(private_form in json.dumps(forms), "the paired owner did not receive the form definition")
        else:
            require("Private plans" not in names(b), "the unentitled device learned the private folder name")
            require(issue_row(b, private) is None, "the unentitled device read the private issue or its title")
            require("Private issue" not in json.dumps(contents(b)) and "Private page" not in json.dumps(contents(b)),
                    "a private title entered the unentitled device's folder listing")
            require(b.rpc("query", "messages:channel", {"channelId": channel}) is None,
                    "the unentitled device could read the restricted channel")
            require(secret_body not in json.dumps(chat(b)), "the unentitled device could read the private thread")
            people = b.rpc("query", "members:list", {"workspaceId": workspace})
            require(private_form not in json.dumps(people), "a form actor disclosed a restricted form name")
            require(all(isinstance(item["member"].get("name"), str) for item in people),
                    "a private form actor broke the directory display name contract")
            source_people = a.rpc("query", "members:list", {"workspaceId": workspace})
            actor, = (item["member"] for item in source_people if private_form in item["member"]["name"])
            replica_actor, = (item["member"] for item in people if item["member"]["_id"] == actor["_id"])
            require(replica_actor["name"] == "Form submission", "the private form actor needs a neutral display name")

        probe = harness.profile_state
        for core, expected in ((a, 1), (b, int(admitted))):
            key = sync_key(probe.roots[core.name])
            sync_db = core.db.with_suffix(".db.sync") / "sync.db"
            for slot in private_scope_keys(workspace, folder):
                ((count,),) = probe.query(sync_db, "scope-key", key, harness.timeout, slot)
                require(int(count) == expected, "restricted scope key presence differed from the signed audience")
        for table, row_id in (("folders", folder), ("issues", private), ("docs", page)):
            ((count,),) = probe.query(b.db, table, b._key, harness.timeout, row_id)
            require(int(count) == int(admitted), "restricted row presence differed from the signed audience")
        for message in (root, reply):
            require(probe.admitted_message(b, message, harness.timeout) == int(admitted),
                    "restricted message admission differed from the signed audience")
        return "ordinary reads, stored rows and held keys match the signed audience"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--core", type=Path, required=True)
    parser.add_argument("--scratch", type=Path, required=True)
    parser.add_argument("--profile-probe", type=Path, required=True)
    parser.add_argument("--timeout", type=float, default=90)
    args = parser.parse_args()
    args.core = args.core.resolve(strict=True)
    args.profile_probe = args.profile_probe.resolve(strict=True)
    args.scratch.mkdir(parents=True, exist_ok=True)
    args.findings = None
    results = []
    for admitted, name in ((True, "restricted-owner"), (False, "restricted-outsider")):
        run = Run(name, args)
        with run.scratch():
            run.check(name, lambda: prove(run, admitted))
        result, = run.checks
        results.append(result["status"])
        print(f"{result['status'].upper()}: {name} - {result.get('detail', '')}", flush=True)
        print(f"Retained profiles in {run.root}", flush=True)
    return int(any(status != "pass" for status in results))


if __name__ == "__main__":
    sys.exit(main())
