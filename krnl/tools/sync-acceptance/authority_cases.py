"""Exercise the native launch fence with inert HTTP runner clients."""

from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.client
import json
import secrets
import subprocess
import sys
from threading import Barrier
from uuid import uuid4

from hosted import fixture
from support import Blocked, H1, attach_pair, issue, issue_row, provision, provision_seam, require


def runner_call(core, timeout, key, agent, action, args):
    connection = http.client.HTTPConnection("127.0.0.1", core.port, timeout=timeout)
    try:
        connection.request(
            "POST", "/api/agent", json.dumps({"agent": agent, "action": action, "args": args}),
            {"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
        )
        with connection.getresponse() as response:
            return response.status, json.load(response)
    finally:
        connection.close()


def race(operation, inputs, timeout):
    start = Barrier(len(inputs), timeout=timeout)

    def together(args):
        start.wait()
        return operation(args)

    with ThreadPoolExecutor(max_workers=len(inputs)) as clients:
        return list(clients.map(together, inputs))


def native_launch_fence(run):
    with run.native() as harness:
        a, b = harness.a, harness.b
        owner, workspace, _, person, _ = provision(harness)
        attach_pair(harness, a, b, owner, person)
        device = "h4-fixture"
        agent = f"codex@{device}"
        key = a.rpc("mutation", "keys:create", {"workspaceId": workspace, "label": "H4 inert runner"})["key"]

        def send(action, args):
            return runner_call(a, harness.timeout, key, agent, action, args)

        def success(action, args):
            status, body = send(action, args)
            require(status == 200, f"{action} returned HTTP {status} ({body.get('error', {}).get('code')})")
            return body["result"]

        poll = {"device": device, "agents": [agent], "authorize": True, "sealed": True, "levels": True}
        success("runner_poll", poll)
        runners = a.rpc("query", "runLimits:availability", {"workspaceId": workspace, "refreshAt": 0})
        agent_id = next(row["agentId"] for row in runners if row.get("device") == device and row["runner"])
        run_id = a.rpc("action", "runs:start", {"agentId": agent_id, "prompt": "Inert launch fixture"})
        pending = success("runner_poll", poll)["runs"]
        require(any(row["id"] == run_id for row in pending), "the queued fixture was absent from the runner poll")

        claims = [{
            "id": run_id, "device": device, "nonce": uuid4().hex, "hold": True, "levels": True,
            "authorityEpoch": 1, "generation": 0,
        } for _ in range(2)]
        answers = race(lambda args: send("run_claim", args), claims, harness.timeout)
        winners = []
        for claim, (status, body) in zip(claims, answers):
            result = body.get("result", {})
            if status == 200 and result.get("won") is True:
                require("fence" in result and "token" not in result, "the shared reservation leaked its launch token")
                winners.append((claim, result["fence"]))
            else:
                require((status == 200 and result.get("won") is False)
                        or (status == 409 and body.get("error", {}).get("code") == "conflict"),
                        f"the competing claim returned HTTP {status} ({body.get('error', {}).get('code')})")
        require(len(winners) == 1, f"expected one authority reservation, got {len(winners)}")
        (winner, fence), = winners
        redemption = {
            "id": run_id, "nonce": winner["nonce"], "requestId": uuid4().hex, "fence": fence, "operation": "redeem",
        }
        tally = run.root / "runner-starts.txt"

        def redeem(args):
            result = success("run_update", args)
            if result.get("mayStart") is True:
                subprocess.run([
                    sys.executable, "-c",
                    "from pathlib import Path; import sys\n"
                    "with Path(sys.argv[1]).open('a') as log: log.write('start\\n')",
                    str(tally),
                ], check=True, timeout=harness.timeout)
            else:
                require(result.get("mayStart") is False and "token" not in result,
                        "a denied redemption did not explicitly withhold the permit")
            return result.get("mayStart")

        permits = race(redeem, (redemption, redemption), harness.timeout)
        require(permits.count(True) == 1 and permits.count(False) == 1,
                "the authority issued the wrong number of launch permits")
        require(redeem(redemption) is False and tally.read_text().splitlines() == ["start"],
                "replaying the redemption launched another process")

        def release_from_replica():
            try:
                b.rpc("mutation", "runs:release", {"runId": run_id}, op_id=uuid4().hex)
            except H1["RpcError"] as error:
                if error.data.get("code") == "unavailable":
                    raise Blocked("H3's native admission listener still refuses the signed H2 release command") from None
                raise
            runs = a.rpc("query", "runs:list", {"workspaceId": workspace})
            released = next(row["run"] for row in runs if row["run"]["_id"] == run_id)
            require(released["status"] == "cancelled" and released.get("releasedAt"),
                    "B's signed release did not cancel the active hold on A")

        run.check("paired B releases the native runner hold on A", release_from_replica,
                  source="krnl-api/src/sync_control.rs:361")
        return "two HTTP clients raced on A's pinned authority; one reservation, one permit, one inert start"


def human_queue_race(run):
    with run.seam() as harness:
        a, b = harness.a, harness.b
        workspace, project = provision_seam(harness)
        members = a.rpc("query", "members:list", {"workspaceId": workspace})
        member_ids = {row["member"].get("userId"): row["member"]["_id"] for row in members}
        reviewer, worker = (member_ids[c.rpc("query", "users:me")["_id"]] for c in (a, b))
        issue_id = issue(a, project, "Race one signed human work queue attempt")
        a.rpc("mutation", "workQueue:configure", {
            "issueId": issue_id, "workerId": worker, "reviewerId": reviewer,
            "dependsOn": [], "budgetMinutes": 10, "maxAttempts": 2,
        })
        require(issue_row(b, issue_id) is None, "the queue was replicated before the authority test")

        def queue_call(path, args, op=None, *, core=b):
            call = {"kind": "mutation", "path": path, "args": args}
            if op:
                call["opId"] = op
            (reply,) = core.request("POST", "/api/rpc", {"calls": [call]})["results"]
            return reply

        def claim(op):
            return queue_call("workQueue:claim", {"issueId": issue_id, "revision": 1}, op)

        requests = (uuid4().hex, uuid4().hex)
        first, second = race(claim, requests, harness.timeout)
        require(first["status"] == "success" and second == first and first["value"]["revision"] == 2,
                "two claims by the same signed member did not return one revision receipt")
        require(claim(requests[0]) == first,
                "retrying the winning signed queue request changed its receipt")
        require(issue_row(a, issue_id)["workQueue"]["attempts"] == 1,
                "the authority consumed more than one queue attempt")
        other = queue_call("workQueue:claim", {"issueId": issue_id, "revision": 1}, uuid4().hex, core=a)
        require(other.get("errorData", {}).get("code") in ("conflict", "forbidden"),
                "the other signed member acquired the same queue attempt")
        submission = {
            "issueId": issue_id, "revision": 1, "summary": "Fixture work completed",
            "pullRequest": "https://github.com/example/project/pull/3", "evidenceUrl": "https://example.com/evidence",
        }
        stale = queue_call("workQueue:submit", submission)
        require(stale.get("errorData", {}).get("code") == "conflict", "the authority accepted a stale submission")
        current = queue_call("workQueue:submit", {**submission, "revision": 2})
        require(current["status"] == "success", "the current signed submission was refused")
        a.rpc("mutation", "workQueue:review", {
            "issueId": issue_id, "revision": 3, "accept": True, "note": "Verified",
        })
        harness.flush()
        harness.wait_for_quiescence()
        for core in (a, b):
            require(issue_row(core, issue_id)["workQueue"]["state"] == "accepted",
                    f"{core.name} did not project the accepted queue result")
        return "two replica clients raced one revision; one durable attempt, stable retry and stale submit refusal"


def mixed_queue_race(run):
    with run.seam() as harness:
        a, b = harness.a, harness.b
        workspace, project = provision_seam(harness)
        key = secrets.token_hex(24)
        fixture(a, "seedQueueCredential", peer=harness.transport.addresses[b.name]["id"],
                hash=hashlib.sha256(key.encode()).hexdigest())
        agent = "codex@h4-queue"
        status, _ = runner_call(a, harness.timeout, key, agent, "checkin", {})
        require(status == 200, "the inert queue client could not check in at the authority")
        owner = a.rpc("query", "users:me")["_id"]
        members = [row["member"] for row in a.rpc("query", "members:list", {"workspaceId": workspace})]
        worker = next(row["_id"] for row in members if row.get("name") == agent)
        reviewer = next(row["_id"] for row in members if row.get("userId") == owner)
        allocated = issue(a, project, "One shared agent and human queue attempt")
        a.rpc("mutation", "workQueue:configure", {
            "issueId": allocated, "workerId": worker, "reviewerId": reviewer,
            "dependsOn": [], "budgetMinutes": 10, "maxAttempts": 2,
        })
        harness.flush()

        def attempt(client):
            if client == "agent":
                return runner_call(b, harness.timeout, key, agent, "issue_update",
                                   {"id": allocated, "claim": True, "revision": 1})
            call = {"kind": "mutation", "path": "workQueue:claim", "opId": uuid4().hex,
                    "args": {"issueId": allocated, "revision": 1}}
            return b.request("POST", "/api/rpc", {"calls": [call]})["results"][0]

        automated, human = race(attempt, ("agent", "human"), harness.timeout)
        require(automated[0] == 200, f"assigned agent's authority claim returned {automated[0]}: {automated[1]}")
        require(human.get("errorData", {}).get("code") in ("forbidden", "conflict"),
                "the simultaneous human client also acquired the assigned agent's attempt")
        queue = issue_row(a, allocated)["workQueue"]
        require(queue["attempts"] == 1 and queue["claimedBy"] == worker, "the authority recorded the wrong queue attempt")
        harness.flush()
        require(issue_row(b, allocated)["workQueue"] == queue, "B did not apply the single recorded attempt")
        return "the assigned agent won one signed attempt while the simultaneous human client was refused"
