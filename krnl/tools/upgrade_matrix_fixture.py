"""The workspace written by each historical production API, and its readback."""

import base64
import hashlib
import json
import secrets
import time

from upgrade_matrix_core import ApiError, Failure, canonical, digest, require

PAGE = {"numItems": 50, "cursor": None}
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/T5sAAAAASUVORK5CYII=")
TYPES = (
    "title", "text", "number", "select", "multi_select", "status", "date", "person", "checkbox",
    "url", "email", "phone", "files", "created_time", "created_by", "edited_time", "edited_by",
    "unique_id", "relation", "rollup", "formula",
)
VOLATILE_FILE_FIELDS = {"downloadUrl", "signedUrl", "uploadKey", "accessToken", "token", "tokenIdentifier"}
# By read: what nothing showed, and a newer core sends no more.
# A page came with its text and without its cover. Its text is read, and compared, in its history.
PAGE_TEXT = {"blocks", "markdown", "searchTail", "cover"}
LEFT_OUT = {"document list": {"excerpt"}, "issue board": {"description", "ticks"},
            "document detail": PAGE_TEXT, "nested document": PAGE_TEXT, "restored page": PAGE_TEXT}


def export_value(value, left_out=frozenset()):
    if isinstance(value, list):
        return [export_value(item, left_out) for item in value]
    if isinstance(value, dict):
        return {
            key: export_value(item, left_out) for key, item in value.items()
            if key not in VOLATILE_FILE_FIELDS and key not in left_out
            and not (key == "url" and isinstance(item, str) and item.startswith(("/api/", "http://127.0.0.1:")))
        }
    return value


def ident(value):
    if isinstance(value, str):
        return value
    return value["id"] if "id" in value else value["_id"]


def upload(core, doc, name, payload, content_type):
    body = {"docId": doc, "name": name, "contentType": content_type,
            "size": len(payload), "sha256": digest(payload)}
    status, raw = core.request("POST", "/api/attachments/start", body)
    if status == 404:
        raise ApiError("/api/attachments/start", "historical app did not expose resumable upload", missing=True)
    require(status == 200, f"attachment start returned HTTP {status}")
    start = json.loads(raw)
    prefix = f"/api/attachments/{start['uploadId']}"
    headers = {"X-Atlas-Upload-Key": start["uploadKey"], "Content-Type": "application/octet-stream"}
    step = start["chunkBytes"]
    for offset in range(0, len(payload), step):
        code, _ = core.request("PUT", f"{prefix}/chunk/{offset // step}", payload[offset:offset + step], headers=headers)
        require(code == 200, f"attachment chunk returned HTTP {code}")
    code, done = core.json("POST", f"{prefix}/finish", headers=headers)
    require(code == 200, f"attachment finish returned HTTP {code}")
    return done["storageId"]


def file_read(core, file_id):
    result = core.rpc("query", "filesAccess:read", storageId=file_id)
    if not result or not result.get("url"):
        return None
    status, data = core.request("GET", result["url"])
    return {"bytes": len(data), "sha256": digest(data)} if status == 200 else None


