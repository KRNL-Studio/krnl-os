"""Signed permission and transport scenarios."""

import json
import runpy
import subprocess

from faults import restart_after_checkpoint
from hosted import MODE, competing_branch, control_and_key_restarts
from profile_state import caught_up, sync_key
from removal_cases import connect_after_admission, cut_before_data, data_before_cut, long_cut
from support import (
    Blocked, H1, TOOLS, active_user, attach_invite, attach_pair, blob_restart, connect, control, eventually, issue,
    issue_row, opted_in, paired, provision, provision_seam, require, status, user_is, wait_issue,
)


def restricted_gate():
    gate = TOOLS / "sync-restricted-baseline-acceptance.py"
    if not gate.is_file():
        raise Blocked("m-admit has not yet wired the restricted workspace source baseline")
    return runpy.run_path(str(gate))


def restricted_folder(core, owner, workspace, project, name):
    members = core.rpc("query", "members:list", {"workspaceId": workspace})
    member = next(row["member"]["_id"] for row in members if row["member"]["userId"] == owner)
    folder = core.rpc("mutation", "folders:create", {"projectId": project, "name": name})
    core.rpc("mutation", "folders:setAccess", {"folderId": folder, "members": [member]})
    return folder


def native_folder_grant(run):
    with run.native() as harness:
        a, b = harness.a, harness.b
        labels = {}

        def seed(core, owner, workspace, project):
            labels["folder"] = restricted_folder(core, owner, workspace, project, "H4 existing restricted folder")
            labels["issue"] = private_issue(core, project, labels["folder"], "Private before the grant")

        owner, workspace, project, _, _ = provision(harness, before_create=seed)
        user = attach_invite(harness, a, b)["_id"]
        require(user != owner, "the invited outsider unexpectedly obtained the owner's identity")
        person = status(b)["personId"]
        public = issue(a, project, "Folder grant positive public control")
        wait_issue(b, public, "Folder grant positive public control", harness.timeout)
        require(issue_row(b, labels["issue"]) is None, "B read a private issue before receiving a folder grant")
        membership = a.rpc("query", "members:list", {"workspaceId": workspace})
        member = next(row["member"]["_id"] for row in membership if row["member"]["userId"] == user)
        args = {"folderId": labels["folder"]}
        a.rpc("mutation", "folders:setAccess", {**args, "members": [member]})
        wait_issue(b, labels["issue"], "Private before the grant", harness.timeout)
        b.rpc("mutation", "issues:update", {"issueId": labels["issue"], "title": "B used the inherited folder edit grant"})
        wait_issue(a, labels["issue"], "B used the inherited folder edit grant", harness.timeout)
        op = "h4-narrow-restricted-folder"
        reduction = {**args, "members": []}
        result = a.rpc("mutation", "folders:setAccess", reduction, op_id=op)
        require(a.rpc("mutation", "folders:setAccess", reduction, op_id=op) == result,
                "the signed folder reduction changed its retry receipt")
        private = private_issue(a, project, labels["folder"], "Private since the signed folder cut")
        marker = "Public event after the signed folder cut"
        public = issue(a, project, marker)
        wait_issue(b, public, marker, harness.timeout)
        harness.restart(b)
        connect(b, a, harness.timeout)
        connect(a, b, harness.timeout)
        user_is(b, user, person, harness.timeout)
        wait_issue(b, public, marker, harness.timeout)
        require(issue_row(b, private) is None, "B read a private issue from the rotated epoch")
        try:
            b.rpc("mutation", "issues:update", {"issueId": labels["issue"], "title": "Edit after the folder cut"})
        except H1["RpcError"] as error:
            require(error.data.get("code") in ("not_found", "forbidden"),
                    f"the retired folder editor received a different error: {error.data}")
        else:
            require(False, "B edited private history after the cut and restart")
        wait_issue(a, labels["issue"], "B used the inherited folder edit grant", harness.timeout)
        if harness.profile_state:
            probe = harness.profile_state
            for core, expected in ((a, 1), (b, 0)):
                sync_db = core.db.with_suffix(".db.sync") / "sync.db"
                key = sync_key(probe.roots[core.name])
                slots = list(restricted_gate()["private_scope_keys"](workspace, labels["folder"], epoch=2))
                for slot in (slots[0], slots[2]):
                    ((count,),) = probe.query(sync_db, "scope-key", key, harness.timeout, slot)
                    require(int(count) == expected, f"{core.name} had the wrong rotated Workspace or Issues key count")
            ((count,),) = probe.query(b.db, "issues", b._key, harness.timeout, private)
            require(int(count) == 0, "B stored the previously unseen private issue in its decrypted app database")
        return "native folder grant and cut survived restart; B kept its accepted edit and lacked post-cut rows and keys"


