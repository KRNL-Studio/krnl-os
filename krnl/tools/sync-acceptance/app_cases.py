"""Application acceptance cases driven through ordinary RPCs."""

from contextlib import contextmanager
import hashlib
import http.client
import json
import runpy
import subprocess
from urllib.parse import urlsplit

from clock_fixture import local_formula_clocks
from editor_archive_case import editor_archive_move_in
from faults import heal, partition
from files_fixture import offline_attachment, secrets_in_history
from hosted import MODE as HOSTED_MODE
from imported_case import imported_source
from live import subscription
from profile_state import caught_up
from support import (
    Blocked, TOOLS, api_barrier, attach_pair, blob_restart, connect, eventually, issue, issue_row,
    provision, require, status, user_is, wait_issue,
)


@contextmanager
def paired_workspace(run, *, before_create=None, **native_options):
    with run.native(**native_options) as harness:
        a, b = harness.a, harness.b
        owner, workspace, project, person, _ = provision(harness, before_create=before_create)
        attach_pair(harness, a, b, owner, person)
        yield harness, workspace, project


@contextmanager
def standalone_workspace(run):
    with run.native(rollout=False) as harness:
        a = harness.a
        a.sign_in()
        workspace = a.rpc("mutation", "workspaces:create", {"name": "Standalone control"})
        project = a.rpc("mutation", "projects:create", {"workspaceId": workspace, "name": "Attachments"})
        yield harness, workspace, project


def page(core, workspace, project, title):
    return core.rpc("mutation", "docs:create", {
        "workspaceId": workspace, "projectId": project, "title": title,
    })


def editor_insert(block, text, href=None):
    inline = {"type": "text", "text": text}
    if href:
        inline["marks"] = [{"type": "link", "attrs": {"href": href}}]
    return json.dumps({
        "stepType": "replace", "from": 1, "to": 1,
        "slice": {"content": [{
            "type": "blockContainer", "attrs": {"id": block},
            "content": [{"type": "paragraph", "content": [inline]}],
        }]},
    })