class Fixture:
    def __init__(self, name):
        self.name = name
        self.ids, self.files, self.coverage = {}, {}, {}
        self.reads = {}

    def exercise(self, category, operation, *, external=False):
        try:
            operation()
        except ApiError as error:
            missing = error.missing or "not ported" in str(error)
            unavailable = external and any(part in str(error).lower() for part in
                                           ("not_configured", "not set up", "no repository", "not configured"))
            self.coverage[category] = {"status": "unavailable" if missing or unavailable else "failed",
                                       "detail": str(error)}
        except Failure as error:
            self.coverage[category] = {"status": "failed", "detail": str(error)}
        else:
            self.coverage[category] = {"status": "pass"}

    def seed(self, core):
        def m(path, **args):
            return core.rpc("mutation", path, **args)

        def q(path, **args):
            return core.rpc("query", path, **args)

        def a(path, **args):
            return core.rpc("action", path, **args)

        def add_read(label, path, **args):
            self.reads[label] = (path, args)

        def write(doc, markdown):
            deadline = time.monotonic() + core.timeout
            while True:
                try:
                    return a("docs:write", docId=doc, mode="append", markdown=markdown)
                except ApiError as error:
                    if "being initialized" not in str(error) or time.monotonic() >= deadline:
                        raise
                time.sleep(0.15)

        ids = self.ids
        m("users:ensure", name="Upgrade fixture owner")
        ids["workspace"] = ws = ident(m("workspaces:create", name=self.name))
        ids["project"] = project = ident(m("projects:create", workspaceId=ws, name="Working project"))
        ids["archived"] = archived = ident(m("projects:create", workspaceId=ws, name="Archived project"))
        m("issues:create", projectId=archived, title="Issue in the archived project")
        m("projects:update", projectId=archived, status="archived")
        self.coverage["projects"] = {"status": "pass"}
        for label, path, args in (
            ("signed-in person", "users:me", {}),
            ("workspace switcher", "workspaces:mine", {}),
            ("workspace sidebar", "workspaces:get", {"workspaceId": ws}),
            ("members and agents", "members:list", {"workspaceId": ws}),
            ("agent archive", "agents:archived", {"workspaceId": ws}),
            ("device keys", "keys:list", {"workspaceId": ws}),
            ("MCP connections", "mcpOAuth:list", {"paginationOpts": PAGE}),
            ("work queue and runs", "runs:list", {"workspaceId": ws}),
            ("project work queue", "workQueue:list", {"projectId": project}),
            ("runner holds", "runLimits:releaseHolds", {"workspaceId": ws}),
            ("archived channels", "channels:archived", {"workspaceId": ws}),
            ("issue board", "issues:list", {"projectId": project}),
            ("saved issue views", "issueViews:list", {"projectId": project}),
            ("document list", "docs:list", {"workspaceId": ws, "projectId": project}),
            ("database list", "databases:list", {"workspaceId": ws, "projectId": project}),
            ("boards list", "boards:list", {"workspaceId": ws, "projectId": project}),
            ("GitHub project", "github:forProject", {"projectId": project}),
            ("GitHub changelog", "github:changelog", {"projectId": project, "paginationOpts": PAGE}),
            ("release status", "whatChanged:status", {"projectId": project}),
            ("working rules", "workingRules:get", {"workspaceId": ws, "projectId": project}),
            ("inbox", "inbox:list", {"workspaceId": ws}),
            ("inbox count", "inbox:unreadCount", {"workspaceId": ws}),
        ):
            add_read(label, path, **args)

        def issues():
            ids["issue"] = issue = ident(m("issues:create", projectId=project, title="A durable issue",
                                          description="First version", status="todo", priority=2))
            ids["child_issue"] = ident(m("issues:create", projectId=project, parentId=issue,
                                         title="A durable sub-issue", status="todo"))
            m("issues:update", issueId=issue, description="Second version", priority=1)
            m("issues:comment", issueId=issue, body="The old comment survives the upgrade.")
            add_read("issue detail", "issues:get", issueId=issue)
            add_read("issue activity", "issues:activity", issueId=issue, paginationOpts=PAGE)
            add_read("issue children", "issues:children", issueId=issue)
            add_read("issue description history", "issues:descriptionHistory", issueId=issue)

        def pages():
            ids["doc"] = doc = ident(m("docs:create", workspaceId=ws, projectId=project, title="Upgrade page"))
            ids["nested"] = nested = ident(m("docs:create", workspaceId=ws, projectId=project,
                                             parentId=doc, title="Nested page"))
            write(nested, "The first saved nested revision.")
            write(doc, f"# Fixture\n\n[Backlink](atlas://doc/{nested})\n\n"
              "| Column | Value |\n| --- | --- |\n| Row | Pre-upgrade |\n\n"
              "[External link](https://example.test/upgrade?x=1#fragment)")
            write(nested, f"Second revision. [Parent](atlas://doc/{doc})")
            add_read("document detail", "docs:get", docId=doc)
            add_read("nested document", "docs:get", docId=nested)
            add_read("document history", "docs:revisions", docId=doc)
            add_read("nested document history", "docs:revisions", docId=nested)
            add_read("document backlinks", "knowledge:details", docId=doc)

        def attachments():
            doc = ids["doc"]
            for name, data, mime in (
                ("upgrade.png", PNG, "image/png"),
                ("small.bin", hashlib.shake_256(b"upgrade small").digest(4099), "application/octet-stream"),
                ("chunked.bin", hashlib.shake_256(b"upgrade chunks").digest(1048576 + 23), "application/octet-stream"),
            ):
                file_id = upload(core, doc, name, data, mime)
                original = {"bytes": len(data), "sha256": digest(data)}
                require(file_read(core, file_id) == original, f"historical core could not read back {name}")
                self.files[file_id] = {"name": name, **original}
                if name == "upgrade.png":
                    ids["image"] = file_id
            write(doc, f"![Fixture image](atlas://file/{ids['image']})")

        def database():
            linked = ident(m("databases:create", workspaceId=ws, projectId=project,
                             name="Linked fixture", properties=[{"id": "title", "name": "Name", "type": "title"}]))
            target, = m("databases:rowsAdd", databaseId=linked, rows=[{"title": "Linked row"}])["ids"]
            option = {"id": "ready", "name": "Ready", "color": "blue"}
            options = {"options": [option]}
            settings_by_type = {
                **dict.fromkeys(("select", "multi_select", "status"), options),
                "relation": {"relation": {"databaseId": linked, "twoWay": False}},
                "rollup": {"rollup": {"relationId": "relation", "operation": "count"}},
                "formula": {"formula": {"expression": "1 + 2", "resultType": "number"}},
            }
            properties = [{"id": kind, "name": kind.title(), "type": kind,
                           **({"settings": settings_by_type[kind]} if kind in settings_by_type else {})}
                          for kind in TYPES]
            ids["database"] = db = ident(m("databases:create", workspaceId=ws, projectId=project,
                                            name="Typed fixture", properties=properties))
            result = m("databases:rowsAdd", databaseId=db, rows=[
                {"title": "One", "text": "Unicode café", "number": 42, "checkbox": True,
                 "select": "ready", "multi_select": ["ready"], "status": "ready",
                 "url": "https://example.test/upgrade", "email": "upgrade@example.test", "phone": "+1 555 0100",
                 "relation": [target]},
                {"title": "Two", "text": "Second row", "number": 3.25, "checkbox": False},
            ])
            ids["row"], ids["row2"] = result["ids"]
            m("databases:saveView", databaseId=db, name="Fixture table", type="table", config={})
            m("databases:saveView", databaseId=db, name="Fixture list", type="list", config={})
            add_read("database metadata", "databases:get", databaseId=db)
            add_read("database sheet", "databases:view", databaseId=db, request={})
            add_read("database row", "databases:row", databaseId=db, rowId=ids["row"])

        def form():
            db = ids["database"]
            ids["form"] = ident(m("databaseForms:save", databaseId=db, name="Fixture form",
                                 defaults={}, thankYou="Thanks for the upgrade fixture", fields=[
                                     {"propertyId": "title", "label": "Name", "help": "", "required": True},
                                 ]))
            m("databaseForms:publish", databaseId=db, formId=ids["form"], enabled=True)
            add_read("database forms", "databaseForms:list", databaseId=db)

        def board():
            document = {"id": "upgrade-map", "name": "Upgrade map", "theme": "paper", "links": [], "arrows": [],
                        "cards": [{"id": "main", "x": 0, "y": 0, "width": {"mode": "fixed", "value": 300},
                                   "height": {"mode": "hug"}, "chrome": {"background": True, "fill": "white"},
                                   "components": [{"id": "content", "kind": "text", "text": "A durable card"}],
                                   "children": []}]}
            ids["board"] = board_id = ident(m("boards:create", workspaceId=ws, projectId=project,
                                             name="Upgrade map", board=canonical(document)))
            m("boardComments:add", boardId=board_id, cardId="main", body="Durable board comment")
            add_read("board editor", "boards:load", boardId=board_id)
            add_read("board comments", "boardComments:list", boardId=board_id)

        def chat():
            ids["channel"] = channel = ident(m("channels:create", workspaceId=ws, projectId=project, name="upgrade"))
            ids["message"] = parent = ident(m("messages:send", channelId=channel, body="Parent message"))
            reply = "A thread reply."
            if "image" in ids:
                reply += f" ![Fixture image](atlas://file/{ids['image']})"
            m("messages:send", channelId=channel, parentId=parent, body=reply)
            add_read("chat channel", "messages:channel", channelId=channel)
            add_read("chat history", "messages:list", channelId=channel, paginationOpts=PAGE)
            add_read("chat thread", "messages:thread", rootId=parent)

        def recycle():
            doc = ident(m("docs:create", workspaceId=ws, projectId=project, title="Restored page"))
            write(doc, "The restored content survives.")
            rev = min(item["revision"] for item in q("docs:revisions", docId=doc))
            prior = q("docs:revision", docId=doc, revision=rev)
            require(prior is not None, "created revision was not independently readable")
            latest = write(doc, "Added before the restore.")["revision"]
            a("docs:restore", docId=doc, revision=rev, expectedRevision=latest)
            ids["restored"] = doc
            add_read("restored page", "docs:get", docId=doc)
            add_read("restored page history", "docs:revisions", docId=doc)

        def deletion():
            title = "Deleted page sentinel"
            doc = ident(m("docs:create", workspaceId=ws, projectId=project, title=title))
            result = m("deleteForever:remove", target={"kind": "doc", "id": doc}, confirm=title)
            require(result["done"] and q("docs:get", docId=doc) is None, "deleted page stayed visible")
            add_read("deleted page", "docs:get", docId=doc)

        def keep_child():
            parent = m("issues:create", projectId=project, title="Former parent of a kept sub-item")
            child = ident(m("issues:create", projectId=project, parentId=ident(parent), title="Kept after parent deletion"))
            m("issues:update", issueId=child, parentId=None)
            gone = m("deleteForever:remove", target={"kind": "issue", "id": ident(parent)}, confirm=parent["key"])
            require(gone["done"] and q("issues:get", issueId=child), "unlinked sub-item was lost on parent deletion")
            add_read("kept child of deleted parent", "issues:get", issueId=child)

        def settings():
            m("workspaces:update", workspaceId=ws, name=self.name, color="#28628c")
            m("issueViews:save", projectId=project, name="My fixture issues",
              view={"q": "", "statuses": ["todo"], "labels": [], "priorities": [], "who": "all",
                    "folder": "", "pins": False, "stale": False, "sort": {"by": "priority", "dir": "asc"}})

        def agents():
            key = m("keys:create", workspaceId=ws, label="Upgrade isolated runner")["key"]
            device = "upgrade-fixture"
            agent = f"codex@{device}"
            core.agent(key, agent, "runner_poll", device=device, agents=[agent], authorize=True, hold=True, levels=True)
            available = q("runLimits:availability", workspaceId=ws, refreshAt=0)
            agent_id = next(item["agentId"] for item in available if item.get("device") == device and item["runner"])
            ids["queued"] = a("runs:start", agentId=agent_id, prompt="Queued fixture run")
            ids["finished"] = run = ident(a("runs:start", agentId=agent_id, prompt="Finishing fixture run"))
            nonce = secrets.token_hex(16)
            claim = core.agent(key, agent, "run_claim", id=run, device=device, nonce=nonce,
                               authorize=True, hold=True, levels=True)
            require(claim.get("won") is True, "inert runner could not claim the finish fixture")
            core.agent(key, agent, "run_update", id=run, device=device, nonce=nonce, launch=True)
            result = core.agent(key, agent, "run_update", id=run, status="done", device=device, nonce=nonce,
                                session={"cli": "claude", "id": "aa1111-upgrade-fixture",
                                         "cwd": str(core.profile.directory)},
                                **({"token": claim["token"]} if "token" in claim else {}))
            require(result.get("status") == "done", "inert runner did not finish")

        self.exercise("issues, sub-issues and history", issues)
        self.exercise("nested pages, backlinks and Markdown table", pages)
        if "doc" in ids:
            self.exercise("small, PNG and multi-chunk attachments", attachments)
            self.exercise("restore page revision", recycle)
            self.exercise("deleted page", deletion)
        self.exercise("kept child and deleted former parent", keep_child)
        self.exercise("database property types, views and rows", database)
        if "database" in ids:
            self.exercise("database form", form)
        self.exercise("board cards and comments", board)
        self.exercise("channel, chat and thread", chat)
        self.exercise("workspace settings and saved issue view", settings)
        self.exercise("named runner, queued and finished runs", agents)
        # There are no external credentials in the production fixture.
        self.exercise("GitHub link provisioning", lambda: a("github:availableRepos", projectId=project), external=True)
        self.exercise("release feed provisioning", lambda: a("whatChanged:products", projectId=project), external=True)

    def snapshot(self, core, baseline=None):
        ws = self.ids["workspace"]
        rows, assets, files, errors = {}, {}, {}, {}
        if baseline is None or baseline["export_available"]:
            try:
                plan = core.rpc("query", "exports:plan", workspaceId=ws)
            except ApiError as error:
                if not error.missing:
                    raise
                plan = None
        else:
            plan = None
        if plan:
            for table in (baseline["rows"] if baseline is not None else plan["tables"]):
                cursor = None
                rows[table] = []
                assets[table] = []
                seen = set()
                while True:
                    value = core.rpc("query", "exports:page", workspaceId=ws, table=table, cursor=cursor)
                    rows[table].extend(export_value(value["rows"]))
                    assets[table].extend(export_value(value.get("attachments", [])))
                    for file in value.get("files", []):
                        file_id = file.get("storageId") if isinstance(file, dict) else file
                        if file_id:
                            files[file_id] = file_read(core, file_id)
                    cursor = value.get("cursor")
                    if not cursor:
                        break
                    require(cursor not in seen, f"export cursor repeated in {table}")
                    seen.add(cursor)
                rows[table].sort(key=canonical)
                assets[table].sort(key=canonical)
        direct = {}
        selected = self.reads if baseline is None else [name for name in self.reads if name in baseline["direct"]]
        for name in selected:
            path, args = self.reads[name]
            try:
                direct[name] = export_value(core.rpc("query", path, **args), LEFT_OUT.get(name, frozenset()))
            except ApiError as error:
                errors[name] = {"detail": str(error), "missing": error.missing}
        for file_id in self.files:
            files[file_id] = file_read(core, file_id)
        return {"export_available": bool(plan), "rows": rows, "attachments": assets,
                "files": files, "direct": direct, "read_errors": errors}