def native_project_access(run):
    with run.native() as harness:
        a, b = harness.a, harness.b
        _, workspace, project, _, _ = provision(harness)
        user = attach_invite(harness, a, b)["_id"]
        marker = "Invited member received the project Issues key"
        wait_issue(b, issue(a, project, marker), marker, harness.timeout)

        def membership(core):
            rows = core.rpc("query", "members:list", {"workspaceId": workspace})
            return next(row for row in rows if row["member"].get("userId") == user)

        initial = membership(a)
        member_id = initial["member"]["_id"]
        require(initial["member"]["role"] == "member" and membership(b)["member"] == initial["member"],
                "the invited member did not start with the same signed role on both cores")
        rights = next(row["perms"] for row in initial["grants"] if row["projectId"] == project)
        require(rights["chat"] == "edit", "the invite did not grant Chat edit for the existing project")
        channel = a.rpc("mutation", "channels:create", {
            "workspaceId": workspace, "projectId": project, "name": "invited-member-chat",
        })

        def messages(core, timeout=None):
            return core.rpc("query", "messages:list", {
                "channelId": channel, "paginationOpts": {"numItems": 20, "cursor": None},
            }, timeout=timeout)

        message = a.rpc("mutation", "messages:send", {"channelId": channel, "body": "Invited Chat read"})
        eventually("invited member to read the admitted Chat message",
                   lambda left: message in json.dumps(messages(b, left)), harness.timeout)
        probe = harness.profile_state
        if probe:
            require(probe.admitted_message(b, message, harness.timeout) > 0,
                    "B read the message without materialized signed batch provenance")

        reply = b.rpc("mutation", "messages:send", {"channelId": channel, "body": "Invited Chat write"})
        eventually("invited member's Chat write on A",
                   lambda left: reply in json.dumps(messages(a, left)), harness.timeout)
        a.rpc("mutation", "members:setAccess", {
            "memberId": member_id, "projectId": project, "perms": {**rights, "chat": "view"},
        }, op_id="h4-signed-chat-reduction")
        grant = next(row["perms"] for row in membership(a)["grants"] if row["projectId"] == project)
        require(grant["chat"] == "view", "A did not project the signed edit-to-view reduction")
        newest = a.rpc("mutation", "messages:send", {"channelId": channel, "body": "Chat after the signed cut"})
        eventually("view-only B to receive the rotated Chat epoch",
                   lambda left: newest in json.dumps(messages(b, left)), harness.timeout)
        require(reply in json.dumps(messages(b)), "the accepted pre-cut Chat write was withdrawn")
        try:
            b.rpc("mutation", "messages:send", {"channelId": channel, "body": "Refused Chat write after reduction"})
        except H1["RpcError"] as error:
            require(error.data.get("code") in ("forbidden", "not_found"),
                    f"view-only Chat write did not receive an access refusal: {error.data}")
        else:
            require(False, "the retired Chat editor wrote after its signed cut")
        a.rpc("mutation", "members:setRole", {"memberId": member_id, "role": "admin"})
        eventually("B's signed role promotion", lambda _: membership(b)["member"]["role"] == "admin",
                   harness.timeout)
        require(membership(a)["member"] == membership(b)["member"], "the role promotion diverged")
        promote = {"memberId": member_id, "projectId": project, "perms": {**rights, "chat": "edit"}}
        op = "h4-replica-admin-chat-grant"
        first = b.rpc("mutation", "members:setAccess", promote, op_id=op)
        require(b.rpc("mutation", "members:setAccess", promote, op_id=op) == first,
                "the forwarded additive grant changed its receipt")
        for core in (a, b):
            eventually(f"{core.name} signed additive Chat grant", lambda _: next(
                row["perms"]["chat"] for row in membership(core)["grants"] if row["projectId"] == project
            ) == "edit", harness.timeout)
        sent = b.rpc("mutation", "messages:send", {"channelId": channel, "body": "Forwarded admin grant in use"})
        eventually("the restored editor's write at the authority",
                   lambda left: sent in json.dumps(messages(a, left)), harness.timeout)
        return "B kept pre-cut history as viewer, then its signed admin grant restored Chat writes through A"

