"""Exercise the normal hosted editor move-in against two production cores."""

import gzip
import hashlib
import json
import os
import subprocess

from support import Blocked, attach_pair, control, eventually, opted_in, require


def editor_archive_move_in(run):
    fixture = run.args.import_fixture
    if not run.args.import_tool or not fixture:
        raise Blocked("supply --import-tool and the hosted editor archive from editor-archive.mts")
    archive = fixture / "editor.jsonl.gz"
    meta = json.loads((fixture / "editor.json").read_text())
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    require(digest == meta["sha256"], "hosted archive bytes differ from the original export")
    with gzip.open(archive, "rt", encoding="utf-8") as stream:
        rows = [json.loads(line) for line in stream]
    source, target = meta["source"], meta["target"]
    needle, link = meta["needle"], meta["link"]
    docs = {row["id"]: row["doc"] for row in rows if row.get("table") == "docs"}
    editor = [row["doc"] for row in rows if row.get("table", "").startswith("prosemirrorSync/")
              and row["doc"]["id"] == source]
    require(source in docs and target in docs, "archive lacks one of the two original pages")
    require(all(content not in json.dumps(docs[source]) for content in (needle, link))
            and all(content in json.dumps(editor) for content in (needle, link)),
            "archive proof failed: word and link belong only to the retained editor records")

    def prepare(core):
        if core.name != "a":
            return
        core.data_dir.mkdir(parents=True, exist_ok=True)
        core.profile.mkdir(exist_ok=True)
        result = subprocess.run(
            [run.args.import_tool, "--db", core.db, "--key-hex", core._key, "--as", meta["ownerEmail"], archive],
            env={"PATH": os.defpath, "HOME": str(core.profile), "TMPDIR": str(run.root)},
            capture_output=True, text=True, timeout=run.args.timeout,
        )
        (run.root / "editor-archive-import.log").write_text(result.stdout + result.stderr)
        require(result.returncode == 0, "native import failed; see editor-archive-import.log")

    with run.native(prepare=prepare) as harness:
        a, b = harness.a, harness.b
        owner = a.rpc("query", "users:me")["_id"]
        opted_in(harness, a)
        created = control(a, "create", workspaceId=meta["workspaceId"], deviceName="Editor archive source")
        attach_pair(harness, a, b, owner, created["status"]["personId"])

        observed = {}

        def search(left):
            value = b.rpc("query", "knowledge:search", {
                "workspaceId": meta["workspaceId"], "projectId": meta["projectId"], "q": needle, "type": "doc",
                "paginationOpts": {"numItems": 10, "cursor": None},
            }, timeout=left)
            hits = [row["id"] for row in value["page"]]
            observed["search"] = {"hit_ids": hits, "is_done": value["isDone"]}
            return observed["search"] if hits == [source] and value["isDone"] else None

        def backlinks(left):
            details = b.rpc("query", "knowledge:details", {"docId": target}, timeout=left)
            ids = [row["_id"] for row in (details or {}).get("backlinks", [])]
            observed["backlinks"] = {"target_visible": details is not None, "backlink_ids": ids}
            return observed["backlinks"] if ids.count(source) == 1 else None

        def verify(label, query):
            try:
                evidence = eventually(label, query, harness.timeout)
            finally:
                receipt = {"source": source, "target": target, "last_observed": observed.get(label)}
                (run.root / f"editor-archive-{label}.json").write_text(json.dumps(receipt, indent=2) + "\n")
            return f"{label} on the native receiving core returned {evidence}"

        run.check("archive body-only word found on B", lambda: verify("search", search),
                  source="krnl-api/src/functions/doc_move_in/doc_projection.rs")
        run.check("archive editor backlink found exactly once on B", lambda: verify("backlinks", backlinks),
                  source="krnl-api/src/functions/doc_move_in/doc_projection.rs")
    return f"imported and paired from the exact hosted archive {digest}"
