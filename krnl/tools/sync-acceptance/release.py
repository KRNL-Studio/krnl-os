"""Local soak and evidence required for the two-device release gate."""

import json
import time

from app_cases import paired_workspace
from faults import heal, partition
from support import Blocked, api_barrier, issue, issue_row, require, wait_issue


def local_soak(run):
    if not run.args.soak_seconds:
        raise Blocked("run --case release-evidence --soak-seconds 86400 for the local restart and network-drop leg")
    if not run.args.profile_probe:
        raise Blocked("the soak needs --profile-probe to verify accepted heads and drained queues")
    with paired_workspace(run) as (harness, _, project):
        a, b = harness.a, harness.b
        api_barrier(harness, project, "soak initial sync")
        start = time.monotonic()
        deadline = start + run.args.soak_seconds
        rounds = 0
        while time.monotonic() < deadline:
            rounds += 1
            partition(harness)
            title = f"Soak commit {rounds:04}"
            new = issue(a, project, title)
            require(issue_row(b, new) is None, f"soak cycle {rounds} leaked across the partition")
            harness.restart(b)
            heal(harness)
            wait_issue(b, new, title, harness.timeout)
            evidence = api_barrier(harness, project, f"soak cycle {rounds:04}")
            with (run.root / "soak-progress.jsonl").open("a", encoding="utf-8") as output:
                output.write(json.dumps({
                    "cycle": rounds, "elapsed_seconds": round(time.monotonic() - start, 3),
                    "matched_heads": len(evidence[0]["heads"]),
                }) + "\n")
            remaining = deadline - time.monotonic()
            if remaining > 0:
                # Pace the soak only after observing both barriers.
                time.sleep(min(run.args.soak_interval, remaining))
        return f"{rounds} network-drop/restart cycles in {time.monotonic() - start:.1f} seconds"


def release_evidence(run):
    run.check("local network-drop/restart soak", lambda: local_soak(run))
    if 0 < run.args.soak_seconds < 86400:
        run.record("24-hour soak duration", "blocked", "the requested local run was shorter than G6's 86400 seconds")
    run.record("G5 Mac and ROG direct and forced relay", "blocked",
               "m-syncs3: the native core still needs a forced-relay switch and path proof; the physical run is release evidence")
    run.record("supported platforms", "blocked", "same-head results from the other supported platforms are outstanding")
    run.record("migration, 36 issue records and independent review", "blocked",
               "release evidence from the owning lanes must be checked against passing same-head acceptance")
