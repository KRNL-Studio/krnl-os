"""The release checklist, in plan order."""

from contextlib import redirect_stdout
from io import StringIO
import runpy
import time

from app_cases import editors_and_imports, files_and_secrets, normal_app_behavior
from authority_cases import human_queue_race, mixed_queue_race, native_launch_fence, native_runner_host_move, replica_owned_runner
from faults import heal, partition
from hosted import MODE, delivery_faults
from integrations import github_import_race, release_send_delete
from native_baseline import CHECK, fresh_used_profile, native_populated_workspace
from native_workspace_growth import native_workspace_growth
from release import release_evidence
from release_races import concurrent_product_unlink, lost_external_send
from transport_cases import bounded_catch_up, permissions_and_removal, store_and_forward
from support import (
    HOST, TOOLS, api_barrier, assert_isolation, attach_invite, attach_pair, connect, control, eventually, issue, issue_row,
    opted_in, provision, provision_seam, refused, require, status, user_is, wait_issue,
)


def lifecycle(run):
    def invite():
        with run.native() as harness:
            a, b = harness.a, harness.b
            owner, workspace, project, owner_person, _ = provision(harness)
            invited = attach_invite(harness, a, b)
            api_barrier(harness, project, "invite", compare_heads=False)
            user = invited["_id"]
            person = status(b)["personId"]
            require(user != owner and invited["name"] == "Invited member"
                    and status(b)["userId"] == user and person != owner_person,
                    "invitations must bind a distinct signed app user")

            def invitee(core):
                rows = core.rpc("query", "members:list", {"workspaceId": workspace})
                return next(row["member"] for row in rows if row["member"].get("userId") == user)

            member = invitee(a)
            require(member == invitee(b) and member["role"] == "member",
                    "the signed member projection differs between inviter and invitee")
            harness.stop(b)
            title = "Invitee catch-up after restart"
            marker = issue(a, project, title)
            harness.restart(b)
            connect(a, b, harness.timeout)
            connect(b, a, harness.timeout)
            user_is(b, user, person, harness.timeout)
            wait_issue(b, marker, title, harness.timeout)
            require(invitee(b) == member, "the invitee's signed member changed after restart")

    def pairing_and_restart():
        with run.native() as harness:
            a, b = harness.a, harness.b
            owner, _, project, person, words = provision(harness)
            require(len(words.split()) == 24, "source did not return 24 recovery words")
            attach_pair(harness, a, b, owner, person)
            api_barrier(harness, project, "pair")
            harness.stop(b)
            pending = issue(a, project, "Committed while B is stopped")
            eventually("offline retry after B stops", lambda left: status(a, left)["state"] == "offline_retrying",
                       harness.timeout)
            harness.restart(b)
            connect(a, b, harness.timeout)
            connect(b, a, harness.timeout)
            user_is(b, owner, person, harness.timeout)
            wait_issue(b, pending, "Committed while B is stopped", harness.timeout)
            partition(harness)
            harness.restart(b)
            require(status(b)["paused"] and status(b)["address"] is None, "restart reopened a paused endpoint")
            heal(harness)
            api_barrier(harness, project, "resume")
            control(b, "leave")
            harness.restart(b)
            left = status(b)
            require(left["state"] == "removed" and left["address"] is None, "leave did not survive restart")

    def recovery():
        with run.native() as harness:
            a, b = harness.a, harness.b
            owner, _, project, person, words = provision(harness)
            require(status(a)["recoveryWordsPending"], "the source did not report pending recovery words")
            harness.restart(a)
            user_is(a, owner, person, harness.timeout)
            resumed = status(a)
            require(resumed["recoveryWordsPending"] and "recoveryWords" not in resumed,
                    "pending state was lost on relaunch or status revealed the words")
            control(a, "pause", paused=True)
            require(control(a, "read_pending_words")["recoveryWords"] == words,
                    "explicit recovery words changed across relaunch and pause")
            acknowledged = control(a, "acknowledge_words")["status"]
            require(not acknowledged["recoveryWordsPending"]
                    and control(a, "read_pending_words")["recoveryWords"] is None,
                    "acknowledgement did not clear the pending copy")
            control(a, "pause", paused=False)
            opted_in(harness, b)
            info = control(a, "recovery_info")["recovery"]
            request = control(b, "recover", recovery=info, recoveryWords=words, deviceName=b.name)["request"]
            welcome = control(a, "recover", request=request)["welcome"]
            changed = ("B" if welcome[0] == "A" else "A") + welcome[1:]
            refused(b, "recover", 409, "profile_conflict", welcome=changed)
            pending = status(b)
            require(pending["address"] is None and pending.get("userId") is None
                    and b.rpc("query", "users:me") is None,
                    "a changed welcome activated a signed app user")
            control(b, "recover", welcome=welcome)
            connect(a, b, harness.timeout)
            connect(b, a, harness.timeout)
            user_is(b, owner, person, harness.timeout)
            assert_isolation(a, b)
            api_barrier(harness, project, "recovery")

    def rollout_disabled():
        with run.native(rollout=False) as harness:
            for core in (harness.a, harness.b):
                state = status(core)
                require(not state["rolloutEnabled"] and state["state"] == "off" and state["address"] is None,
                        f"{core.name} opened an endpoint with the rollout switch disabled")
                refused(core, "opt_in", 403, "rollout_disabled")

    run.check("rollout disabled", rollout_disabled)
    run.check("invite new person and rejoin", invite, source="sync_control/enrollment.rs:373")
    run.check("pair, restart, pause, resume and leave", pairing_and_restart, source="sync_control.rs:290")
    run.check("recover same user and reject a changed welcome", recovery, source="sync_control/enrollment.rs:446")
    run.check(CHECK, lambda: native_populated_workspace(run),
              source="krnl-api/src/sync_control/enrollment.rs:allowed_baseline_row", owner="m-enroll")
    run.check("each paired device creates and shares new workspace content", lambda: native_workspace_growth(run),
              source="krnl-sync/src/row_admission.rs:MissingPolicy", owner="m-enroll2")
    if getattr(run.args, "upgrade_probe", None):
        run.check("fresh used workspace survives interrupted opt-in and shares ordinary writes",
                  lambda: fresh_used_profile(run), source="krnl-api/src/sync_control/enrollment.rs", owner="m-enroll")


