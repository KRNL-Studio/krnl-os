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
from support import (
    Blocked, H1, api_barrier, attach_invite, attach_pair, connect, control, eventually, issue, issue_row,
    provision, provision_seam, require, status,
)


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
        for claim, (http_status, body) in zip(claims, answers):
            result = body.get("result", {})
            if http_status == 200 and result.get("won") is True:
                require("fence" in result and "token" not in result, "the shared reservation leaked its launch token")
                winners.append((claim, result["fence"]))
            else:
                require((http_status == 200 and result.get("won") is False)
                        or (http_status == 409 and body.get("error", {}).get("code") == "conflict"),
                        f"the competing claim returned HTTP {http_status} ({body.get('error', {}).get('code')})")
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
            run_args = {"runId": run_id}
            request_id = uuid4().hex

            def current():
                runs = a.rpc("query", "runs:list", {"workspaceId": workspace})
                return next(row["run"] for row in runs if row["run"]["_id"] == run_id)

            control(a, "pause", paused=True)
            try:
                b.rpc("mutation", "runs:release", run_args, op_id=request_id, timeout=harness.timeout)
            except H1["RpcError"] as error:
                require(error.data.get("code") == "unavailable", f"offline authority returned {error.data}")
            else:
                require(False, "a replica released a run without reaching its authority")
            require(current()["status"] != "cancelled", "authority loss changed the active run")
            control(a, "pause", paused=False)
            connect(a, b, harness.timeout)
            connect(b, a, harness.timeout)
            eventually("both native cores to finish their pull after authority return", lambda left: all(
                (status(core, left) or {}).get("state") == "up_to_date" for core in (a, b)
            ), harness.timeout)

            # Discard the first response body. A's own API is the commit witness before retry.
            connection = http.client.HTTPConnection("127.0.0.1", b.port, timeout=harness.timeout)
            try:
                connection.request("POST", "/api/rpc", json.dumps({"calls": [{
                    "kind": "mutation", "path": "runs:release", "args": run_args, "opId": request_id,
                }]}), {"Authorization": f"Bearer {b._token}", "Content-Type": "application/json"})
                with connection.getresponse() as dropped:
                    require(dropped.status == 200, f"restored native replica RPC returned HTTP {dropped.status}")
            finally:
                connection.close()
            released = eventually("the native authority to commit the release", lambda _: (
                row if (row := current())["status"] == "cancelled" and row.get("releasedAt") else None
            ), harness.timeout)
            first = b.rpc("mutation", "runs:release", run_args, op_id=request_id)
            second = b.rpc("mutation", "runs:release", run_args, op_id=request_id)
            require(first == second and current() == released and tally.read_text().splitlines() == ["start"],
                    "the signed release retry changed the committed run or started another process")
            return "outside its authority B was refused; after reconnect, a dropped reply replayed one durable release"

        run.check("paired B releases the native runner hold on A", release_from_replica,
                  source="krnl-api/src/sync_control.rs:361")
        return "two HTTP clients raced on A's pinned authority; one reservation, one permit, one inert start"