def editors_and_imports(run):
    def independent_edits():
        with paired_workspace(run) as (harness, workspace, project):
            a, b = harness.a, harness.b
            target = page(a, workspace, project, "Link target")
            doc = page(a, workspace, project, "Editor acceptance")
            def editor(core, timeout=None):
                return core.rpc("query", "prosemirror:nativeRead", {"id": doc}, timeout=timeout)

            def submit(core, token, nonce, step):
                return core.rpc("mutation", "prosemirror:nativeSubmit", {
                    "id": doc, "baseToken": token, "requestId": nonce * 32, "clientId": core.name, "steps": [step],
                })

            def seeded(left):
                value = editor(a, left)
                return value if value.get("content") else None

            seed = eventually("A's seeded editor", seeded, harness.timeout)
            linked = submit(a, seed["baseToken"], "e", editor_insert("discovery-link", "Discovery", f"atlas://doc/{target}"))
            require(linked["kind"] == "accepted", "could not type the initial link through the native editor")
            api_barrier(harness, project, "editor seed")
            base = seeded(harness.timeout)
            eventually("B's seeded editor", lambda left: editor(b, left) == base, harness.timeout)
            local = a.rpc("query", "docs:revisions", {"docId": doc})
            remote = b.rpc("query", "docs:revisions", {"docId": doc})
            require(local and not remote, "B projected editor content but must preserve its own revision history")
            partition(harness)
            session = "c" * 32
            pending = editor_insert("pending-typing", "Local draft after merge")
            draft = json.dumps({"format": 1, "baseToken": base["baseToken"], "steps": [pending]})
            b.rpc("mutation", "prosemirror:nativeSaveDraft", {"id": doc, "session": session, "draft": draft})

            for core, text in ((a, "Aquiferial typing"), (b, "Bespindle typing")):
                result = submit(core, base["baseToken"], core.name, editor_insert(f"{core.name}-typing", text))
                require(result["kind"] == "accepted", f"{core.name} refused an independent offline editor change")
            heal(harness)
            api_barrier(harness, project, "editor merge")

            def merged(left):
                left_state, right_state = editor(a, left), editor(b, left)
                content = left_state.get("content") or ""
                return left_state if left_state == right_state and all(
                    words in content for words in ("Aquiferial typing", "Bespindle typing", "Discovery")
                ) else None

            result = eventually("both independently accepted Yjs updates", merged, harness.timeout)
            stale = submit(b, base["baseToken"], "d", pending)
            require(stale["kind"] in ("snapshot", "steps") and stale["baseToken"] == result["baseToken"],
                    "a stale editor base did not return the merged state for rebase")
            get_draft = {"id": doc, "session": session}
            require(a.rpc("query", "prosemirror:nativeDrafts", get_draft)["draft"] is None,
                    "the receiving replica saw a device-local editor draft")
            owner = b.rpc("query", "users:me")["_id"]
            person = status(b)["personId"]
            harness.restart(b)
            connect(a, b, harness.timeout)
            connect(b, a, harness.timeout)
            user_is(b, owner, person, harness.timeout)
            require(b.rpc("query", "prosemirror:nativeDrafts", get_draft)["draft"] == draft,
                    "the refused pending draft was lost after restart")
            accepted = submit(b, result["baseToken"], "d", pending)
            require(accepted["kind"] == "accepted", "the pending insert did not accept the merged base")
            api_barrier(harness, project, "editor rebase")
            for core in (a, b):
                shown = core.rpc("query", "docs:get", {"docId": doc})["doc"]
                require(all(words in shown.get("markdown", "") for words in
                            ("Aquiferial", "Bespindle", "Local draft after merge")),
                        f"{core.name} did not project all accepted text into the page")
                hits = core.rpc("query", "knowledge:search", {
                    "workspaceId": workspace, "projectId": project, "q": "Aquiferial", "type": "doc",
                    "paginationOpts": {"numItems": 10, "cursor": None},
                })["page"]
                require(doc in json.dumps(hits), f"{core.name} did not index accepted editor text")
                links = core.rpc("query", "knowledge:details", {"docId": target})["backlinks"]
                require([entry["_id"] for entry in links].count(doc) == 1,
                        f"{core.name} did not project exactly one backlink")

    def cells():
        with paired_workspace(run) as (harness, workspace, project):
            a, b = harness.a, harness.b
            database = a.rpc("mutation", "databases:create", {
                "workspaceId": workspace, "projectId": project, "name": "Offline cells",
                "properties": [
                    {"id": "title", "name": "Name", "type": "title"},
                    {"id": "left", "name": "Left", "type": "number"},
                    {"id": "right", "name": "Right", "type": "number"},
                ],
            })
            row = a.rpc("mutation", "databases:rowsAdd", {
                "databaseId": database, "rows": [{"title": "Offline row", "left": 1, "right": 2}],
            })["ids"][0]
            api_barrier(harness, project, "cell baseline")
            for core in (a, b):
                baseline = core.rpc("query", "databases:row", {"databaseId": database, "rowId": row})
                require(baseline["_id"] == row and baseline["values"]["title"] == "Offline row",
                        f"{core.name} did not read the native ordinary row and its title")
            run.record("ordinary shared row origin and replication", "pass",
                       "native rowsAdd returned an id and both paired cores rendered that row")
            partition(harness)
            for core, field, value in ((a, "left", 3), (b, "right", 4)):
                core.rpc("mutation", "databases:rowsUpdate", {
                    "databaseId": database, "edits": [{"rowId": row, "values": {field: value}}],
                })
            heal(harness)
            api_barrier(harness, project, "independent cells")
            for core in (a, b):
                shown = core.rpc("query", "databases:row", {"databaseId": database, "rowId": row})
                require(shown["values"]["left"] == 3 and shown["values"]["right"] == 4,
                        f"{core.name} did not merge the two offline cells")

    def authority_import_retry():
        with paired_workspace(run) as (harness, workspace, project):
            a, b = harness.a, harness.b
            api_barrier(harness, project, "authorize replica import")
            args = {"workspaceId": workspace, "projectId": project, "title": "Imported by native B",
                    "markdown": "One signed source", "sourceId": "wiki:h4-native-retry", "sourceHash": "v1"}
            op_id = "h4-native-knowledge-retry"
            first = b.rpc("action", "knowledge:importDocument", args, op_id=op_id)
            doc = first["docId"]
            require(a.rpc("query", "docs:get", {"docId": doc})["doc"]["title"] == args["title"],
                    "the pinned authority did not commit B's import")
            retry = b.rpc("action", "knowledge:importDocument", args, op_id=op_id)
            require(first.get("changed") is True and retry == first,
                    f"the same operation did not replay its native import receipt: {first!r} -> {retry!r}")
            require(a.rpc("action", "knowledge:importDocument", args) == {**first, "changed": False},
                    "the same native source name created a second page or changed the revision")
            api_barrier(harness, project, "replica import")
            require(b.rpc("query", "docs:get", {"docId": doc})["doc"]["title"] == args["title"],
                    "native B did not project its imported page")
        return "the same signed operation replayed its receipt; a new operation preserved the page and editor revision"

    run.check("independent editor updates and local draft rebase", independent_edits)
    run.check("independent cells through ordinary row RPCs", cells)
    run.check("knowledge source import authority and retry", authority_import_retry,
              source="krnl-api/src/sync_host/authority_transport.rs")
    run.check("hosted archive as native sync source and same-export refusal", lambda: imported_source(run),
              source="krnl/crates/krnl-api/src/sync_control/enrollment/import_source.rs")
    run.check("hosted editor-body archive move-in on the native receiving core", lambda: editor_archive_move_in(run),
              source="krnl-api/src/functions/doc_move_in.rs")
    archives = runpy.run_path(str(TOOLS / "impsync2-acceptance.py"))

    def legacy_repair():
        if not run.args.legacy_import_tool:
            raise Blocked("supply the original legacy archive and pre-provenance --legacy-import-tool")
        return archives["legacy"](run)

    def select_archive(name):
        if not run.args.import_fixture:
            raise Blocked("supply --import-tool and --import-fixture with both hosted archives")
        return archives["two_archives"](run, name)

    run.check("repair a legacy import against its original archive", legacy_repair,
              source="krnl-api/src/sync_control/import_repair.rs")
    for name in ("first", "second"):
        run.check(f"select the {name} archive of two sharing one person", lambda: select_archive(name),
                  source="krnl-api/src/sync_control/enrollment/import_source.rs")
    if run.args.older_core:
        run.check("older core refuses a v3 welcome before installing rows", lambda: archives["older_device"](run),
                  source="krnl-sync/src/profile/welcome_v2.rs")


