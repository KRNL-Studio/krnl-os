"""Check the raw journal against the frozen build and both G6 leg contracts."""

import json
import re

from profile_state import caught_up
from soak_state import growth_findings, read

MIN_SECONDS = 86400
DIGEST_KEYS = ("core_sha256", "probe_sha256", "queue_probe_sha256")
HEALTH_KEYS = ("generation", "rss_bytes", "fds", "threads", "db_bytes", "app_wal_bytes",
               "sync_wal_bytes", "wal_bytes", "blob_bytes", "outbox_depth", "inbox_depth", "inbox_bytes")


def need(condition, message):
    if not condition:
        raise ValueError(message)


def freeze(artifact, head):
    need(artifact["head"] == head and re.fullmatch(r"[0-9a-f]{40}", head),
         "soak evidence reported a different frozen source commit")
    for key in DIGEST_KEYS:
        need(re.fullmatch(r"[0-9a-f]{64}", artifact[key]), f"invalid {key} in freeze manifest")
    return {key: artifact[key] for key in ("head", *DIGEST_KEYS)}


def validate(root, leg, expected):
    config = read(root / "soak-config.json")
    summary = read(root / "soak-summary.json")
    sides = ["mac", "rog" if leg == "physical" else "mac-b"]
    need(config["leg"] == summary["leg"] == leg and config["sides"] == sides,
         f"soak folder does not contain the {leg} leg")
    need(summary["format"] == 1, "unsupported soak summary format")
    need(config["artifacts"] == summary["artifacts"] == expected, "soak binary hashes differ from the frozen build")
    need(config["duration"] >= MIN_SECONDS, "G6 requires a 24-hour soak request")
    raw = (root / "soak-progress.jsonl").read_bytes()
    need(raw.endswith(b"\n"), "soak journal was interrupted during its final write")
    events = [json.loads(line) for line in raw.splitlines()]
    starts = [e for e in events if e["kind"] == "started"]
    ends = [e for e in events if e["kind"] == "finished"]
    need(len(starts) == len(ends) == 1 and starts[0] == events[0], "soak lacks one complete start and finish")
    cleanup = events[-1]
    need(cleanup["kind"] == "cleanup" and cleanup["completed"] is True and cleanup["pending"] == [],
         "soak fixture process cleanup remains unconfirmed")
    active = ends[0]["active_seconds"]
    need(active >= config["duration"] and active == summary["active_seconds"] and summary["completed"]
         and summary["cleanup_confirmed"] and ends[0]["unix"] - starts[0]["unix"] >= MIN_SECONDS,
         "soak did not finish at least 86,400 observed seconds")
    need(not any(e["kind"] in ("failure", "growth") for e in events), "soak recorded a failed check")
    cycles = [e for e in events if e["kind"] == "cycle"]
    count = len(cycles)
    need(count >= 10 and count == summary["cycles_passed"] and summary["cycles_failed"] == 0,
         "soak must pass every cycle, including an attachment cycle")
    methods = set()
    series = []
    for n, cycle in enumerate(cycles, 1):
        need(n == cycle["cycle"] and cycle["outcome"] == "pass", f"cycle {n} missing or failed")
        for side in sides:
            sample = cycle["health"][side]
            need(sample["running"] is True and not sample.get("probe_busy") and
                 all(isinstance(sample.get(key), int) and sample[key] >= 0 for key in HEALTH_KEYS)
                 and isinstance(sample.get("messages"), dict), f"cycle {n} missing {side} health")
            need(not any(sample[key] for key in ("inbox_depth", "inbox_bytes", "outbox_depth")),
                 f"cycle {n} left queue debt at {side}")
        need(caught_up([cycle["health"][side] for side in sides]), f"cycle {n} left unmatched heads or app debt")
        need(not any(head[-1] for head in cycle["health"][sides[0]]["heads"]), f"cycle {n} admitted a fork")
        need(len(cycle["entries"]) == 2 and cycle["attachments"] == (2 if n % 10 == 0 else 0),
             f"cycle {n} lacks bidirectional fixture receipts")
        need(0 <= cycle["convergence_seconds"] <= config["timeout"] and cycle["held_seconds"] > 0,
             f"cycle {n} lacks bounded convergence and a held partition")
        series.append(cycle["health"])
        need(not growth_findings(series, cycle["sampled_peaks"]), f"cycle {n} exceeded growth limits")
        method = cycle["method"]
        if method in {"restart", "direct", "relay"}:
            need(cycle["restart_confirmed"], f"cycle {n} lacks restart evidence")
        if method == "direct":
            need(not cycle["forced_relay"] and cycle["path_pulls"].get("direct", 0) > 0,
                 f"cycle {n} did not commit a direct pull")
        if cycle["forced_relay"]:
            need(not cycle["all_committed_path_pulls"].get("direct", 0),
                 f"cycle {n} committed direct traffic with relay forced")
        if method == "relay":
            need(cycle["forced_relay"] and cycle["path_pulls"].get("relay", 0) > 0,
                 f"cycle {n} did not commit a forced-relay pull")
        methods.add(method)
    required = {"restart", "held-pause", "direct", "relay"} if leg == "physical" else {"restart", "held-pause"}
    need(required <= methods, f"missing passed interruption modes {sorted(required - methods)}")
    need(summary["path_pulls_on_passed_cycles"].get("direct", 0) > 0, "no committed direct pull")
    return f"{count} passed {leg} cycles over {active:.1f} seconds with confirmed process cleanup"