def human_queue_race(run):
    with run.native() as harness:
        a, b = harness.a, harness.b
        _, workspace, project, _, _ = provision(harness)
        attach_invite(harness, a, b)
        eventually("signed queue clients to catch up", lambda left: all(
            (status(core, left) or {}).get("state") == "up_to_date" for core in (a, b)
        ), harness.timeout)
        members = a.rpc("query", "members:list", {"workspaceId": workspace})
        member_ids = {row["member"].get("userId"): row["member"]["_id"] for row in members}
        reviewer, worker = (member_ids[c.rpc("query", "users:me")["_id"]] for c in (a, b))
        issue_id = issue(a, project, "Race one signed human work queue attempt")
        a.rpc("mutation", "workQueue:configure", {
            "issueId": issue_id, "workerId": worker, "reviewerId": reviewer,
            "dependsOn": [], "budgetMinutes": 10, "maxAttempts": 2,
        })
        def queue_call(path, args, op=None, *, core=b):
            call = {"kind": "mutation", "path": path, "args": args}
            if op:
                call["opId"] = op
            def send(left):
                (reply,) = core.request("POST", "/api/rpc", {"calls": [call]}, timeout=left)["results"]
                if core is b and op and reply.get("errorData", {}).get("code") == "unavailable":
                    return None
                return reply

            return eventually(f"authority reply to {path}", send, harness.timeout)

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
        stale = queue_call("workQueue:submit", submission, uuid4().hex)
        require(stale.get("errorData", {}).get("code") == "conflict",
                f"the stale submission did not return conflict: {stale!r}")
        require(issue_row(a, issue_id)["workQueue"]["revision"] == 2, "stale submit changed the authority revision")
        current = queue_call("workQueue:submit", {**submission, "revision": 2}, uuid4().hex)
        require(current["status"] == "success", "the current signed submission was refused")
        a.rpc("mutation", "workQueue:review", {
            "issueId": issue_id, "revision": 3, "accept": True, "note": "Verified",
        })
        for core in (a, b):
            eventually(f"{core.name} accepted queue result", lambda left: (
                (issue_row(core, issue_id, left) or {}).get("workQueue", {}).get("state") == "accepted"
            ), harness.timeout)
        return "two replica clients raced one revision; one durable attempt, stable retry and stale submit refusal"


def native_runner_host_move(run):
    with run.native() as harness:
        a, b = harness.a, harness.b
        owner, workspace, project, person, _ = provision(harness)
        attach_pair(harness, a, b, owner, person)
        api_barrier(harness, project, "runner reassignment")
        runners = {}
        for device in ("h4-first-runner", "h4-second-runner"):
            name = f"codex@{device}"
            key = a.rpc("mutation", "keys:create", {"workspaceId": workspace, "label": device})["key"]
            poll = {"device": device, "agents": [name], "authorize": True, "sealed": True, "levels": True}
            code, _ = runner_call(a, harness.timeout, key, name, "runner_poll", poll)
            require(code == 200, f"{device} could not check in on the authority")
            runners[device] = (key, name, poll)
        first, second = runners
        availability = a.rpc("query", "runLimits:availability", {"workspaceId": workspace, "refreshAt": 0})
        hosts = {row["device"]: row["agentId"] for row in availability if row.get("runner") and row.get("device")}
        agent = a.rpc("mutation", "agents:createAgent", {
            "workspaceId": workspace, "hostId": hosts[first], "name": "H4 reassigned agent",
        })

        def send(device, action, args):
            key, name, _ = runners[device]
            return runner_call(a, harness.timeout, key, name, action, args)

        def offered(device, run_id):
            code, body = send(device, "runner_poll", runners[device][2])
            require(code == 200, f"{device} could not poll the authority")
            return any(row["id"] == run_id for row in body["result"]["runs"])

        held = a.rpc("action", "runs:start", {"agentId": agent, "prompt": "Hold without spawning"})
        require(offered(first, held) and not offered(second, held), "the held run was offered to the wrong runner")
        nonce = uuid4().hex
        claim = {"id": held, "device": first, "nonce": nonce, "hold": True, "levels": True,
                 "authorityEpoch": 1, "generation": 0}
        code, body = send(first, "run_claim", claim)
        require(code == 200 and body["result"]["won"] is True, "first runner could not reserve its fixture")
        change = {
            "memberId": agent, "hostId": hosts[second],
            "authority": {"requestId": uuid4().hex, "expectedHostId": hosts[first]},
        }
        def replica_authority(path, args, op_id=None):
            def send_to_authority(left):
                try:
                    return (b.rpc("mutation", path, args, op_id=op_id, timeout=left),)
                except H1["RpcError"] as error:
                    if error.data.get("code") == "unavailable":
                        return None
                    raise

            return eventually(f"authority reply to {path}", send_to_authority, harness.timeout)[0]

        try:
            replica_authority("agents:updateAgent", change)
        except H1["RpcError"] as error:
            require(error.data.get("code") == "conflict", f"held host move returned {error.data!r}")
        else:
            require(False, "a signed host move succeeded with an unreleased reservation")
        replica_authority("runs:release", {"runId": held}, op_id=uuid4().hex)
        first_move = replica_authority("agents:updateAgent", change)
        require(replica_authority("agents:updateAgent", change) == first_move,
                "the same signed host move changed its receipt")
        following = a.rpc("action", "runs:start", {"agentId": agent, "prompt": "Run on the successor host"})
        require(offered(second, following) and not offered(first, following),
                "the former runner can poll the successor's work or the successor cannot see it")
        code, body = send(first, "run_claim", claim)
        error = body.get("error", {}).get("code")
        result = body.get("result", {})
        require((code, error) in ((404, "not_found"), (409, "conflict"))
                or (code == 200 and result.get("won") is False and "fence" not in result and "token" not in result),
                f"the former runner's replay was not refused: HTTP {code} ({error}), won={result.get('won')!r}")
        runs = a.rpc("query", "runs:list", {"workspaceId": workspace})
        cancelled = next(row["run"] for row in runs if row["run"]["_id"] == held)
        require(cancelled.get("status") == "cancelled" and cancelled.get("releasedAt"),
                "the former runner's replay altered the cancelled run")
        return f"paired B moved the runner after release; old replay returned HTTP {code} and only the successor received work"