def files_and_secrets(run):
    def upload_and_range(*, shared):
        fixture = paired_workspace if shared else standalone_workspace
        with fixture(run) as (harness, workspace, project):
            a, b = harness.a, harness.b
            doc = page(a, workspace, project, "Resumable attachment")
            if shared:
                api_barrier(harness, project, "attachment page")
            chunk = bytes(range(256)) * 4096
            tail = b"tail after restart"
            expected = hashlib.sha256(chunk + tail).hexdigest()

            def transfer(method, path, payload=None, headers=None, expected_status=200):
                connection = http.client.HTTPConnection("127.0.0.1", a.port, timeout=harness.timeout)
                try:
                    connection.request(method, path, payload, {"Authorization": f"Bearer {a._token}", **(headers or {})})
                    with connection.getresponse() as reply:
                        require(reply.status == expected_status,
                                f"{method} attachment {path.rsplit('/', 1)[-1].split('?', 1)[0]} "
                                f"expected HTTP {expected_status}, got {reply.status}")
                        return reply.read(), reply.getheader("Content-Range")
                finally:
                    connection.close()

            begun, _ = transfer("POST", "/api/attachments/start", json.dumps({
                "docId": doc, "name": "acceptance.bin", "contentType": "application/octet-stream",
                "size": len(chunk) + len(tail), "sha256": expected,
            }), {"Content-Type": "application/json"})
            session = json.loads(begun)
            require(session["chunkBytes"] == len(chunk), "fixture size no longer matches the chunk protocol")
            prefix = f"/api/attachments/{session['uploadId']}"
            headers = {"X-Atlas-Upload-Key": session["uploadKey"], "Content-Type": "application/octet-stream"}
            first, _ = transfer("PUT", f"{prefix}/chunk/0", chunk, headers)
            require(json.loads(first)["receivedBytes"] == len(chunk), "first chunk was not retained")
            owner = a.rpc("query", "users:me")["_id"]
            person = status(a)["personId"]
            harness.restart(a)
            if shared:
                connect(a, b, harness.timeout)
                connect(b, a, harness.timeout)
            user_is(a, owner, person, harness.timeout)
            duplicate, _ = transfer("PUT", f"{prefix}/chunk/0", chunk, headers)
            require(json.loads(duplicate) == json.loads(first), "chunk retry after restart advanced the cursor")
            transfer("PUT", f"{prefix}/chunk/1", tail, headers)
            done, _ = transfer("POST", f"{prefix}/finish", headers=headers)
            file = json.loads(done)
            stored = a.rpc("query", "filesAccess:read", {"storageId": file["storageId"]})
            url = urlsplit(stored["url"])
            require(not url.netloc or (url.hostname == "127.0.0.1" and url.port == a.port),
                    "file read redirected outside the fixture core")
            path = url.path + ("?" + url.query if url.query else "")
            full, _ = transfer("GET", path)
            require(hashlib.sha256(full).hexdigest() == expected, "download digest differs from the upload")
            start, end = len(chunk) - 4, len(chunk) + 3
            downloaded, content_range = transfer("GET", path, headers={"Range": f"bytes={start}-{end}"}, expected_status=206)
            require(content_range == f"bytes {start}-{end}/{len(chunk) + len(tail)}" and downloaded == (chunk + tail)[start:end+1],
                    "cross-chunk Range returned incorrect bytes or Content-Range")
            return "local upload resumed after restart and reproduced the full digest and range"

    def publication():
        if not run.args.profile_probe:
            raise Blocked("H3 exposes no admitted-operation diagnostics; run with --profile-probe")
        with paired_workspace(run) as (harness, workspace, project):
            a, b = harness.a, harness.b
            database = a.rpc("mutation", "databases:create", {
                "workspaceId": workspace, "projectId": project, "name": "Public form fixture",
                "properties": [{"id": "title", "name": "Name", "type": "title"}],
            })
            form = a.rpc("mutation", "databaseForms:save", {
                "databaseId": database, "name": "Fixture form", "defaults": {}, "thankYou": "Thanks",
                "fields": [{"propertyId": "title", "label": "Name", "help": "", "required": True}],
            })
            a.rpc("mutation", "databaseForms:publish", {"databaseId": database, "formId": form, "enabled": True})
            api_barrier(harness, project, "form publication")
            b.rpc("mutation", "databaseForms:save", {
                "databaseId": database, "formId": form, "name": "Renamed through paired B",
                "defaults": {}, "thankYou": "Thanks",
                "fields": [{"propertyId": "title", "label": "Name", "help": "", "required": True}],
            })
            api_barrier(harness, project, "form edit")
            for core in (a, b):
                shown = core.rpc("query", "databaseForms:list", {"databaseId": database})
                form_row = next(row for row in shown if row["_id"] == form)
                require(form_row["enabled"], f"{core.name} did not project the enabled publication")
                require(form_row["name"] == "Renamed through paired B", f"{core.name} missed the native peer edit")
                require(("token" in form_row) == (core is a), f"{core.name} form-token locality was wrong")
                exported = core.rpc("query", "exports:page", {
                    "workspaceId": workspace, "table": "databaseForms", "cursor": None,
                })["rows"]
                exported_form = next(row for row in exported if row["_id"] == form)
                require(not {"token", "tokenHash"}.intersection(exported_form),
                        f"{core.name} exported a form credential field")
            _, _, local_a = harness.profile_state.secret_counts(a, harness.timeout)
            admitted_b, protected_b, local_b = harness.profile_state.secret_counts(b, harness.timeout)
            require(local_a == 1 and local_b == 0 and admitted_b > 0,
                    "no positive-control local publication and admitted form record")
            require(protected_b == 0, "an admitted record contains a protected credential field")

    run.check("standalone encrypted upload control", lambda: upload_and_range(shared=False))
    run.check("enrolled upload after restart, digest and range", lambda: upload_and_range(shared=True))
    run.check("form publication locality, admitted rows and exports", publication)
    run.check("peer blob resume and range", lambda: blob_restart(run), mode="through the test seam")
    run.check("offline attach versus remote detach/sweep", lambda: offline_attachment(run), mode=HOSTED_MODE,
              source="krnl-api/src/functions/file_sweep.rs:sweep")
    run.check("raw decrypted envelopes and local form, product and sign-in credentials", lambda: secrets_in_history(run),
              mode=HOSTED_MODE, source="krnl-sync/src/seal.rs:AuthenticatedV2Batch::open_payload")