def permissions_and_removal(run):
    run.check("invited member Chat grant, signed reduction and promotion", lambda: native_project_access(run),
              source="krnl-api/src/sync_host/scope_reduction.rs")

    def permissions():
        with run.seam() as harness:
            a, b = harness.a, harness.b
            workspace, project = provision_seam(harness)
            b_user = b.rpc("query", "users:me")["_id"]
            member_id = next(
                row["member"]["_id"] for row in a.rpc("query", "members:list", {"workspaceId": workspace})
                if row["member"]["userId"] == b_user
            )
            channel = a.rpc("mutation", "channels:create", {
                "workspaceId": workspace, "projectId": project, "name": "signed-policy-chat",
            })
            text = "Controlled plaintext fixture"
            message = a.rpc("mutation", "messages:send", {"channelId": channel, "body": text})
            harness.flush((b, a))
            harness.wait_for_quiescence()

            def messages(core):
                return core.rpc("query", "messages:list", {
                    "channelId": channel, "paginationOpts": {"numItems": 20, "cursor": None},
                })

            def send_b():
                return b.rpc("mutation", "messages:send", {"channelId": channel, "body": "Peer wrote with Chat edit"})

            def deny_send():
                try:
                    send_b()
                except H1["RpcError"] as error:
                    require(isinstance(error.data, dict) and error.data["code"] in ("forbidden", "not_found"),
                            "Chat send without write rights did not return an access refusal")
                else:
                    raise AssertionError("messages:send succeeded without Chat write rights")

            require(message in json.dumps(messages(a)), "owner could not read the positive-control message")
            require(text not in json.dumps(messages(b)), "peer without Chat access could read its plaintext")
            probe = harness.profile_state
            if probe:
                require(probe.admitted_message(b, message, harness.timeout) == 0,
                        "peer without Chat access admitted the message body into decrypted storage")
            deny_send()
            for chat in ("view", "edit"):
                a.rpc("mutation", "members:setAccess", {
                    "memberId": member_id, "projectId": project,
                    "perms": {"chat": chat, "issues": "edit", "docs": "edit", "boards": "none", "agents": "none"},
                })
                # The receiver must ingest the new control before the inviter asks for the new scope.
                harness.flush((b, a))
                harness.wait_for_quiescence()
                require(message in json.dumps(messages(b)), f"peer with Chat {chat} could not read the granted history")
                if chat == "view":
                    if probe:
                        require(probe.admitted_message(b, message, harness.timeout) > 0,
                                "grant did not admit the positive-control message body")
                    deny_send()
            sent_by_b = send_b()
            harness.flush()
            harness.wait_for_quiescence()
            require(sent_by_b in json.dumps(messages(a)), "a permitted Chat write did not reach A")
            a.rpc("mutation", "members:setRole", {"memberId": member_id, "role": "admin"})
            harness.flush((b, a))
            harness.wait_for_quiescence()
            members = b.rpc("query", "members:list", {"workspaceId": workspace})
            projected = next(row["member"] for row in members if row["member"]["_id"] == member_id)
            require(projected["role"] == "admin", "B did not project its signed promotion")

    run.check("project feature grants and role promotion", permissions, mode="through the test seam")
    def source_audience():
        if not run.args.profile_probe:
            raise Blocked("the encrypted baseline check requires --profile-probe")
        proof = restricted_gate()["prove"]
        for admitted in (True, False):
            proof(run, admitted)
        return "paired owners received private rows and keys; invited outsiders received neither"

    run.check("native restricted source baseline audience", source_audience,
              source="krnl-api/src/sync_control/enrollment.rs")
    run.check("native restricted folder grant and reduction", lambda: native_folder_grant(run),
              source="krnl-api/src/sync_host/folder_access.rs")
    if not run.args.profile_probe:
        run.record("decrypted admission by feature grant", "blocked",
                   "H3 has no admitted-operation diagnostics; run with --profile-probe")
    run.check("data-before-cut", lambda: data_before_cut(run), source="krnl-api/src/sync_host/removal.rs")
    run.check("cut-before-data", lambda: cut_before_data(run), source="krnl-sync/src/net/removed.rs")
    run.check("paired device revocation", lambda: data_before_cut(run, device_only=True),
              source="krnl-api/src/sync_control/removal.rs")
    run.check("withheld signed control ancestor", lambda: control_and_key_restarts(run, withhold=True), mode=MODE,
              source="krnl-sync/src/profile.rs:V2Host::commit")
    run.check("competing signed batch branch", lambda: competing_branch(run), mode=MODE,
              source="krnl-sync/src/profile.rs:reconcile_work")


