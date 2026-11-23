"""Check that opted-in peers can establish new scopes through ordinary app writes."""

import json
from uuid import uuid4

from app_cases import paired_workspace
from native_baseline import READBACK_INTERVAL
from support import Failure, H1, api_barrier, eventually, require
from transport_cases import restricted_folder


def native_workspace_growth(run):
    parents = {}

    def seed_parents(core, owner, workspace, project):
        parents["ordinary"] = core.rpc("mutation", "folders:create", {"projectId": project, "name": "Ordinary parent"})
        parents["restricted"] = restricted_folder(core, owner, workspace, project, "Restricted parent")

    with paired_workspace(run, before_create=seed_parents) as (harness, workspace, existing_project):
        a, b = harness.a, harness.b
        api_barrier(harness, existing_project, "paired workspace growth", compare_heads=False)
        failures, probes, projects, child_folders = [], [], [], []

        def attempt(source, label, operation):
            try:
                return operation()
            except H1["RpcError"] as error:
                failures.append(f"{source.name} {label}: {error}")
                return None

        def expect(source, target, label, row, marker, query, arguments):
            if row is not None:
                probes.append((target, query, arguments, (marker,), f"{source.name} → {target.name} {label}"))

        workspace_query = {"workspaceId": workspace}

        def project_visible(value, project, name):
            matching = [row["project"] for row in value["projects"] if row["project"]["name"] == name]
            general = [row for row in value["channels"] if row.get("projectId") == project and row["name"] == "general"]
            return len(matching) == len(general) == 1 and matching[0]["_id"] == project

        for source, target in ((a, b), (b, a)):
            suffix = source.name
            project_name = f"New scope from {suffix}"
            project_args = {"workspaceId": workspace, "name": project_name}
            op_id = uuid4().hex

            def create_project():
                return source.rpc("mutation", "projects:create", project_args, op_id=op_id)

            project = attempt(source, "project", create_project)
            if project is not None:
                replay = attempt(source, "project replay", create_project)
                if replay is not None and replay != project:
                    failures.append(f"{source.name} project: replay returned a different project ID")
                label = f"{source.name} → {target.name} project"
                projects.append((source, target, project, label))
                probes.append((target, "workspaces:get", workspace_query, (project, project_name), label))
                try:
                    eventually("the creating device to see its project and default channel",
                               lambda _: project_visible(source.rpc("query", "workspaces:get", workspace_query),
                                                         project, project_name), harness.timeout, interval=READBACK_INTERVAL)
                except Failure as error:
                    failures.append(f"{source.name} project: {error}")
                    project = None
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
            for audience, parent in parents.items():
                name = f"{audience} child from {suffix}"
                child = attempt(source, name, lambda: source.rpc("mutation", "folders:create", {
                    "projectId": existing_project, "parentId": parent, "name": name,
                }))
                if child is not None:
                    child_folders.append((target, parent, child, name))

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
                if path == "workspaces:get":
                    visible = project_visible(value, *markers)
                else:
                    visible = all(marker in encoded for marker in markers)
                if visible:
                    observed.append(label)
                    probes.remove(probe)
            return not probes

        try:
            eventually("the peer to read each newly created resource", read_peers, harness.timeout,
                       interval=READBACK_INTERVAL)
        except Failure:
            failures.extend(f"{probe[-1]} was absent at the receive deadline" for probe in probes)

        received_children = []
        for target, parent, child, name in child_folders:
            def child_visible(_left):
                value = target.rpc("query", "workspaces:get", workspace_query)
                return any(row["_id"] == child and row.get("parentId") == parent and row["name"] == name
                           for row in value["folders"])

            try:
                eventually(f"the peer to see {name} under its parent", child_visible, harness.timeout,
                           interval=READBACK_INTERVAL)
            except Failure as error:
                failures.append(str(error))
            else:
                received_children.append(name)

        archived_and_restored = []
        for source, target, project, label in projects:
            if label not in observed:
                continue
            try:
                for state in ("archived", "active"):
                    source.rpc("mutation", "projects:update", {"projectId": project, "status": state})

                    def state_visible(_left):
                        value = target.rpc("query", "workspaces:get", workspace_query)
                        return any(row["project"]["_id"] == project and row["project"].get("status") == state
                                   for row in value["projects"])

                    eventually(f"the peer to see the new project as {state}", state_visible, harness.timeout,
                               interval=READBACK_INTERVAL)
            except (Failure, H1["RpcError"]) as error:
                failures.append(f"{label} {state}: {error}")
            else:
                archived_and_restored.append(label)
        receipt = {"observed": observed, "archived_and_restored": archived_and_restored,
                   "received_children": received_children, "failures": failures}
        (run.root / "post-enrollment-growth.json").write_text(json.dumps(receipt, indent=2) + "\n")
        require(not failures and len(observed) == 12 and len(received_children) == 4
                and len(archived_and_restored) == 2,
                f"{len(observed)} of 12 peer reads, {len(received_children)} of 4 child folders and "
                f"{len(archived_and_restored)} of 2 project archive/reopen cycles matched. {failures}")
        return "each paired device created and received a project, restricted folder, page, database, board and channel"