def replica_owned_runner(run):
    with run.native() as harness:
        a, b = harness.a, harness.b
        owner, workspace, project, person, _ = provision(harness)
        attach_pair(harness, a, b, owner, person)
        api_barrier(harness, project, "replica runner credentials")
        device = "h4-replica-runner"
        agent = f"codex@{device}"
        key = b.rpc("mutation", "keys:create", {"workspaceId": workspace, "label": device})["key"]

        def replica_runner(action, args):
            def send(left):
                code, body = runner_call(b, left, key, agent, action, args)
                error = body.get("error", {})
                if error.get("code") == "unavailable" and (
                    error.get("message") == "The shared workspace authority is unavailable"
                ):
                    return None
                return code, body

            return eventually(f"authority reply to {action}", send, harness.timeout)

        poll = {"device": device, "agents": [agent], "authorize": True, "sealed": True, "levels": True}
        code, body = replica_runner("runner_poll", poll)
        refusal = body.get("error", {})
        error = refusal.get("code")
        masked_refusal = code == 503 and error == "unavailable" and refusal.get("message") == "Authority refused the agent call"
        if code in (401, 503) and (error == "unauthenticated" or masked_refusal):
            def registered(core):
                rows = core.rpc("query", "keys:list", {"workspaceId": workspace})
                return any(row.get("label") == device for row in rows)

            require(registered(b) and not registered(a), "the refusal did not match a replica-only credential")
            raise Blocked(f"m-h2: authority lacks a binding for B's device-local runner key (HTTP {code} {error})")
        require(code == 200, f"the replica-owned runner's forwarded poll returned HTTP {code} ({error})")
        runners = a.rpc("query", "runLimits:availability", {"workspaceId": workspace, "refreshAt": 0})
        runner = next((row["agentId"] for row in runners if row.get("device") == device and row["runner"]), None)
        require(runner is not None, "the paired runner checked in without registering on the authority")
        run_id = a.rpc("action", "runs:start", {"agentId": runner, "prompt": "Replica-owned runner"})
        code, body = replica_runner("run_claim", {
            "id": run_id, "device": device, "nonce": uuid4().hex, "hold": True, "levels": True,
            "authorityEpoch": 1, "generation": 0,
        })
        require(code == 200 and body.get("result", {}).get("won") is True,
                "the paired runner did not reserve the run through the native authority")
        return "B minted its own credential and reserved one run on the authority through production controls"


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