def bounded_catch_up(run):
    def data_pages():
        with run.seam() as harness:
            a, b = harness.a, harness.b
            _, project = provision_seam(harness)
            harness.partition()
            # Each creation is a separate transaction. The v2 round accepts at most 512 items,
            # even without accounting for the control, key, inventory and project items.
            count = 520
            title = "Data page fixture {:04}"
            ids = [issue(a, project, title.format(0))]
            for start in range(1, count - 1, 16):
                calls = [
                    {"kind": "mutation", "path": "issues:create", "args": {
                        "projectId": project, "title": title.format(number), "status": "todo", "priority": 2,
                    }}
                    for number in range(start, min(start + 16, count - 1))
                ]
                results = a.request("POST", "/api/rpc", {"calls": calls})["results"]
                require(len(results) == len(calls) and all(row["status"] == "success" for row in results),
                        f"source could not seed the data backlog at row {start}")
                ids.extend(row["value"]["id"] for row in results)
                harness.flush((a,))
            ids.append(issue(a, project, title.format(count - 1)))
            harness.flush()
            require(issue_row(b, ids[0]) is None, "B received a write before the partition healed")
            harness.heal()
            transport = harness.transport
            round_count = 0
            while issue_row(b, ids[0]) is None:
                require(round_count < 32, "no data page reached B within 32 bounded rounds")
                transport.request(b, "pull", peer=transport.addresses[a.name], timeout=harness.timeout)
                round_count += 1
            require(issue_row(b, ids[-1]) is None, "the data checkpoint was already the end of catch-up")
            rss = subprocess.check_output(["ps", "-p", str(b._process.pid), "-o", "rss="], text=True).strip()
            run.record("durable partial data checkpoint", "pass", f"B RSS at checkpoint {rss} KiB",
                       mode="through the test seam")
            during = issue(b, project, "B write during data catch-up")
            require(issue_row(b, during) is not None and issue_row(b, ids[-1]) is None,
                    "B did not commit ordinary API work during its partial data catch-up")
            restart_after_checkpoint(harness, b, "data")
            require(issue_row(b, ids[0]) is not None and issue_row(b, ids[-1]) is None,
                    "B lost its checkpoint or finished catch-up without a pull")
            require(issue_row(b, during) is not None, "B lost the local catch-up write at restart")
            run.record("data checkpoint and ordinary write survived restart", "pass",
                       mode="through the test seam")
            harness.heal()
            extra = issue(a, project, "A write after B reopened")
            # The stock flush gives all pages and both directions one deadline.
            # Keep this workload bounded by individual rounds and a round count.
            receipts = [0, 0]
            for batch_round in range(32):
                seals = [transport.request(core, "seal", timeout=harness.timeout) for core in (a, b)]
                pulls = [
                    transport.request(receiver, "pull", peer=transport.addresses[sender.name], timeout=harness.timeout)
                    for receiver, sender in ((b, a), (a, b))
                ]
                for direction, reply in enumerate(pulls):
                    receipts[direction] += reply["committed"]
                if all(row["idle"] and not row["sealed"] for row in seals) and all(
                    not row["more"] and not row["committed"] for row in pulls
                ):
                    harness.flush()
                    harness.wait_for_quiescence()
                    break
            else:
                run.record("post-restart round quiescence", "fail",
                           f"32 round pairs did not drain after restart (B/A commits {receipts}, last pulls {pulls})",
                           mode="through the test seam", source="krnl-sync/src/profile.rs:1769")
            for core in (a, b):
                for start in range(0, count, 32):
                    batch = ids[start:start + 32]
                    reply = core.request("POST", "/api/rpc", {"calls": [
                        {"kind": "query", "path": "issues:get", "args": {"issueId": id_}} for id_ in batch
                    ]})["results"]
                    required = [(id_, f"Data page fixture {number:04}")
                                for number, id_ in enumerate(batch, start)]
                    received = [(row["value"]["issue"]["_id"], row["value"]["issue"]["title"]) for row in reply
                                if row["status"] == "success" and row["value"]]
                    require(received == required, f"{core.name} lost or changed an issue in data batch {start}")
                require(issue_row(core, during) and issue_row(core, extra),
                        f"{core.name} did not receive a write committed during or after catch-up")
            return f"both APIs returned all {count} issues and the during/after writes after {batch_round + 1} round pairs"

    run.check("bounded data backlog, restart and writable replica", data_pages, mode="through the test seam")
    run.check("restart after each retained control and recipient wrap", lambda: control_and_key_restarts(run), mode=MODE,
              source="krnl-sync/src/profile.rs:V2Host::commit")
    run.check("restart in blob phase", lambda: blob_restart(run), mode="through the test seam")
    run.check("long signed cut proof", lambda: long_cut(run), source="krnl-sync/src/profile/v2/removal/reduction.rs")
    if run.checks[-1]["status"] == "fail":
        run.check("long signed cut proof with author checkpoints", lambda: long_cut(run, checkpoints=True),
                  source="krnl-sync/src/profile/v2/removal/reduction.rs")
    run.record("active round high-water mark during catch-up", "blocked",
               "m-syncs3: the transport does not expose concurrent live round counts for this workload")


