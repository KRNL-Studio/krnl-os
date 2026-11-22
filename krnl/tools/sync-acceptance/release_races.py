"""Exercise the release authority and independently read the provider and app ledgers."""

import http.client
import json
from uuid import uuid4

from authority_cases import race
from files_fixture import ORIGIN, PRODUCT, PRODUCT_SECRET, arm_product
from hosted import fixture
from integrations import REPO, configure_github, github_routes, reply, send_merge_webhook
from support import Failure, H1, eventually, provision_seam, require


SECOND = "h4-second-release-product"


def release_fixture(core, action, **args):
    connection = http.client.HTTPConnection("127.0.0.1", core.port, timeout=core._timeout)
    headers = {"Authorization": f"Bearer {core._token}", "Content-Type": "application/json"}
    try:
        connection.request("POST", "/api/test/h4-release-fixture", json.dumps({"action": action, **args}), headers)
        with connection.getresponse() as response:
            body = json.load(response)
            require(response.status == 200,
                    f"{core.name} release fixture {action} returned HTTP {response.status}: {body!r}")
            return body
    finally:
        connection.close()


def setup_feeds(harness, products):
    a, b = harness.a, harness.b
    workspace, project = provision_seam(harness)
    fixture(a, "armOutbound", replies=github_routes())
    repo = configure_github(harness, project, workspace)
    if len(products) > 1:
        # Reproduce the old multi-product fixture as a negative assertion only.
        fixture(a, "armOutbound", replies=[
            reply("POST", ORIGIN + "/api/integration/krnl", {
                "ok": True, "data": {"products": [{"id": p, "name": p} for p in products]},
            }, command="workspace.get"),
        ])
        try:
            a.rpc("action", "whatChanged:link", {
                "projectId": project, "origin": ORIGIN, "productId": products[0],
                "token": f"{PRODUCT_SECRET}-too-wide",
            })
        except H1["RpcError"] as error:
            require(error.data.get("code") == "token_scope", "a multi-product response must fail scope validation")
            print("PROOF broad fixture token refused with token_scope", flush=True)
        else:
            raise Failure("multi-product fixture token reached the unlink scenario")
    for product in products:
        fixture(a, "armOutbound", replies=[
            reply("POST", ORIGIN + "/api/integration/krnl", {
                "ok": True, "data": {"products": [{"id": product, "name": product}]},
            }, command="workspace.get"),
            *github_routes(),
        ])
        a.rpc("action", "whatChanged:link", {
            "projectId": project, "origin": ORIGIN, "productId": product,
            "token": f"{PRODUCT_SECRET}-{product}",
        })
        a.rpc("mutation", "releaseFeeds:set", {
            "projectId": project, "githubRepoId": repo, "productId": product, "mode": "pulls",
        }, op_id=uuid4().hex)
    harness.flush((b, a))
    harness.wait_for_quiescence()
    return project, repo


def reply_after_authority_ready(run, core, kind, path, args, op_id, timeout):
    def request(left):
        try:
            return (core.rpc(kind, path, args, op_id=op_id, timeout=left),)
        except H1["RpcError"] as error:
            if run.authority_refused(path, error.data):
                return None
            raise

    return eventually(f"authority reply to {path}", request, timeout)[0]


