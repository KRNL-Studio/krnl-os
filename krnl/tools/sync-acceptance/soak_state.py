"""Durable soak evidence and the release criteria shared by both legs."""

from collections import Counter
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import time

MIB = 1024**2
WINDOW = 9
# Ignore sub-page/allocator noise. Process counters are compared within one
# launch; persistent footprint and queue debt survive core restarts.
TREND = {
    "rss_bytes": (96 * MIB, 4 * MIB), "fds": (16, 1),
    "wal_bytes": (32 * MIB, 1024 * 1024), "outbox_depth": (8, 1),
    "inbox_bytes": (8 * MIB, 64 * 1024), "inbox_depth": (8, 1),
}
CAP = {
    "rss_bytes": 1024 * MIB, "fds": 1024, "wal_bytes": 256 * MIB,
    "outbox_depth": 4096, "inbox_bytes": 128 * MIB, "inbox_depth": 4096,
}


def atomic(path, value):
    temp = path.with_name(path.name + ".next")
    with temp.open("w", encoding="utf-8") as output:
        output.write(value)
        output.flush()
        os.fsync(output.fileno())
    temp.replace(path)


def save(path, data):
    atomic(path, json.dumps(data, sort_keys=True, indent=2) + "\n")


def read(path):
    return json.loads(path.read_text())


def digest(path):
    with Path(path).open("rb") as binary:
        sha = hashlib.sha256()
        for block in iter(lambda: binary.read(MIB), b""):
            sha.update(block)
    return sha.hexdigest()


def growth_findings(samples, peaks=None):
    if not samples:
        return []
    findings = []
    for side, last in samples[-1].items():
        for key, (gain, noise) in TREND.items():
            if max(last.get(key) or 0, (peaks or {}).get(side, {}).get(key, 0)) >= CAP[key]:
                findings.append(f"{side}:{key}")
                continue
            if last.get(key) is None:
                continue
            window = [snapshot.get(side, {}) for snapshot in samples[-WINDOW:]]
            if key in ("rss_bytes", "fds") and any(s.get("generation") != last["generation"] for s in window):
                if "generation_age" not in last:
                    continue
                # Compare matching launch ages if the intentional restarts repeatedly
                # reset the process. A warm post-restart sample must not mimic a leak.
                window = [snapshot[side] for snapshot in samples if side in snapshot and
                          snapshot[side].get("generation_age") == last["generation_age"]][-WINDOW:]
            if len(window) != WINDOW or any(s.get(key) is None for s in window):
                continue
            values = [s[key] for s in window]
            deltas = [b - a for a, b in zip(values, values[1:])]
            if values[-1] - values[0] >= gain and min(deltas) >= -noise and sum(d > 0 for d in deltas) >= 7:
                findings.append(f"{side}:{key}")
    return findings


class Journal:
    def __init__(self, root):
        self.root = root
        self.path = root / "soak-progress.jsonl"
        self.events = []
        if self.path.exists():
            with self.path.open("rb+") as stream:
                while line := stream.readline():
                    if not line.endswith(b"\n"):
                        stream.truncate(stream.tell() - len(line))
                        break
                    self.events.append(json.loads(line))

    def append(self, kind, **fields):
        entry = {"kind": kind, "unix": time.time(), **fields}
        with self.path.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(entry, allow_nan=False, sort_keys=True) + "\n")
            stream.flush()
            os.fsync(stream.fileno())
        self.events.append(entry)
        return entry

    def cycles(self):
        return [event for event in self.events if event["kind"] == "cycle"]

    def summary(self, config):
        cycles = self.cycles()
        interruptions = [event for event in self.events if event["kind"] == "interruption"]
        failures = [event for event in self.events if event["kind"] in ("failure", "growth")]
        last_clock = next((e for e in reversed(self.events) if "active_seconds" in e), {})
        completed = self.events[-1]["kind"] == "finished" if self.events else False
        if self.events and self.events[-1]["kind"] == "cleanup":
            completed = self.events[-1]["completed"]
        cleanup = next((e for e in reversed(self.events) if e["kind"] == "cleanup"), {})
        totals = Counter()
        methods = Counter()
        attachments = 0
        warnings = Counter()
        peaks = {}
        times = []
        for cycle in cycles:
            for side, health in cycle.get("health", {}).items():
                side_peaks = peaks.setdefault(side, {})
                for key, value in health.items():
                    if key.endswith(("_bytes", "_depth")) or key in ("fds", "threads"):
                        if isinstance(value, int):
                            side_peaks[key] = max(value, side_peaks.get(key, 0))
                warnings.update(health.get("messages", {}))
            for side, health in cycle.get("sampled_peaks", {}).items():
                side_peaks = peaks.setdefault(side, {})
                for key, value in health.items():
                    side_peaks[key] = max(value, side_peaks.get(key, 0))
            if cycle["outcome"] == "pass":
                totals.update(cycle.get("path_pulls", {}))
                methods[cycle["method"]] += 1
                attachments += cycle.get("attachments", 0)
            if cycle.get("convergence_seconds") is not None:
                times.append(cycle["convergence_seconds"])
        summary = {
            "format": 1, "leg": config["leg"], "artifacts": config["artifacts"],
            "requested_seconds": config["duration"], "active_seconds": last_clock.get("active_seconds", 0),
            "completed": completed, "cleanup_confirmed": cleanup.get("pending") == [],
            "cycles_passed": sum(e["outcome"] == "pass" for e in cycles),
            "cycles_failed": sum(e["outcome"] != "pass" for e in cycles),
            "failures": dict(Counter(e["check"] for e in failures)),
            "interruptions": len(interruptions),
            "gap_seconds": round(sum(e.get("gap_seconds", 0) for e in interruptions), 3),
            "path_pulls_on_passed_cycles": dict(totals), "passed_methods": dict(methods),
            "attachments_read_across": attachments, "peak": peaks,
            "longest_convergence_seconds": max(times, default=None),
            "warn_error_lines": sum(warnings.values()),
        }
        save(self.root / "soak-summary.json", summary)
        stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
        lines = [
            "# Sync soak", "", f"Updated {stamp}.", "",
            f"- {summary['leg']} ran {summary['active_seconds']:.1f} active seconds of {config['duration']:g} requested.",
            f"- Finished {completed}. Process cleanup confirmed {summary['cleanup_confirmed']}.",
            f"- {summary['cycles_passed']} passed cycles and {summary['cycles_failed']} failed cycles.",
            f"- {len(interruptions)} interruptions with {summary['gap_seconds']:.1f} seconds of recorded gaps.",
            f"- Checks failed {summary['failures']}.",
            f"- Passed interruption methods {dict(methods)}.",
            f"- Committed pulls on passed cycles {dict(totals)}.",
            f"- {attachments} exact attachment reads across peers.",
            f"- Longest cycle convergence {summary['longest_convergence_seconds']} seconds.",
            f"- {sum(warnings.values())} warning and error lines. Counts by message are in the JSONL.",
        ]
        for side in sorted(peaks):
            artifact = config["artifacts"][side]
            lines.extend(["", f"- {side} at {artifact['head']} / SHA-256 {artifact['core_sha256']}.",
                          f"- {side} peak counters in bytes or counts {peaks[side]}."])
        atomic(self.root / "soak-summary.md", "\n".join(lines) + "\n")
        return summary


def stop_hosts(hosts):
    pending = []
    for side, host in hosts.items():
        try:
            host.request_stop()
        except (OSError, RuntimeError):
            pending.append(side)
    return pending
