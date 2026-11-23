"""Local soak and evidence required for the two-device release gate."""

import json
import re
import time
from collections import Counter

from app_cases import paired_workspace
from faults import heal, partition
from support import Blocked, api_barrier, control, eventually, issue, issue_row, opted_in, require, status, wait_issue


ANSI = re.compile(r"\x1b\[[0-9;]*m")
PULL_PATH = re.compile(
    r'krnl_sync::net::framing: (completed|bounded) v2 sync pull '
    r'path="(direct|relay|other|unknown)"\s+committed=(\d+)\b'
)


def committed_paths(files, *, completed_only=False):
    paths = Counter()
    for file in files:
        with file.open(encoding="utf-8", errors="replace") as stream:
            for line in stream:
                sample = PULL_PATH.search(ANSI.sub("", line))
                if sample and int(sample[3]) > 0 and (not completed_only or sample[1] == "completed"):
                    paths[sample[2]] += 1
    return paths


def supplied_path_logs(run):
    direct, relay = run.args.direct_path_log, run.args.relay_path_log
    if not direct or not relay:
        raise Blocked("G5 requires the Mac and ROG physical framing logs for both paths")
    direct_paths = committed_paths(direct, completed_only=True)
    forced_paths = committed_paths(relay, completed_only=True)
    require(direct_paths["direct"] > 0, "the direct logs include no successful direct pull")
    require(forced_paths["relay"] > 0 and not committed_paths(relay)["direct"],
            "the forced-relay logs include no successful relay pull or still show direct traffic")
    return f"{direct_paths['direct']} direct and {forced_paths['relay']} forced-relay pulls committed signed items"


def relay_flag_refuses_loopback(run):
    with run.native(force_relay=True) as harness:
        a = harness.a
        a.sign_in()
        workspace = a.rpc("mutation", "workspaces:create", {"name": "Explicit relay fixture"})
        opted_in(harness, a)
        control(a, "create", workspaceId=workspace, deviceName=a.name)
        observed = eventually("forced-relay loopback incompatibility", lambda left: (
            status(a, left)["state"] == "offline_retrying"
            and "relay-only sync cannot use loopback" in a.log.read_text(encoding="utf-8")
        ), harness.timeout)
        require(observed and status(a)["address"] is None, "forced relay opened a direct loopback endpoint")
        return "native startup recognized the forced-relay switch and refused incompatible loopback transport"


def local_soak(run):
    if not run.args.soak_seconds:
        raise Blocked("run --case release-evidence --soak-seconds 86400 for the local restart and network-drop leg")
    if not run.args.profile_probe:
        raise Blocked("the soak needs --profile-probe to verify accepted heads and drained queues")
    with paired_workspace(run, trace_path=True) as (harness, _, project):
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
        direct = committed_paths((a.log, b.log))["direct"]
        require(direct > 0, "local soak produced no successful direct-path framing trace")
        return f"{rounds} network-drop/restart cycles in {time.monotonic() - start:.1f} seconds; {direct} direct pulls committed"


def release_evidence(run):
    run.check("native forced relay configuration", lambda: relay_flag_refuses_loopback(run),
              source="krnl-sync/src/net.rs:Net::with_forced_relay")
    run.check("local network-drop/restart soak", lambda: local_soak(run))
    if 0 < run.args.soak_seconds < 86400:
        run.record("24-hour soak duration", "blocked", "the requested local run was shorter than G6's 86400 seconds")
    run.check("G5 Mac and ROG direct and forced relay", lambda: supplied_path_logs(run))
    run.record("supported platforms", "blocked", "same-head results from the other supported platforms are outstanding")
    run.record("migration, 36 issue records and independent review", "blocked",
               "release evidence from the owning lanes must be checked against passing same-head acceptance")
