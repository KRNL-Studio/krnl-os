"""Check that opted-in peers can establish new scopes through ordinary app writes."""

import json

from app_cases import paired_workspace
from native_baseline import READBACK_INTERVAL
from support import Failure, H1, api_barrier, eventually, require


def native_workspace_growth(run):
    with paired_workspace(run) as (harness, workspace, existing_project):
        a, b = harness.a, harness.b
        api_barrier(harness, existing_project, "paired workspace growth", compare_heads=False)
        failures, probes = [], []

        def attempt(source, label, operation):
            try:
                return operation()
            except H1["RpcError"] as error:
                failures.append(f"{source.name} {label}: {error}")
                return None

        def expect(source, target, label, row, marker, query, arguments):
            if row is not None:
                markers = (row, marker) if query == "workspaces:get" else (marker,)
                probes.append((target, query, arguments, markers, f"{source.name} → {target.name} {label}"))

        workspace_query = {"workspaceId": workspace}
        for source, target in ((a, b), (b, a)):
            suffix = source.name
            project_name = f"New scope from {suffix}"
            project = attempt(source, "project", lambda: source.rpc(
                "mutation", "projects:create", {"workspaceId": workspace, "name": project_name}))
            expect(source, target, "project", project, project_name, "workspaces:get", workspace_query)
            # A project refusal should still expose failures in the other ordinary controls.
            project = project if project is not None else existing_project
            folder_name = f"New restricted folder from {suffix}"
            folder = attempt(source, "folder creation", lambda: source.rpc(
                "mutation", "folders:create", {"projectId": project, "name": folder_name}))
            if folder is not None:
                # A replica sends the signed access change to the authority, which needs the folder row first.
                def folder_visible(_left):
                    return folder in json.dumps(target.rpc("query", "workspaces:get", workspace_query))

                try:
                    eventually("both devices to know the new folder before the access change", folder_visible,
                               harness.timeout, interval=READBACK_INTERVAL)
                except Failure as error:
                    failures.append(f"{source.name} restricted folder: {error}")
                else:
                    owner = source.rpc("query", "users:me")["_id"]
                    members = source.rpc("query", "members:list", workspace_query)
                    member = next(row["member"]["_id"] for row in members if row["member"].get("userId") == owner)

                    def restrict():
                        source.rpc("mutation", "folders:setAccess", {"folderId": folder, "members": [member]})
                        return folder

                    restricted = attempt(source, "restricted folder", restrict)
                    if restricted is not None:
                        audience = f'"restrictedTo": {json.dumps([member])}'
                        probes.append((target, "folders:audience", {"folderId": folder}, (folder_name, audience),
                                       f"{source.name} → {target.name} restricted folder"))

            shared = {"workspaceId": workspace, "projectId": project}
            page_name = f"New page from {suffix}"
            page = attempt(source, "page", lambda: source.rpc("mutation", "docs:create", {**shared, "title": page_name}))
            expect(source, target, "page", page, page_name, "docs:get", {"docId": page})
            database_name = f"New database from {suffix}"
            database = attempt(source, "database", lambda: source.rpc("mutation", "databases:create", {
                **shared, "name": database_name, "properties": [{"id": "title", "name": "Name", "type": "title"}],
            }))
            expect(source, target, "database", database, database_name, "databases:get", {"databaseId": database})
            board_name = f"New board from {suffix}"
            board_contents = json.dumps({"id": f"new-board-{suffix}", "name": board_name, "theme": "paper",
                                         "cards": [], "links": [], "arrows": []})
            board = attempt(source, "board", lambda: source.rpc("mutation", "boards:create", {
                **shared, "name": board_name, "board": board_contents,
            }))
            expect(source, target, "board", board, board_name, "boards:load", {"boardId": board})
            channel_name = f"new-channel-from-{suffix}"
            channel = attempt(source, "channel", lambda: source.rpc("mutation", "channels:create", {
                **shared, "name": channel_name,
            }))
            expect(source, target, "channel", channel, channel_name, "messages:channel", {"channelId": channel})

        observed = []

        def read_peers(_left):
            for probe in list(probes):
                target, path, arguments, markers, label = probe
                try:
                    value = target.rpc("query", path, arguments)
                except H1["RpcError"] as error:
                    if (error.data or {}).get("code") in ("not_found", "forbidden"):
                        continue
                    raise
                encoded = json.dumps(value)
                if all(marker in encoded for marker in markers):
                    observed.append(label)
                    probes.remove(probe)
            return not probes

        try:
            eventually("the peer to read each newly created resource", read_peers, harness.timeout,
                       interval=READBACK_INTERVAL)
        except Failure:
            failures.extend(f"{probe[-1]} was absent at the receive deadline" for probe in probes)
        receipt = {"observed": observed, "failures": failures}
        (run.root / "post-enrollment-growth.json").write_text(json.dumps(receipt, indent=2) + "\n")
        require(not failures and len(observed) == 12, f"{len(observed)} of 12 peer reads matched. {failures}")
        return "each paired device created and received a project, restricted folder, page, database, board and channel"