def store_and_forward(run):
    def offline_source(*, restricted=False):
        with run.native() as harness:
            a, b = harness.a, harness.b
            private = {}

            def restrict(core, owner, workspace, project):
                private["folder"] = restricted_folder(core, owner, workspace, project, "Private store-and-forward fixture")
                private["baseline"] = private_issue(core, project, private["folder"], "Private baseline marker")

            owner, workspace, project, person, _ = provision(harness, before_create=restrict if restricted else None)
            attach_pair(harness, a, b, owner, person)
            if restricted:
                wait_issue(b, private["baseline"], "Private baseline marker", harness.timeout)
            c = harness.add_core("c")
            if restricted:
                require(attach_invite(harness, a, c)["_id"] != owner, "C unexpectedly shares the source owner")
            else:
                opted_in(harness, c)
                paired(a, c)
            for peer in (a, b):
                connect_after_admission(c, peer, harness.timeout)
                connect_after_admission(peer, c, harness.timeout)
            if not restricted:
                user_is(c, owner, person, harness.timeout)
            warmup = "B and C received the Issues key before A stopped"
            warmup_id = issue(a, project, warmup)
            for replica in (b, c):
                wait_issue(replica, warmup_id, warmup, harness.timeout)

            # Establish C's recipient key while A is live, then hold C offline
            # across the marker write and A's shutdown.
            control(c, "pause", paused=True)
            require(status(c)["address"] is None, "C still serves sync while paused")
            title = "Authored by A, retained by B, read by C"
            marker = issue(a, project, title)
            wait_issue(b, marker, title, harness.timeout)
            if restricted:
                private["late"] = private_issue(a, project, private["folder"], "Withheld after C paused")
                wait_issue(b, private["late"], "Withheld after C paused", harness.timeout)
            try:
                before = issue_row(c, marker)
            except H1["HarnessError"] as error:
                require("HTTP 503" in str(error), "C was unavailable for a reason other than activation")
            else:
                require(before is None, "C already received the post-enrollment write")
            if harness.profile_state:
                def retained(left):
                    states = [harness.profile_state.sample(core, left) for core in (a, b)]
                    return states if caught_up(states) else None

                eventually("B to retain A's accepted marker head", retained, harness.timeout)
            harness.stop(a)
            connect(c, b, harness.timeout)
            control(c, "pause", paused=False)
            if restricted:
                active_user(c, harness.timeout)
            else:
                user_is(c, owner, person, harness.timeout)
            wait_issue(c, marker, title, harness.timeout)
            require(issue_row(b, marker) == issue_row(c, marker), "B and C materialized the relayed issue differently")

            if restricted:
                require(all(issue_row(c, private[name]) is None for name in ("baseline", "late")),
                        "C read a private entry that B was entitled to forward only within its audience")
                probe = harness.profile_state
                if probe:
                    key = sync_key(probe.roots[c.name])
                    sync_db = c.db.with_suffix(".db.sync") / "sync.db"
                    for slot in restricted_gate()["private_scope_keys"](workspace, private["folder"]):
                        ((count,),) = probe.query(sync_db, "scope-key", key, harness.timeout, slot)
                        require(int(count) == 0, "C held a restricted-folder wrap after forwarding")
                    for kind, row in (("folders", private["folder"]), ("issues", private["baseline"]),
                                      ("issues", private["late"])):
                        ((count,),) = probe.query(c.db, kind, c._key, harness.timeout, row)
                        require(int(count) == 0, "C materialized a restricted row in encrypted storage")
                return "C caught up through B with A offline; the private rows and keys remained outside C's audience"

            if harness.profile_state:
                def settled(left):
                    states = [harness.profile_state.sample(core, left) for core in (b, c)]
                    return states if caught_up(states) else None

                evidence = eventually("B and C accepted heads and empty queues", settled, harness.timeout)
                return f"C caught up from B after A stopped; {len(evidence[0]['heads'])} signed heads agreed"
            return "C caught up through B after A stopped"

    run.check("three real cores, source offline before C catches up", offline_source,
              source="krnl-sync/src/profile.rs:pull_next")
    run.check("restricted C audience through intermediate B", lambda: offline_source(restricted=True),
              source="krnl-sync/src/profile.rs:check_route")


def private_issue(core, project, folder, title):
    return core.rpc("mutation", "issues:create", {
        "projectId": project, "folderId": folder, "title": title, "status": "todo", "priority": 2,
    })["id"]
