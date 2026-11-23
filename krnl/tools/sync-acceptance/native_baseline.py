"""Build and independently read a populated native workspace before sync is enabled."""

import hashlib
import http.client
import json
import runpy
from types import SimpleNamespace
from urllib.parse import urlsplit

from app_cases import editor_insert
from support import Failure, H1, TOOLS, attach_pair, eventually, provision, require


CHECK = "sync turns on for a workspace that already holds every kind of content, and the second device gets all of it"
ATTACHMENTS = ((32 * 1024, "pre-existing-small-file"), (960 * 1024 + 17, "pre-existing-multichunk-file"))
PAGE = {"numItems": 20, "cursor": None}
# Each complete readback makes 13 RPCs per core. Keep it within the app request budget.
READBACK_INTERVAL = 1.0


def populate(rpc, workspace, project, checkin, upload, *, timeout):
    names = {kind: f"Pre-existing {kind} marker" for kind in (
        "folder", "issue", "comment", "page", "editor body", "database", "database row",
        "board", "board card", "chat channel", "chat message", "agent",
    )}
    folder = rpc("mutation", "folders:create", projectId=project, name=names["folder"])
    issue = rpc("mutation", "issues:create", projectId=project, title=names["issue"], status="todo", priority=2)["id"]
    rpc("mutation", "issues:comment", issueId=issue, body=names["comment"])
    doc = rpc("mutation", "docs:create", workspaceId=workspace, projectId=project, folderId=folder,
              title=names["page"])
    version = eventually("ordinary editor initialization",
                         lambda _left: rpc("query", "prosemirror:latestVersion", id=doc), timeout)
    change = rpc("mutation", "prosemirror:submitSteps", id=doc, version=version,
                 clientId="pre-existing-fixture",
                 steps=[editor_insert("baseline-fixture-block", names["editor body"])])
    require(change["status"] == "synced", "the ordinary editor did not accept the pre-enrollment text")
    database = rpc("mutation", "databases:create", workspaceId=workspace, projectId=project, name=names["database"],
                   properties=[{"id": "title", "name": "Name", "type": "title"}])
    row, = rpc("mutation", "databases:rowsAdd", databaseId=database, rows=[{"title": names["database row"]}])["ids"]
    board_document = {
        "id": "baseline-fixture-board", "name": names["board"], "theme": "paper", "links": [], "arrows": [],
        "cards": [{"id": "baseline-card", "x": 0, "y": 0, "width": {"mode": "fixed", "value": 300},
                   "height": {"mode": "hug"}, "chrome": {"background": True, "border": True, "fill": "white"},
                   "components": [{"id": "baseline-text", "kind": "text", "text": names["board card"]}],
                   "children": []}],
    }
    board = rpc("mutation", "boards:create", workspaceId=workspace, projectId=project, name=names["board"],
                board=json.dumps(board_document))
    channel = rpc("mutation", "channels:create", workspaceId=workspace, projectId=project, name=names["chat channel"])
    message = rpc("mutation", "messages:send", channelId=channel, body=names["chat message"])
    host_name = "codex@baseline-fixture"
    key = rpc("mutation", "keys:create", workspaceId=workspace, label="Baseline fixture host")["key"]
    checkin(key, host_name)
    host = next((member["id"] for member in rpc("query", "members:mentionable", workspaceId=workspace)
                 if member["name"] == host_name), None)
    require(host, "the fixture host was not visible before enrollment")
    agent = rpc("mutation", "agents:createAgent", workspaceId=workspace, name=names["agent"], hostId=host,
                instructions="Ordinary saved agent instructions")
    attachments = [dict(upload(doc, size, marker), marker=marker) for size, marker in ATTACHMENTS]
    probes = [
        ("workspace, project and folder", "workspaces:get", {"workspaceId": workspace},
         (workspace, project, folder, names["folder"])),
        ("issue", "issues:get", {"issueId": issue}, (issue, names["issue"])),
        ("issue comment", "issues:activity", {"issueId": issue, "paginationOpts": PAGE}, (names["comment"],)),
        ("document", "docs:get", {"docId": doc}, (doc, names["page"], folder)),
        ("editor body", "knowledge:exportPage", {"docId": doc}, (names["editor body"],)),
        ("database", "databases:get", {"databaseId": database}, (database, names["database"])),
        ("database row", "databases:row", {"databaseId": database, "rowId": row}, (row, names["database row"])),
        ("board and card", "boards:load", {"boardId": board}, (names["board"], names["board card"])),
        ("chat message", "messages:list", {"channelId": channel, "paginationOpts": PAGE},
         (message, names["chat message"])),
        ("standing agent", "members:list", {"workspaceId": workspace}, (agent, names["agent"])),
        ("attachment claims", "filesAccess:list", {"docId": doc},
         tuple(marker for receipt in attachments for marker in (receipt["file"], receipt["marker"]))),
    ]
    return {"probes": probes, "attachments": attachments}


def missing_content(rpc, download, baseline):
    missing = []
    for name, path, arguments, markers in baseline["probes"]:
        kind = "action" if path == "knowledge:exportPage" else "query"
        data = json.dumps(rpc(kind, path, **arguments))
        if not all(marker in data for marker in markers):
            missing.append(name)
    for receipt in baseline["attachments"]:
        expected = {"ready": True, "size": receipt["size"], "sha256": receipt["sha256"]}
        if download(receipt["file"]) != expected:
            missing.append(f"exact attachment bytes ({receipt['size']})")
    return missing


