"""Local soak and evidence required for the two-device release gate."""

import os
import re
from collections import Counter
from pathlib import Path
from types import SimpleNamespace

from support import Blocked, control, eventually, opted_in, require, status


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


def soak_folder(run, leg, folder):
    from soak_evidence import freeze, validate
    from soak_state import digest, read

    manifest = os.getenv("KRNL_SYNC_SOAK_MANIFEST")
    if not run.args.build_head or not manifest or not run.args.profile_probe:
        raise Blocked("G6 evidence requires --build-head, --profile-probe and KRNL_SYNC_SOAK_MANIFEST")
    mac = {"head": run.args.build_head, "core_sha256": digest(run.args.core),
           "probe_sha256": digest(run.args.profile_probe),
           "queue_probe_sha256": digest(run.args.profile_probe.with_name("soak-queue-probe"))}
    frozen = read(Path(manifest))
    require(mac == freeze(frozen["mac"], run.args.build_head), "release invocation differs from the frozen Mac build")
    other = mac if leg == "local" else freeze(frozen["rog"], run.args.build_head)
    return validate(Path(folder), leg, {"mac": mac, "mac-b" if leg == "local" else "rog": other})


def local_soak(run):
    if folder := os.getenv("KRNL_SYNC_SOAK_LOCAL_EVIDENCE"):
        return soak_folder(run, "local", folder)
    if not run.args.soak_seconds:
        raise Blocked("supply KRNL_SYNC_SOAK_LOCAL_EVIDENCE or request --soak-seconds 86400")
    if not run.args.profile_probe or not run.args.build_head:
        raise Blocked("the local soak requires --profile-probe and --build-head")
    from soak_run import execute, prepare

    root = run.root / "local-soak"
    args = SimpleNamespace(
        leg="local", core=run.args.core, profile_probe=run.args.profile_probe,
        build_head=run.args.build_head, scratch=run.root, findings=run.args.findings,
        duration=run.args.soak_seconds, interval=run.args.soak_interval, timeout=run.args.timeout,
        startup_timeout=max(150, run.args.timeout), hold=4,
    )
    result = execute(root, prepare(root, args))
    require(result["completed"] and result["cleanup_confirmed"] and result["cycles_passed"]
            and not result["cycles_failed"] and not result["failures"], f"local soak failed, see {root}")
    if run.args.soak_seconds >= 86400:
        return soak_folder(run, "local", root)
    return f"{result['cycles_passed']} passed local rehearsal cycles; evidence {root}"


def physical_soak(run):
    folder = os.getenv("KRNL_SYNC_SOAK_PHYSICAL_EVIDENCE")
    if not folder:
        raise Blocked("supply KRNL_SYNC_SOAK_PHYSICAL_EVIDENCE from the completed two-machine soak")
    return soak_folder(run, "physical", folder)


def release_evidence(run):
    run.check("native forced relay configuration", lambda: relay_flag_refuses_loopback(run),
              source="krnl-sync/src/net.rs:Net::with_forced_relay")
    run.check("local network-drop/restart soak", lambda: local_soak(run))
    if 0 < run.args.soak_seconds < 86400:
        run.record("24-hour soak duration", "blocked", "the requested local run was shorter than G6's 86400 seconds")
    run.check("G6 two-machine soak", lambda: physical_soak(run))
    run.check("G5 Mac and ROG direct and forced relay", lambda: supplied_path_logs(run))
    run.record("supported platforms", "blocked", "same-head results from the other supported platforms are outstanding")
    run.record("migration, 36 issue records and independent review", "blocked",
               "release evidence from the owning lanes must be checked against passing same-head acceptance")