def ambiguous_key(harness, workspace, project):
    a, b = harness.a, harness.b

    def project_visible(left):
        view = b.rpc("query", "workspaces:get", {"workspaceId": workspace}, timeout=left)
        return view and any(row["project"]["_id"] == project for row in view["projects"])

    eventually("B's scoped project baseline before its first offline write", project_visible, harness.timeout)
    partition(harness)
    first = a.rpc("mutation", "issues:create", {"projectId": project, "title": "First claim"})
    after_first = time.time_ns() // 1_000_000
    eventually("wall clock to pass the older claim", lambda _: time.time_ns() // 1_000_000 > after_first, harness.timeout)
    second = b.rpc("mutation", "issues:create", {"projectId": project, "title": "Overlapping claim"})
    require(first["key"] == second["key"] and first["id"] != second["id"],
            "the two first offline writes did not establish a genuine ambiguous key")
    heal(harness)
    wait_issue(a, second["id"], "Overlapping claim", harness.timeout)
    wait_issue(b, first["id"], "First claim", harness.timeout)
    api_barrier(harness, project, "ambiguous key")

    def replacement(left):
        keys = [core.rpc("query", "issues:get", {"issueId": second["id"]}, timeout=left)["key"]
                for core in (a, b)]
        return keys[0] if keys[0] == keys[1] and keys[0] != first["key"] else None

    new_key = eventually("both replicas to project the signed replacement issue number", replacement, harness.timeout)
    for core in (a, b):
        for key, wanted in ((first["key"], first["id"]), (new_key, second["id"]),
                            (f"{first['key']}~{second['id']}", second["id"])):
            resolved = core.rpc("query", "keys:resolveIssue", {"workspaceId": workspace, "key": key})
            require(resolved == wanted, f"{core.name} keys:resolveIssue did not preserve {key}")
    return first["key"], new_key


def offline_convergence(run):
    def converge():
        with run.native() as harness:
            a, b = harness.a, harness.b
            owner, workspace, project, person, _ = provision(harness)
            attach_pair(harness, a, b, owner, person)
            old_key, new_key = ambiguous_key(harness, workspace, project)
            run.record("signed issue key settlement", "pass",
                       f"both replicas kept {old_key} with the original claimant and moved its rival to {new_key}")
            common = issue(a, project, "Common issue")
            page = a.rpc("mutation", "docs:create", {"workspaceId": workspace, "projectId": project, "title": "Metadata"})
            api_barrier(harness, project, "baseline")
            base = [core.rpc("query", "knowledge:nativeMetadataState", {"docId": page}) for core in (a, b)]
            require(base[0] == base[1], "base metadata state differs")
            partition(harness)
            offline_a = issue(a, project, "A offline")
            offline_b = issue(b, project, "B offline")
            require(issue_row(a, offline_b) is None and issue_row(b, offline_a) is None, "partition leaked peer issue")
            a.rpc("mutation", "issues:update", {"issueId": common, "title": "Edited by A"})
            b.rpc("mutation", "issues:update", {"issueId": common, "priority": 1})
            for core, snapshot, tag in zip((a, b), base, ("source", "replica")):
                update = {"docId": page, "baseToken": snapshot["baseToken"], "tags": [tag]}
                if core is a:
                    update["reviewDueAt"] = 1893456000000
                core.rpc("mutation", "knowledge:nativeMetadataWrite", update)
            heal(harness)

            def shared(core):
                rows = []
                for row_id in (common, offline_a, offline_b):
                    row = issue_row(core, row_id)
                    require(row is not None, f"{core.name} missing issue {row_id}")
                    rows.append({key: row.get(key) for key in ("_id", "number", "title", "priority", "status", "projectId")})
                doc = core.rpc("query", "docs:get", {"docId": page})["doc"]
                meta = core.rpc("query", "knowledge:nativeMetadataState", {"docId": page})
                return rows, doc.get("reviewDueAt"), doc.get("tags"), meta

            wait_issue(b, offline_a, "A offline", harness.timeout)
            wait_issue(a, offline_b, "B offline", harness.timeout)
            api_barrier(harness, project, "offline edits")
            expected = shared(a)
            require(expected == shared(b), "normalised issue rows and document metadata diverged")
            rows, review_due, _, meta = expected
            require(rows[0]["title"] == "Edited by A" and rows[0]["priority"] == 1,
                    "disjoint edits to the same issue lost one write")
            require(review_due == 1893456000000 and len(meta["conflicts"]["tags"]) == 2,
                    "offline metadata did not retain the disjoint date and both conflicting tags")
            a.rpc("mutation", "knowledge:nativeMetadataWrite", {
                "docId": page, "baseToken": meta["baseToken"], "tags": ["resolved"], "resolve": ["tags"],
            })
            eventually("resolved metadata on B", lambda left: b.rpc(
                "query", "docs:get", {"docId": page}, timeout=left)["doc"].get("tags") == ["resolved"], harness.timeout)
            expected = shared(a)
            require(expected == shared(b) and expected[3]["conflicts"] == {}, "metadata conflict survived resolution")
            evidence = None
            for reopen in (1, 2):
                for core in (a, b):
                    harness.restart(core)
                connect(a, b, harness.timeout)
                connect(b, a, harness.timeout)
                evidence = api_barrier(harness, project, f"reopen {reopen}")
                require(expected == shared(a) == shared(b), f"shared state changed after reopen {reopen}")
            if evidence:
                run.record("signed heads and outbox", "pass",
                           f"{len(evidence[0]['heads'])} matching accepted heads, both outboxes sealed and local jobs idle")

    def ordered_placement():
        with run.seam() as harness:
            workspace, project = provision_seam(harness)
            with redirect_stdout(StringIO()):
                HOST["metadata_and_placement"](harness, workspace, project)

    run.check("partition, conflicting metadata and second reopen", converge, source="sync_control.rs:411")
    run.check("signed history reorder, replay and acknowledgement", lambda: delivery_faults(run), mode=MODE,
              source="krnl-sync/src/profile.rs:V2Host::commit")
    if not run.args.profile_probe:
        run.record("accepted heads and outbox", "blocked",
                   "H3 status exposes neither signed stream heads nor outbox counters; run with --profile-probe")
    run.check("both placement delivery directions", ordered_placement, mode="through the test seam")


def exactly_one_start(run):
    run.check("two runner clients race for one authority reservation and launch", lambda: native_launch_fence(run),
              source="krnl-api/src/functions/agent_api/runner.rs:run_claim")
    run.check("signed runner host move after releasing its reservation", lambda: native_runner_host_move(run),
              source="krnl-api/src/sync_host/runner_move.rs")
    run.check("replica runner claim with its own device-local credential", lambda: replica_owned_runner(run),
              source="krnl-api/src/sync_host/runner_forward.rs:check_runner_key")
    handoff = runpy.run_path(str(TOOLS / "sync-native-authority-acceptance.py"))["transfer_runner_authority"]
    run.check("signed runner authority handoff and retired ledger", lambda: handoff(run),
              source="krnl-api/src/sync_host/runner_handoff.rs")
    run.check("human queue authority race, stable retry and stale rejection", lambda: human_queue_race(run),
              source="krnl-api/src/sync_host/work_queue.rs:queue_on_authority")
    run.check("human and agent work-queue attempt race", lambda: mixed_queue_race(run),
              mode=MODE, source="krnl-api/src/sync_host/work_queue.rs:queue_on_authority")
    run.check("release send/delete with counted integration stand-in", lambda: release_send_delete(run),
              mode=MODE, source="krnl-api/src/sync_host/release_feeds.rs", owner="m-fixe")
    run.check("accepted external release send with a lost reply", lambda: lost_external_send(run),
              mode=MODE, source="krnl-api/src/functions/release_feeds.rs", owner="m-fixe")
    run.check("simultaneous unlink preserves the other linked product", lambda: concurrent_product_unlink(run),
              mode=MODE, source="krnl-api/src/functions/what_changed/links.rs", owner="m-fixe")
    run.check("replica-originated unlink replays after authority restart",
              lambda: concurrent_product_unlink(run, replica_only=True),
              mode=MODE, source="krnl-api/src/sync_host/release_links.rs", owner="m-fixe")
    run.check("duplicate GitHub imports and lost HTTP reply", lambda: github_import_race(run),
              mode=MODE, source="krnl-api/src/sync_host/github_import.rs")


CASES = {
    "lifecycle": lifecycle,
    "offline-convergence": offline_convergence,
    "permissions-and-removal": permissions_and_removal,
    "bounded-catch-up": bounded_catch_up,
    "editors-and-imports": editors_and_imports,
    "files-and-secrets": files_and_secrets,
    "exactly-one-start": exactly_one_start,
    "normal-app-behavior": normal_app_behavior,
    "store-and-forward": store_and_forward,
    "release-evidence": release_evidence,
}
