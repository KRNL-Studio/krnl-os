#!/usr/bin/env python3
"""Verify that ordinary native replicas can use the signed authority listener."""

import argparse
from pathlib import Path
import sys
from uuid import uuid4

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).with_name("sync-acceptance")))
from authority_cases import race, runner_call
from support import Run, attach_invite, attach_pair, eventually, issue, issue_row, provision, require, status


def wait_for_catch_up(harness):
    eventually("both native cores to finish a pull", lambda left: all(
        status(core, left)["state"] == "up_to_date" for core in (harness.a, harness.b)
    ), harness.timeout)


def release_once(run):
    with run.native() as harness:
        a, b = harness.a, harness.b
        owner, workspace, _, person, _ = provision(harness)
        attach_pair(harness, a, b, owner, person)
        wait_for_catch_up(harness)
        device = "inert-authority-fixture"
        agent = f"codex@{device}"
        key = a.rpc("mutation", "keys:create", {
            "workspaceId": workspace, "label": "Native authority fixture",
        })["key"]

        def runner(action, args):
            status, answer = runner_call(a, harness.timeout, key, agent, action, args)
            require(status == 200, f"{action} returned HTTP {status}")
            return answer["result"]

        poll = {"device": device, "agents": [agent], "authorize": True, "sealed": True, "levels": True}
        runner("runner_poll", poll)
        available = a.rpc("query", "runLimits:availability", {"workspaceId": workspace, "refreshAt": 0})
        agent_id = next(row["agentId"] for row in available if row.get("device") == device and row["runner"])
        run_id = a.rpc("action", "runs:start", {"agentId": agent_id, "prompt": "Inert release fixture"})
        require(any(row["id"] == run_id for row in runner("runner_poll", poll)["runs"]), "runner did not see the fixture")

        nonce = uuid4().hex
        held = runner("run_claim", {
            "id": run_id, "device": device, "nonce": nonce, "hold": True, "levels": True,
            "authorityEpoch": 1, "generation": 0,
        })
        require(held.get("won") is True and "fence" in held, "authority did not reserve the run")
        redeemed = runner("run_update", {
            "id": run_id, "nonce": nonce, "requestId": uuid4().hex, "fence": held["fence"], "operation": "redeem",
        })
        require(redeemed.get("mayStart") is True, "authority did not activate the reservation")

        op_id = uuid4().hex

        def release():
            return b.rpc("mutation", "runs:release", {"runId": run_id}, op_id=op_id)

        def current():
            rows = a.rpc("query", "runs:list", {"workspaceId": workspace})
            return next(row["run"] for row in rows if row["run"]["_id"] == run_id)

        before = current()
        require(before["status"] != "cancelled" and not before.get("releasedAt"), "fixture was already released")
        result = release()
        released = current()
        require(released["status"] == "cancelled" and released.get("releasedAt"), "replica did not release the run on A")
        require(release() == result and current() == released, "retry changed the authority's release result or row")
        return "the paired replica released one active run on A and replayed the same receipt"


def claim_once(run):
    with run.native() as harness:
        a, b = harness.a, harness.b
        owner, workspace, project, _, _ = provision(harness)
        worker = attach_invite(harness, a, b)["_id"]
        wait_for_catch_up(harness)
        members = a.rpc("query", "members:list", {"workspaceId": workspace})
        by_user = {row["member"]["userId"]: row["member"]["_id"] for row in members}
        issue_id = issue(a, project, "Native replica queue claim")
        a.rpc("mutation", "workQueue:configure", {
            "issueId": issue_id, "workerId": by_user[worker], "reviewerId": by_user[owner],
            "dependsOn": [], "budgetMinutes": 10, "maxAttempts": 2,
        })

        def claim(op_id):
            return b.rpc("mutation", "workQueue:claim", {"issueId": issue_id, "revision": 1}, op_id=op_id)

        requests = (uuid4().hex, uuid4().hex)
        first, second = race(claim, requests, harness.timeout)
        require(first == second and first["revision"] == 2, "replica claims did not acknowledge one revision")
        require(claim(requests[0]) == first, "retry changed the claim response")
        job = issue_row(a, issue_id)["workQueue"]
        require(job["attempts"] == 1 and job["revision"] == 2 and job["claimedBy"] == by_user[worker],
                "the authority did not record exactly one attempt under the signed member")
        return "two replica claims and a retry produced one human queue attempt on A"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--core", type=Path, required=True)
    parser.add_argument("--scratch", type=Path, required=True)
    parser.add_argument("--timeout", type=float, default=90)
    args = parser.parse_args()
    args.core = args.core.resolve(strict=True)
    args.scratch.mkdir(parents=True, exist_ok=True)
    args.profile_probe = args.findings = None
    results = []
    for name, case in (("native-release", release_once), ("native-claim", claim_once)):
        run = Run(name, args)
        with run.scratch():
            run.check(name, lambda: case(run))
        result, = run.checks
        results.append(result["status"])
        print(f"{result['status'].upper()}: {name} - {result.get('detail', '')}", flush=True)
        print(f"Retained profiles in {run.root}", flush=True)
    return int(any(status != "pass" for status in results))


if __name__ == "__main__":
    sys.exit(main())