def native_populated_workspace(run):
    with run.native() as harness:
        source, receiver = harness.a, harness.b

        def request(core, method, path, body=None, *, key=None, extra=None, waiting_for_bytes=False):
            connection = http.client.HTTPConnection("127.0.0.1", core.port, timeout=harness.timeout)
            try:
                headers = {"Authorization": f"Bearer {key or core._token}", **(extra or {})}
                connection.request(method, path, body, headers)
                with connection.getresponse() as response:
                    if waiting_for_bytes and response.status == 404:
                        return None
                    require(response.status == 200, f"{core.name} fixture {method} returned HTTP {response.status}")
                    return response.read()
            finally:
                connection.close()

        def checkin(key, name):
            answer = json.loads(request(source, "POST", "/api/agent",
                                json.dumps({"agent": name, "action": "checkin", "args": {}}),
                                key=key, extra={"Content-Type": "application/json"}))
            require("error" not in answer, "the fixture agent could not check in before enrollment")

        def upload(doc, size, marker):
            payload = hashlib.shake_256(marker.encode()).digest(size)
            digest = hashlib.sha256(payload).hexdigest()
            start = source.request("POST", "/api/attachments/start", {
                "docId": doc, "name": marker + ".bin", "contentType": "application/octet-stream",
                "size": len(payload), "sha256": digest,
            })
            route = f"/api/attachments/{start['uploadId']}"
            headers = {"X-Atlas-Upload-Key": start["uploadKey"], "Content-Type": "application/octet-stream"}
            chunk = start["chunkBytes"]
            for offset in range(0, len(payload), chunk):
                request(source, "PUT", f"{route}/chunk/{offset // chunk}", payload[offset:offset + chunk], extra=headers)
            file = json.loads(request(source, "POST", route + "/finish", extra=headers))
            return {"file": file["storageId"], "size": len(payload), "sha256": digest}

        def download(core, storage):
            result = read(core, "query", "filesAccess:read", storageId=storage)
            if not result or not result.get("url"):
                return {"ready": False}
            url = urlsplit(result["url"])
            require(not url.netloc or (url.hostname == "127.0.0.1" and url.port == core.port),
                    "baseline attachment read redirected outside the fixture")
            path = url.path + ("?" + url.query if url.query else "")
            contents = request(core, "GET", path, waiting_for_bytes=True)
            if contents is None:
                return {"ready": False}
            return {"ready": True, "size": len(contents), "sha256": hashlib.sha256(contents).hexdigest()}

        def read(core, kind, path, **arguments):
            try:
                return core.rpc(kind, path, arguments)
            except H1["RpcError"] as error:
                if kind in ("query", "action") and error.data.get("code") in ("not_found", "forbidden"):
                    return None
                raise

        baseline = None

        def before_create(core, _owner, workspace, project):
            nonlocal baseline
            rpc = lambda kind, path, **args: read(core, kind, path, **args)
            baseline = populate(rpc, workspace, project, checkin, upload, timeout=harness.timeout)
            missing = missing_content(rpc, lambda storage: download(core, storage), baseline)
            require(not missing, f"source could not read its populated workspace before enrollment: {missing}")
            (run.root / "pre-existing-workspace.json").write_text(json.dumps(baseline, indent=2) + "\n")

        owner, _, _, person, _ = provision(harness, before_create=before_create)
        attach_pair(harness, source, receiver, owner, person)
        missing = []

        def preserved(_left):
            missing[:] = [
                f"{core.name}: {item}"
                for core in (source, receiver)
                for item in missing_content(lambda kind, path, **args: read(core, kind, path, **args),
                                            lambda storage: download(core, storage), baseline)
            ]
            return not missing

        try:
            eventually("both devices to read the populated workspace after enrollment", preserved, harness.timeout,
                       interval=READBACK_INTERVAL)
        except Failure as error:
            raise Failure(f"{error}. Missing pre-enrollment content: {missing}") from error
        return "source and paired receiver read every recorded content item and both exact attachments"


def fresh_used_profile(run):
    driver = runpy.run_path(str(TOOLS / "upgrade-matrix.py"))
    core = run.args.core
    scratch = run.root / "fresh-upgrade-profile"
    evidence = run.root / "fresh-upgrade-evidence"
    scratch.mkdir()
    evidence.mkdir()
    args = SimpleNamespace(probe=run.args.upgrade_probe, timeout=run.args.timeout, sync_timeout=run.args.timeout,
                           delay_ms=[0, 5, 15, 30, 60, 100], out=evidence,
                           findings=run.root / "fresh-upgrade-findings.txt")
    build = {"head": run.args.build_head, "sha256": driver["file_digest"](core)}
    case = driver["Case"](args, "fresh", core, build, scratch)
    try:
        case.run(core, build)
    finally:
        case.result["profile_bytes_discarded"] = sum(driver["discard_profile"](profile)
            for profile in sorted(case.root.iterdir()) if profile.is_dir())
        driver["save"](case.logs / "result.json", case.result)
    checks = case.result["checks"]
    failed = [name for name, result in checks.items() if result["status"] != "pass"]
    require(checks and not failed, f"fresh used-workspace upgrade failed {failed}. Evidence {case.logs / 'result.json'}")
    return f"{len(checks)} fresh upgrade checks passed with {case.result['rows_after']} original rows preserved"
