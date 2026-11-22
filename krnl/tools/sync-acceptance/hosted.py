"""Deterministic schedules at the hosted signed-history boundary."""

import json
import shutil

from support import issue, issue_row, provision_seam, require


ROUTE = "/api/test/h4-fixtures"
MODE = "through the hosted admission seam"


def fixture(core, action, **args):
    return core.request("POST", ROUTE, {"action": action, **args})


def following(chunk):
    offset = chunk["offset"] + len(chunk["bytes"])
    return {"position": chunk["position"], "offset": offset if offset < chunk["total"] else 0}


class History:
    def __init__(self, harness, route):
        self.a, self.b = harness.a, harness.b
        self.endpoint_a = harness.transport.addresses[self.a.name]["id"]
        self.endpoint_b = harness.transport.addresses[self.b.name]["id"]
        self.route = route

    def cursor(self):
        return fixture(self.a, "cursor", peer=self.endpoint_b, route=self.route)

    def next(self, after):
        return fixture(self.a, "history", peer=self.endpoint_b, route=self.route, after=after)

    def complete_item(self, after):
        chunks = []
        while (chunk := self.next(after)) is not None:
            chunks.append(chunk)
            after = following(chunk)
            if after["offset"] == 0:
                break
        return chunks

    def deliver(self, chunks, *, duplicate=False):
        require(bool(chunks), "no signed history item at the requested boundary")
        for index, chunk in enumerate(chunks):
            result = fixture(self.b, "deliver", peer=self.endpoint_a, route=self.route, chunk=chunk)
            require(result == {"duplicate": duplicate, "committed": not duplicate and index == len(chunks) - 1},
                    f"unexpected receiver receipt at chunk {index}: {result}")

    def ack(self, chunks):
        return fixture(self.a, "ack", peer=self.endpoint_b, route=self.route, cursor=following(chunks[-1]))


def source_stream(core, feature, project):
    identity = fixture(core, "routes")
    streams = []
    for stream in identity["streams"]:
        scope = stream["scope"][1]
        place = scope["place"]
        if (stream["author"] == identity["device"] and scope["feature"] == feature
                and isinstance(place, dict) and place.get("project", {}).get("id") == project):
            streams.append(stream)
    require(len(streams) == 1, f"expected one source {feature} stream, got {len(streams)}")
    return streams[0]


def delivery_faults(run):
    with run.seam() as harness:
        a, b = harness.a, harness.b
        _, project = provision_seam(harness)
        row = issue(a, project, "Before the delivery fault")
        harness.flush()
        harness.wait_for_quiescence()
        stream = source_stream(a, "issues", project)
        history = History(harness, {"batch": stream})
        before = history.cursor()
        for title in ("First signed issue edit", "Second signed issue edit"):
            a.rpc("mutation", "issues:update", {"issueId": row, "title": title})
            harness.transport.request(a, "seal", timeout=harness.timeout)
        first = history.complete_item(before)
        require(bool(first), "source has no first signed edit")
        second = history.complete_item(following(first[-1]))
        require(bool(second) and not history.next(following(second[-1])), "expected exactly two pending edits")
        require(first[0]["hash"] != second[0]["hash"], "source replayed a single edit instead of two")

        history.deliver(second)
        require(issue_row(b, row)["title"] == "Before the delivery fault",
                "the out-of-order descendant applied before its signed ancestor")
        history.deliver(first)
        require(issue_row(b, row)["title"] == "First signed issue edit",
                "the ancestor did not apply on the next bounded reconciliation step")
        history.deliver(second, duplicate=True)
        require(issue_row(b, row)["title"] == "Second signed issue edit",
                "retaining the ancestor did not apply its waiting descendant")
        run.record("reorder_pages", "pass", "descendant retained first; ancestor unblocked both edits", mode=MODE)

        require(history.cursor() == before, "an acknowledgement was persisted before the sender received it")
        harness.restart(b)
        require(issue_row(b, row)["title"] == "Second signed issue edit", "lost acknowledgement undid accepted data")
        replay = history.complete_item(history.cursor())
        require(replay == first, "the sender did not replay identical bytes from its prior cursor")
        history.deliver(replay, duplicate=True)
        require(history.ack(replay), "replay did not advance the sender acknowledgement")
        history.deliver(second, duplicate=True)
        require(history.ack(second) and not history.ack(first), "ACK cursor advanced incorrectly on duplicate or stale delivery")
        require(issue_row(b, row)["title"] == issue_row(a, row)["title"], "duplicate delivery changed the accepted result")
        run.record("duplicate_delivery", "pass", "both signed hashes replayed without a second commit", mode=MODE)
        run.record("lost_acknowledgement", "pass", "B restarted after commit; sender replayed from its old cursor", mode=MODE)