def normal_app_behavior(run):
    def invalidation():
        with paired_workspace(run) as (harness, workspace, project):
            a, b = harness.a, harness.b
            id_ = issue(a, project, "Initial tracked issue")
            api_barrier(harness, project, "live-query baseline")
            call = {"kind": "query", "path": "issues:get", "args": {"issueId": id_}}
            answer = b.request("POST", "/api/rpc", {"calls": [call]})["results"][0]
            require(answer["status"] == "success", "B could not read the tracked query baseline")
            topics = [dep["topic"] for dep in answer["deps"] if "issues" in dep["tables"]]
            require(topics, "the issue query had no live dependency")
            prior = harness.profile_state.sample(b, harness.timeout) if harness.profile_state else None
            with subscription(b, topics[0], "issues", harness.timeout) as notified:
                a.rpc("mutation", "issues:update", {"issueId": id_, "title": "Vernalquin tracked issue"})
                notified()
            wait_issue(b, id_, "Vernalquin tracked issue", harness.timeout)
            require(issue_row(a, id_)["title"] == issue_row(b, id_)["title"], "tracked re-read diverged")
            hits = b.rpc("query", "search:all", {"workspaceId": workspace, "q": "Vernalquin"})
            require(id_ in json.dumps(hits), "incoming issue did not refresh search")
            if prior:
                def settled(left):
                    observations = [harness.profile_state.sample(core, left) for core in (a, b)]
                    return observations if caught_up(observations) else None

                _, final = eventually("incoming work and local jobs to drain", settled, harness.timeout)
                require(final["outbox"] == prior["outbox"],
                        "incoming projection enqueued an outbound transaction on B")

    def computed():
        with paired_workspace(run) as (harness, workspace, project):
            a, b = harness.a, harness.b

            def database(name, properties):
                return a.rpc("mutation", "databases:create", {
                    "workspaceId": workspace, "projectId": project, "name": name, "properties": properties,
                })

            def add(database_id, values):
                return a.rpc("mutation", "databases:rowsAdd", {"databaseId": database_id, "rows": [values]})["ids"][0]

            title = {"id": "title", "name": "Name", "type": "title"}
            target = database("Rollup target", [title])
            related = add(target, {"title": "One target"})
            source = database("Rollup and formula view", [
                title, {"id": "amount", "name": "Amount", "type": "number"},
                {"id": "rel", "name": "Relations", "type": "relation",
                 "settings": {"relation": {"databaseId": target, "twoWay": False}}},
                {"id": "total", "name": "Count", "type": "rollup",
                 "settings": {"rollup": {"relationId": "rel", "operation": "count"}}},
                {"id": "double", "name": "Double", "type": "formula",
                 "settings": {"formula": {"expression": 'prop("Amount") * 2', "resultType": "number"}}},
            ])
            row = add(source, {"title": "Computed cells", "amount": 3, "rel": [related]})
            api_barrier(harness, project, "computed baseline")

            def assert_view(count, double):
                for core in (a, b):
                    value = core.rpc("query", "databases:view", {"databaseId": source, "request": {}})
                    result = next((entry for entry in value["rows"] if entry["_id"] == row), None)
                    require(result is not None, f"{core.name} view omitted the source row")
                    actual = result["values"]
                    require((actual.get("total"), actual.get("double")) == (count, double),
                            f"{core.name} view returned stale rollup or formula values")

            assert_view(1, 6)
            a.rpc("mutation", "databases:rowsUpdate", {
                "databaseId": source, "edits": [{"rowId": row, "values": {"rel": [], "amount": 7}}],
            })
            api_barrier(harness, project, "computed update")
            assert_view(0, 14)

    def parity():
        if not run.args.parity_json or not run.args.parity_json.is_file():
            raise Blocked("pass the same-head full side-by-side report using --parity-json")
        report = json.loads(run.args.parity_json.read_text(encoding="utf-8"))
        side_by_side = TOOLS / "side-by-side"
        scripts = {path.stem for path in side_by_side.glob("*.mjs")} - {"lib", "run", "setup"}
        require(scripts and scripts.issubset({entry["script"] for entry in report["report"]}),
                "the side-by-side report is missing one or more full-run scripts")
        with (run.root / "parity-gate.log").open("w", encoding="utf-8") as log:
            result = subprocess.run(
                ["node", side_by_side / "gate/gate.mjs", run.args.parity_json, "--known",
                 side_by_side / "gate/known.json"], stdout=log, stderr=subprocess.STDOUT, timeout=run.args.timeout,
            )
        require(result.returncode == 0, f"single-device parity gate returned {result.returncode}; see {log.name}")
        return f"gate checked {len(report['report'])} calls against the checked-in known differences"

    run.check("tracked live query, search and empty replica outbox", invalidation)
    run.check("rollup and formula view refresh", computed)
    if not run.args.profile_probe:
        run.record("local projection outbox", "blocked", "H3 has no outbox counters; run with --profile-probe")
    run.check("clock-driven refresh after local clock changes", lambda: local_formula_clocks(run), mode=HOSTED_MODE,
              source="krnl-api/src/functions/databases.rs:refresh_time_formulas")
    run.check("single-device side-by-side parity", parity, mode="through the test seam")
