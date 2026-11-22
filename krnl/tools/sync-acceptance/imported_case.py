"""Use a checked hosted export as the source of three independent native profiles."""

import base64
from collections import Counter
import gzip
import hashlib
import json
import os
import subprocess
from urllib.parse import urlsplit

from support import HOST, attach_pair, connect, control, eventually, opted_in, refused, require, user_is


def imported_source(run):
    importer = getattr(run.args, "import_tool", None)
    fixture = getattr(run.args, "import_fixture", None)
    require(importer and fixture, "this case requires --import-tool and --import-fixture")
    meta = json.loads((fixture / "fixture.json").read_text())
    archive = fixture / "workspace.jsonl.gz"
    with gzip.open(archive, "rt", encoding="utf-8") as stream:
        export = [json.loads(line) for line in stream]
    rows = [entry for entry in export if entry.get("table") == "databaseRows"]
    comments = Counter(entry["doc"]["body"] for entry in export if entry.get("table") == "issueActivity")
    file = next(entry for entry in export if entry["kind"] == "file" and entry["id"] == meta["storageId"])
    require(rows and comments, "the checked export must contain database rows and issue comments")

    def import_into(core, tag, refusal=None):
        core.data_dir.mkdir(parents=True, exist_ok=True)
        core.profile.mkdir(exist_ok=True)
        result = subprocess.run(
            [importer, "--db", core.db, "--key-hex", core._key, "--as", meta["ownerEmail"], archive],
            env={"PATH": os.defpath, "HOME": str(core.profile), "TMPDIR": str(run.root)},
            capture_output=True, text=True, timeout=run.args.timeout,
        )
        (run.root / f"{tag}.log").write_text(result.stdout + result.stderr)
        if refusal:
            require(result.returncode != 0 and refusal in result.stderr, f"{tag} returned an unexpected result")
        else:
            require(result.returncode == 0, f"{tag} failed; see {tag}.log")

    def prepare(core):
        if core.name == "a":
            import_into(core, "initial-import")
            import_into(core, "same-archive-refusal", "a workspace moves in once")

    def issue(core, left=None):
        value = core.rpc("query", "issues:get", {"issueId": meta["issue"]}, timeout=left)
        return value if value and value.get("creator") and value.get("assignee") else None

    def doc(core, label, left=None):
        value = core.rpc("query", "docs:get", {"docId": meta[label]}, timeout=left)
        return (value or {}).get("doc")

    def activity(core, left=None):
        value = core.rpc("query", "issues:activity", {
            "issueId": meta["issue"], "paginationOpts": {"numItems": 20, "cursor": None},
        }, timeout=left)
        return Counter(item["entry"]["body"] for item in (value or {}).get("page", [])
                       if item["entry"].get("kind") == "comment")

    def attachment(core, left):
        value = core.rpc("query", "filesAccess:read", {"storageId": meta["storageId"]}, timeout=left)
        if not value or not value.get("url"):
            return None
        url = urlsplit(value["url"])
        require(not url.netloc or (url.hostname == "127.0.0.1" and url.port == core.port),
                "imported attachment redirected outside its loopback fixture")
        path = url.path + (f"?{url.query}" if url.query else "")
        return HOST["raw_request"](core, "GET", path, timeout=left)

    with run.native(prepare=prepare) as harness:
        a, b = harness.a, harness.b
        owner = a.rpc("query", "users:me")["_id"]
        original = issue(a)
        require(original and original["issue"]["projectId"] == meta["projectId"],
                "the imported issue was unreadable under its original ID")
        require(activity(a) == comments, "the source did not project all archive comments")
        for label in ("publicDoc", "privateDoc"):
            require(doc(a, label)["_id"] == meta[label], f"the source lost {label}")
        original_bytes = attachment(a, harness.timeout)
        require(original_bytes and len(original_bytes) == file["size"]
                and hashlib.sha256(original_bytes).digest() == base64.b64decode(file["sha256"]),
                "the source attachment did not match the exact exported bytes")

        opted_in(harness, a)
        created = control(a, "create", workspaceId=meta["workspaceId"], deviceName="Imported H4 fixture")
        owner_person = created["status"]["personId"]
        attach_pair(harness, a, b, owner, owner_person)
        remote_issue = eventually("paired owner to read the imported issue with both identities",
                                  lambda left: issue(b, left), harness.timeout)
        for role in ("creator", "assignee"):
            require(remote_issue[role] == original[role], f"pairing changed the historical {role}")
        eventually("paired owner to read both historical comments",
                   lambda left: activity(b, left) == comments, harness.timeout)
        for label in ("publicDoc", "privateDoc"):
            remote = eventually(f"paired owner's imported {label}", lambda left: doc(b, label, left), harness.timeout)
            require(remote["_id"] == meta[label] and remote["title"] == doc(a, label)["title"],
                    f"paired owner's {label} differed from the source")
        for row in rows:
            args = {"databaseId": meta["databaseId"], "rowId": row["id"]}
            remote = eventually("paired owner's imported database row", lambda left: b.rpc(
                "query", "databases:row", args, timeout=left), harness.timeout)
            fields = ("values", "sequence", "editedAt", "createdBy", "editedBy")
            require(all(remote.get(field) == row["doc"].get(field) for field in fields),
                    "an imported row lost its whole-cell values or edit provenance")
        remote_bytes = eventually("paired owner to download the imported attachment",
                                  lambda left: attachment(b, left), harness.timeout, retry=(AssertionError,))
        require(remote_bytes == original_bytes, "paired owner received different imported attachment bytes")

        c = harness.add_core("c")
        opted_in(harness, c)
        offer = control(a, "invite")["invitation"]
        request = control(c, "accept", invitation=offer, personName="H4 archive member", deviceName="c")["request"]
        members = a.rpc("query", "members:list", {"workspaceId": meta["workspaceId"]})
        owner_member = next(row["member"]["_id"] for row in members if row["member"].get("userId") == owner)
        refused(a, "accept_historical", 409, "historical_member_unavailable", request=request, memberId=owner_member)
        fields = {"request": request, "memberId": meta["historicalMember"]}
        welcome = control(a, "accept_historical", **fields)["welcome"]
        require(control(a, "accept_historical", **fields)["welcome"] == welcome,
                "historical reclaim did not return the same welcome on retry")
        control(c, "accept", welcome=welcome)
        for source, target in ((a, c), (c, a), (b, c), (c, b)):
            connect(source, target, harness.timeout)
        eventually("historical member to read the archived public page",
                   lambda left: doc(c, "publicDoc", left), harness.timeout)
        eventual_user = eventually("historical member sign-in", lambda left: c.rpc(
            "query", "users:me", timeout=left), harness.timeout)
        projected = c.rpc("query", "members:list", {"workspaceId": meta["workspaceId"]})
        own_member_ids = [row["member"]["_id"] for row in projected
                          if row["member"].get("userId") == eventual_user["_id"]]
        require(own_member_ids == [meta["historicalMember"]] and eventual_user["_id"] != owner,
                "historical reclaim created an extra member or reused the owner's identity")
        require(doc(c, "privateDoc") is None, "historical member saw a separate restricted page")
        comment = "H4 continued the historical discussion"
        c.rpc("mutation", "issues:comment", {"issueId": meta["issue"], "body": comment})
        for core in (a, b, c):
            eventually(f"{core.name} to see resumed historical discussion",
                       lambda left: activity(core, left)[comment] == 1, harness.timeout)

        harness.stop(a)
        import_into(a, "enrolled-profile-refusal", "this profile already uses device sync")
        harness.restart(a)
        user_is(a, owner, owner_person, harness.timeout)
        require(issue(a)["issue"]["_id"] == meta["issue"], "rejected move-in changed the imported workspace")
    return "paired archive preserved historical identities, both pages, whole-cell rows and exact file bytes; historical reclaim retained its scope"