def lost_external_send(run):
    with run.seam(integrations=True) as harness:
        a, b = harness.a, harness.b
        project, repo = setup_feeds(harness, (PRODUCT,))
        harness.transport.request(a, "stop", timeout=harness.timeout)
        harness.launch_args = lambda core: () if core is a else ("--h4-memory-github",)
        harness.restart(a)
        arm_product(a)
        release_fixture(a, "loseCaptureReply")
        try:
            release_fixture(a, "loseCaptureReply")
        except Failure as error:
            require("HTTP 409" in str(error) and "File exists" in str(error),
                    "second arming should fail solely because the independent ledger already exists")
            print("PROOF duplicate provider arming returns HTTP 409 File exists", flush=True)
        else:
            raise Failure("the fixture let a second arm erase its provider ledger")
        harness.heal()
        harness.flush((b, a))

        def snapshot():
            return release_fixture(a, "snapshot", project=project)

        delivery = "h4-release-provider-accepted-without-reply"
        send_merge_webhook(a, delivery, harness.timeout)
        try:
            eventually("the provider to accept the first capture durably",
                       lambda _: release_fixture(a, "providerLedger"), harness.timeout)
            started = snapshot()
            require(len(started["queue"]) == 1, "the first webhook did not create exactly one owner queue row")
            original, = started["queue"]
            fence = started["fence"]
            require(original["sendId"] and fence and fence["phase"] == "started",
                    "the first capture was accepted without a started authority fence")
        finally:
            release_fixture(a, "dropReply")

        def stopped(_):
            rows = snapshot()["queue"]
            return len(rows) == 1 and rows[0]["state"] == "stopped"

        eventually("the lost reply to stop its original send", stopped, harness.timeout)
        send_merge_webhook(a, delivery, harness.timeout)
        view = b.rpc("query", "releaseFeeds:list", {"projectId": project, "productId": PRODUCT})
        authority = view["authorityDevice"]
        require(authority and not view["canRetryHere"], "the replica did not identify the signed release authority")
        try:
            hint = b.rpc("mutation", "releaseFeeds:retry", {
                "projectId": project, "githubRepoId": repo, "productId": PRODUCT,
            }, op_id=uuid4().hex)
        except H1["RpcError"] as error:
            run.authority_refused("releaseFeeds:retry", error.data)
            hint = error.data
        require(isinstance(hint, dict) and hint.get("code") == "retry_on_device"
                and hint.get("device") == authority, f"replica retry did not point back to the original authority: {hint!r}")
        release_fixture(a, "sweep")
        harness.wait_for_quiescence()

        expected_key = {"productId": PRODUCT, "repository": REPO, "pull": 4}
        ledger = release_fixture(a, "providerLedger")
        final = snapshot()
        harness.transport.request(a, "stop", timeout=harness.timeout)
        harness.restart(a)
        # Preserve the independent first ledger. A fresh listener after the process
        # restart records every unexpected repeat under the original logical keys.
        ledger_path = a.db.with_suffix(".h4-provider-ledger.jsonl")
        ledger_path.rename(ledger_path.with_suffix(".before-restart.jsonl"))
        arm_product(a)
        release_fixture(a, "loseCaptureReply")
        harness.heal()
        harness.flush((b, a))
        send_merge_webhook(a, delivery, harness.timeout)
        args = {"projectId": project, "githubRepoId": repo, "productId": PRODUCT}
        authority_retry = a.rpc("mutation", "releaseFeeds:retry", args, op_id=uuid4().hex)
        require(authority_retry == 0, "authority retried a send whose outcome remains unknown")
        release_fixture(a, "sweep")
        harness.wait_for_quiescence()
        after_restart = snapshot()
        post_restart_ledger = release_fixture(a, "providerLedger")
        require(not post_restart_ledger and after_restart == final,
                "restarting the authority changed the stopped send or attempted another provider request")
        (run.root / "lost-release-send.json").write_text(json.dumps({
            "provider": ledger, "before": started, "after": final, "replica_retry_hint": hint,
            "after_restart": after_restart, "post_restart_provider": post_restart_ledger,
        }, indent=2) + "\n")
        require(ledger == [{"key": expected_key, "accepted": True}],
                f"the provider did not record exactly one attempt and one acceptance: {ledger!r}")
        require(final["queue"] == [{**original, "state": "stopped"}],
                "the authority changed the original stopped queue row or send ID")
        require(final["fence"] == fence, "the authority retired or replaced the uncertain send fence")
        feed, = final["feeds"]
        require(feed["last"] and feed["last"]["ok"] is False and "unknown" in feed["last"]["message"],
                "the feed did not report the original send outcome as unknown")
        return "provider accepted exactly one attempt; the original queue row, send ID and started fence survived replay and sweep"


