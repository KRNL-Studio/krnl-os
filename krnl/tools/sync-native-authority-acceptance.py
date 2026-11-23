#!/usr/bin/env python3
"""Verify that ordinary native replicas can use the signed authority listener."""

import argparse
from pathlib import Path
import subprocess
import sys
from uuid import uuid4

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).with_name("sync-acceptance")))
from authority_cases import race, runner_call
from support import (
    H1, Run, api_barrier, attach_invite, attach_pair, control, eventually, issue, issue_row, provision, refused, require,
    status, user_is,
)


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


def transfer_runner_authority(run):
    with run.native() as harness:
        a, b = harness.a, harness.b
        owner, workspace, project, person, _ = provision(harness)
        attach_pair(harness, a, b, owner, person)
        api_barrier(harness, project, "runner authority handoff")
        device = "inert-handoff"
        agent = f"codex@{device}"
        key = b.rpc("mutation", "keys:create", {"workspaceId": workspace, "label": device})["key"]

        retry_authority = getattr(run.args, "retry_authority", False)

        def runner(action, args):
            retry = retry_authority and action in ("runner_poll", "run_claim")

            def send(left):
                code, body = runner_call(b, left, key, agent, action, args)
                error = body.get("error", {})
                unavailable = run.authority_refused(action, error)
                if retry and unavailable:
                    return None
                require(code == 200, f"{action} returned HTTP {code} ({error.get('code')}): {error.get('message', '')}")
                return body["result"]

            if retry:
                # Check-in is idempotent and a claim reuses its nonce. Preserve the first redeem result.
                return eventually(f"{action} to reach the signed authority", send, harness.timeout)
            return send(harness.timeout)

        poll = {"device": device, "agents": [agent], "authorize": True, "sealed": True, "levels": True}
        revoked = b.rpc("mutation", "keys:create", {"workspaceId": workspace, "label": "Revoked replica probe"})
        b.rpc("mutation", "keys:revoke", {"keyId": revoked["id"]})
        code, _ = runner_call(b, harness.timeout, revoked["key"], agent, "runner_poll", poll)
        require(code == 401, "the replica forwarded a revoked runner credential")
        runner("runner_poll", poll)
        available = a.rpc("query", "runLimits:availability", {"workspaceId": workspace, "refreshAt": 0})
        agent_id = next(row["agentId"] for row in available if row.get("device") == device and row["runner"])
        route = {"successor": status(b)["address"]["id"], "expectedEpoch": 1}

        def queue(core, epoch):
            run_id = core.rpc("action", "runs:start", {"agentId": agent_id, "prompt": f"Epoch {epoch} fixture"})
            offer = next((row for row in runner("runner_poll", poll)["runs"] if row["id"] == run_id), None)
            require(offer and offer["authorityEpoch"] == epoch and offer["generation"] == 0,
                    f"the runner did not receive an epoch-{epoch} offer")
            claim = {
                "id": run_id, "device": device, "nonce": uuid4().hex, "hold": True, "levels": True,
                "authorityEpoch": offer["authorityEpoch"], "generation": offer["generation"],
            }
            return run_id, claim

        first, claim = queue(a, 1)
        held = runner("run_claim", claim)
        require(held["won"] is True, "the replica key did not reserve the run on epoch one")
        refused(a, "handoff_authority", 409, "profile_conflict", **route)
        release_op = uuid4().hex

        def release(left):
            try:
                b.rpc("mutation", "runs:release", {"runId": first}, op_id=release_op, timeout=left)
            except H1["RpcError"] as error:
                unavailable = run.authority_refused("runs:release", error.data)
                if retry_authority and unavailable:
                    return False
                raise
            return True

        if retry_authority:
            eventually("release to reach the signed authority", release, harness.timeout)
        else:
            release(harness.timeout)
        api_barrier(harness, project, "released runner")
        ticket = control(a, "handoff_authority", **route)["transfer"]
        require(control(a, "handoff_authority", **route)["transfer"] == ticket,
                "retry did not return the same retired transfer")
        refused(a, "accept_authority", 409, "profile_conflict", transfer=ticket)
        require(control(b, "accept_authority", transfer=ticket)["authorityEpoch"] == 2,
                "the recipient did not activate epoch two")
        require(control(b, "accept_authority", transfer=ticket)["authorityEpoch"] == 2,
                "the recipient could not replay the committed handoff")
        harness.stop(a)
        harness.restart(b)
        eventually("successor reopened its signed endpoint", lambda left: status(b, left)["address"], harness.timeout)
        user_is(b, owner, person, harness.timeout)
        previous_code, previous = runner_call(b, harness.timeout, key, agent, "run_claim", claim)
        require(previous_code != 200 or previous.get("result", {}).get("won") is not True,
                "the retired claim could still win after restart")
        second, claim = queue(b, 2)
        claims = (claim, {**claim, "nonce": uuid4().hex})
        answers = race(
            lambda args: runner_call(b, harness.timeout, key, agent, "run_claim", args), claims, harness.timeout,
        )
        winners = [(args, body["result"]["fence"]) for args, (code, body) in zip(claims, answers)
                   if code == 200 and body.get("result", {}).get("won") is True]
        require(len(winners) == 1, "expected exactly one epoch-two reservation")
        (claim, fence), = winners
        require(fence["epoch"] == 2, "the successor did not fence the new run")
        redeem = {
            "id": second, "nonce": claim["nonce"], "requestId": uuid4().hex,
            "fence": fence, "operation": "redeem",
        }
        tally = run.root / "handoff-runner-starts.txt"

        def launch(_):
            result = runner("run_update", redeem)
            if result["mayStart"]:
                subprocess.run(
                    [sys.executable, "-c",
                     "from pathlib import Path; import sys\n"
                     "with Path(sys.argv[1]).open('a') as log: log.write('start\\n')", str(tally)],
                    check=True, timeout=harness.timeout,
                )
            return result["mayStart"]

        require(sorted(race(launch, (0, 1), harness.timeout)) == [False, True],
                "competing redeems did not yield exactly one launch permit")
        require(launch(2) is False and tally.read_text().splitlines() == ["start"],
                "replaying redemption launched more than one inert child")
        return "the replica key reserved on A, survived the retired-ledger handoff and launched exactly one inert child on B"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--core", type=Path, required=True)
    parser.add_argument("--scratch", type=Path, required=True)
    parser.add_argument("--timeout", type=float, default=90)
    parser.add_argument("--case", choices=("native-release", "native-claim", "runner-authority-handoff"))
    parser.add_argument("--retry-authority", action="store_true",
                        help="retry unavailable check-in, claim and release calls in the runner handoff fixture")
    args = parser.parse_args()
    args.core = args.core.resolve(strict=True)
    args.scratch.mkdir(parents=True, exist_ok=True)
    args.profile_probe = args.findings = None
    results = []
    cases = (("native-release", release_once), ("native-claim", claim_once),
             ("runner-authority-handoff", transfer_runner_authority))
    for name, case in cases:
        if args.case and args.case != name:
            continue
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
