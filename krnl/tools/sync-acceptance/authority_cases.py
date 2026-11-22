"""Exercise the native launch fence with inert HTTP runner clients."""

from concurrent.futures import ThreadPoolExecutor
import http.client
import json
import subprocess
import sys
from threading import Barrier
from uuid import uuid4

from support import attach_pair, provision, require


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
        return "two HTTP clients raced on A's pinned authority; one reservation, one permit, one inert start"