def control_and_key_restarts(run, *, withhold=False):
    with run.seam() as harness:
        a, b = harness.a, harness.b
        workspace, project = provision_seam(harness)
        b_user = b.rpc("query", "users:me")["_id"]
        member = next(row["member"]["_id"] for row in a.rpc("query", "members:list", {"workspaceId": workspace})
                      if row["member"]["userId"] == b_user)
        channel = a.rpc("mutation", "channels:create", {
            "workspaceId": workspace, "projectId": project, "name": "checkpoint-chat",
        })
        body = "Only available after a verified key checkpoint"
        message = a.rpc("mutation", "messages:send", {"channelId": channel, "body": body})
        board = None
        if not withhold:
            # The smaller H1 bootstrap has no Boards policy. Add only this distinct fixture scope
            # so the genuine product grant creates a second recipient wrap to restart across.
            fixture(a, "addBoardsPolicy", project=project)
            board = a.rpc("mutation", "boards:create", {
                "workspaceId": workspace, "projectId": project, "name": "Second scope key checkpoint",
            })
        control = History(harness, "control")
        cursor = control.cursor()
        for chat in ("view", "edit"):
            a.rpc("mutation", "members:setAccess", {
                "memberId": member, "projectId": project,
                "perms": {"chat": chat, "issues": "edit", "docs": "edit",
                          "boards": "view" if board and chat == "edit" else "none", "agents": "none"},
            })
        harness.transport.request(a, "seal", timeout=harness.timeout)
        if withhold:
            first = control.complete_item(cursor)
            require(first, "missing ancestor control")
            second = control.complete_item(following(first[-1]))
            require(second, "missing descendant control")
            chat = source_stream(a, "chat", project)["scope"]
            control.deliver(second)

            def held():
                value = fixture(b, "policyState", scope=chat)
                return value["waiting"] > 0 and value["right"] is None

            require(held(), "a signed permission took effect without its ancestor")
            harness.restart(b)
            require(held(), "restart admitted a waiting permission without its ancestor")
            control.deliver(first)
            control.deliver(second, duplicate=True)
            value = fixture(b, "policyState", scope=chat)
            require(value["waiting"] == 0 and str(value["right"]).lower() == "edit",
                    "retaining the missing control did not apply the authorized descendant")
            return "descendant control was withheld across restart and applied only after its signed ancestor"

        delivered = 0
        while (item := control.complete_item(cursor)):
            require(delivered < 16, "fixture generated more than 16 signed controls")
            control.deliver(item)
            harness.restart(b)
            control.deliver(item, duplicate=True)
            control.ack(item)
            cursor = following(item[-1])
            delivered += 1
        require(delivered >= 2, "expected multiple signed controls for two distinct grants")
        run.record("restart in control phase", "pass", f"{delivered} signed controls kept across separate restarts", mode=MODE)

        recipient = fixture(b, "routes")["device"]
        wraps = 0
        for feature in ("chat", "boards"):
            scope = source_stream(a, feature, project)["scope"]
            key = History(harness, {"key": [scope, recipient]})
            cursor = key.cursor()
            require(key.next(cursor) is not None, f"source generated no recipient-specific {feature} wrap")
            while (item := key.complete_item(cursor)):
                require(wraps < 16, "fixture generated more than 16 scoped wraps")
                key.deliver(item)
                harness.restart(b)
                key.deliver(item, duplicate=True)
                key.ack(item)
                cursor = following(item[-1])
                wraps += 1
        messages = {"channelId": channel, "paginationOpts": {"numItems": 20, "cursor": None}}
        require(message not in json.dumps(b.rpc("query", "messages:list", messages)),
                "Chat materialized before its encrypted data page arrived")
        harness.heal()
        harness.flush((b,))
        require(message in json.dumps(b.rpc("query", "messages:list", messages)),
                "the verified key checkpoint did not unlock the encrypted Chat history after restart")
        require("Second scope key checkpoint" in json.dumps(b.rpc("query", "boards:load", {"boardId": board})),
                "the verified Boards wrap did not unlock the second scoped payload after restart")
        run.record("restart in key phase", "pass", f"{wraps} recipient wraps persisted across restart", mode=MODE)


def competing_branch(run):
    with run.seam() as harness:
        a, b = harness.a, harness.b
        _, project = provision_seam(harness)
        row = issue(a, project, "Before the signed fork")
        harness.flush()
        harness.wait_for_quiescence()
        history = History(harness, {"batch": source_stream(a, "issues", project)})
        cursor = history.cursor()
        files = (a.db, a.db.parent / "test-sync" / "sync.db")
        snapshot = harness.root / "author-before-fork"
        snapshot.mkdir()
        harness.stop(a)
        for path in files:
            require(not path.with_name(path.name + "-wal").exists(), "author fixture still has an open WAL")
            shutil.copyfile(path, snapshot / path.name)

        def signed_edit(title):
            harness.restart(a)
            a.rpc("mutation", "issues:update", {"issueId": row, "title": title})
            harness.transport.request(a, "seal", timeout=harness.timeout)
            return history.complete_item(cursor)

        first = signed_edit("First signed branch")
        history.deliver(first)
        require(issue_row(b, row)["title"] == "First signed branch", "B missed the first valid signed branch")
        harness.stop(a)
        for path in files:
            require(not path.with_name(path.name + "-wal").exists(), "forked author fixture still has an open WAL")
            shutil.copyfile(snapshot / path.name, path)
        second = signed_edit("Competing signed branch")
        require(second and first[0]["hash"] != second[0]["hash"] and first[0]["position"] == second[0]["position"],
                "fixture did not produce distinct signed histories at the same position")
        history.deliver(second)
        require(issue_row(b, row)["title"] == "Before the signed fork", "B kept applying ambiguous signed fork data")
        harness.restart(b)
        require(issue_row(b, row)["title"] == "Before the signed fork", "restart materialized an ambiguous signed fork")
        return "two branch hashes at the same signed position caused B to restore its common accepted row through restart"