def concurrent_product_unlink(run, *, replica_only=False):
    with run.seam(integrations=True) as harness:
        a, b = harness.a, harness.b
        project, _ = setup_feeds(harness, (PRODUCT, SECOND))

        def snapshot():
            return release_fixture(a, "snapshot", project=project)

        before = snapshot()
        feeds = {row["productId"]: row["id"] for row in before["feeds"]}
        require(set(feeds) == {PRODUCT, SECOND}, "setup did not create both feeds")
        queue = {product: release_fixture(a, "queueWaiting", feed=feed) for product, feed in feeds.items()}
        before = snapshot()
        require(set(before["links"]) == {PRODUCT, SECOND}
                and {row["productId"] for row in before["credentials"] if row["present"]} == {PRODUCT, SECOND}
                and {row["id"] for row in before["queue"] if row["state"] == "waiting" and not row["sendId"]}
                == set(queue.values())
                and (before["fence"] is None or before["fence"]["phase"] == "finished"),
                "fixture dispatch had already started or one product was missing")

        unlink = {"projectId": project, "productId": PRODUCT}

        def execute(item):
            core, operation = item
            try:
                return "success", core.rpc("action", "whatChanged:unlink", unlink, op_id=operation)
            except H1["RpcError"] as error:
                if core is b and run.authority_refused("whatChanged:unlink", error.data):
                    return "authority unavailable", error.data
                return "refused", error.data

        operations = ((a, uuid4().hex), (b, uuid4().hex))
        outcomes = (None, execute(operations[1])) if replica_only else race(execute, operations, harness.timeout)
        winners = [index for index, outcome in enumerate(outcomes) if outcome and outcome[0] == "success"]
        require(len(winners) == 1, f"expected one successful unlink, got {outcomes!r}")
        winner, = winners
        other = outcomes[1 - winner]
        if other:
            state, loser = other
            require(state == "authority unavailable"
                    or state == "refused" and loser.get("code") in ("conflict", "not_found"),
                    f"the other unlink returned an unexpected result: {loser!r}")
        core, operation = operations[winner]
        # The durable replay comes from the authority after restarting it.
        harness.restart(a)
        fixture(a, "armOutbound", replies=github_routes())
        harness.heal()
        harness.flush((b, a))
        try:
            replay = {"reply": reply_after_authority_ready(
                run, core, "action", "whatChanged:unlink", unlink, operation, harness.timeout,
            )}
        except H1["RpcError"] as error:
            replay = {"error": error.data}

        after = snapshot()
        harness.flush((b, a))
        harness.wait_for_quiescence()
        remote = b.rpc("query", "whatChanged:status", {"projectId": project})
        replica_products = [item["productId"] for item in remote["products"]]
        evidence = "replica-product-unlink.json" if replica_only else "concurrent-product-unlink.json"
        (run.root / evidence).write_text(json.dumps({
            "before": before, "after": after, "replica_products": replica_products,
            "winner": core.name, "winner_op_id": operation, "outcomes": outcomes, "replay": replay,
        }, indent=2) + "\n")
        require(after["links"] == [SECOND] and after["credentials"] == [{"productId": SECOND, "present": 1}]
                and after["feeds"] == [row for row in before["feeds"] if row["id"] == feeds[SECOND]]
                and after["queue"] == [row for row in before["queue"] if row["id"] == queue[SECOND]],
                "authority unlink left P behind or changed Q's original link, credential, feed or queue")
        require(replica_products == [SECOND], "the replica did not project exactly the untouched product")
        require(replay == {"reply": outcomes[winner][1]},
                f"{core.name} replayed the winning operation and returned {replay!r} instead of its receipt")
        return f"{core.name} unlinked once and replayed the full receipt after A restarted; Q retained both independent views"
