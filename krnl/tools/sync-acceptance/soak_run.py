"""Resumable coordinator for the local and physical production soak."""

from collections import Counter
import fcntl
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import subprocess
import time

import g5
from soak_evidence import DIGEST_KEYS
from soak_hosts import Host, Interrupted, remote_paths, stage_remote
from soak_state import Journal, digest, growth_findings, read, save, stop_hosts
from soak_work import Work, poll


class Halt(BaseException):
    pass


MINIMUM_FREE = 8 * 1024**3
RETRY_LIMIT = 15 * 60


def halt(*_):
    raise Halt()


def hosts_for(config):
    return {side: Host(side, config["hosts"][side], config["leg"] == "local", config["startup_timeout"])
            for side in config["sides"]}


def stop(root):
    config = read(root / "soak-config.json")
    (root / "STOP").touch()
    pending = stop_hosts(hosts_for(config))
    with (root / "driver.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            # The live controller sees STOP and writes its own terminal evidence.
            return pending
        journal = Journal(root)
        completed = journal.summary(config)["completed"]
        journal.append("cleanup", completed=completed, pending=pending)
        journal.summary(config)
    return pending


class Run:
    def __init__(self, root, config):
        self.root, self.config = root, config
        self.hosts = hosts_for(config)
        self.journal = Journal(root)
        self.work_path = root / "soak-work.json"
        self.work = read(self.work_path) if self.work_path.exists() else {}
        self.active = next((e["active_seconds"] for e in reversed(self.journal.events)
                            if "active_seconds" in e), 0)
        self.last = None
        self.last_wall = None
        self.route = None
        self.peaks = {}

    def save_work(self):
        save(self.work_path, self.work)

    def stopping(self):
        if (self.root / "STOP").exists():
            raise Halt()

    def start_hosts(self, relay):
        for core in self.hosts.values():
            self.stopping()
            core.start(relay)
            core.tick()

    def checkpoint(self):
        self.stopping()
        now = time.monotonic()
        if self.last is not None:
            self.active += now - self.last
        self.last = now
        self.last_wall = time.time()
        self.journal.append("clock", active_seconds=round(self.active, 3))

    def interrupted(self, started, reason):
        if self.last_wall is not None:
            started = max(started, self.last_wall)
        self.last = None
        self.last_wall = None
        for core in self.hosts.values():
            core.disconnect()
        self.journal.append("interruption", active_seconds=round(self.active, 3),
                            reason=reason, gap_seconds=round(time.time() - started, 3))
        self.journal.summary(self.config)

    def check_route(self):
        if self.config["leg"] != "physical":
            return
        try:
            response = subprocess.check_output(["/sbin/route", "-n", "get", "default"], text=True,
                                               stderr=subprocess.DEVNULL, timeout=4)
            fields = dict(line.strip().split(": ", 1) for line in response.splitlines() if ": " in line)
            interface = fields["interface"].strip()
            address = subprocess.run(["/usr/sbin/ipconfig", "getifaddr", interface], text=True,
                                     capture_output=True, timeout=4).stdout.strip()
            current = (interface, fields.get("gateway"), address)
        except (OSError, KeyError, subprocess.SubprocessError):
            current = ()
        previous, self.route = self.route, current
        if previous is not None and previous != current:
            raise Interrupted("Mac default route or interface address changed")

    def verify_artifacts(self):
        artifacts = self.config["artifacts"]
        mac = self.config["hosts"]["mac"]
        for key, path in zip(DIGEST_KEYS, ("core", "probe", "queue_probe")):
            if digest(mac[path]) != artifacts["mac"][key]:
                raise ValueError(f"Mac {path} bytes changed since this soak started")
        if "rog" not in self.hosts:
            return
        started = time.time()
        while True:
            self.stopping()
            attempt = time.time()
            try:
                if "rog" not in artifacts:
                    stage_remote(self.config["run_id"])
                remote = self.hosts["rog"].inspect()
                break
            except (Interrupted, OSError, subprocess.SubprocessError) as error:
                if time.time() - started >= RETRY_LIMIT:
                    raise ValueError("workstation artifacts remained unavailable for 15 minutes") from error
                self.interrupted(attempt, "workstation unavailable during binary and profile checks")
                time.sleep(10)
        if min(remote["profile_free_bytes"], remote["log_free_bytes"]) < MINIMUM_FREE:
            raise ValueError("less than 8 GiB free in the workstation soak lane")
        expected = {key: remote[key] for key in DIGEST_KEYS}
        expected["head"] = artifacts["mac"]["head"]
        if "rog" in artifacts and expected != artifacts["rog"]:
            raise ValueError("workstation core or probe bytes changed since this soak started")
        artifacts["rog"] = expected
        save(self.root / "soak-config.json", self.config)

    def findings(self, cycle, check, detail):
        self.journal.append("failure", cycle=cycle, check=check, detail=detail)
        owner, source = "m-syncs4", "krnl-api/src/sync_control.rs:round"
        if "attachment" in detail:
            owner, source = "m-h2", "krnl-api/src/sync_host/blobs.rs"
        elif "503" in detail or "local API" in detail:
            owner, source = "local-write worker", "krnl-store/src/lib.rs"
        elif "duplicate" in detail or "diverged" in detail or "leak" in detail or "fork" in detail:
            source = "krnl-sync/src/profile.rs:apply"
        elif check == "growth":
            source = "krnl-sync/src/profile.rs:seal_outbox / krnl-store/src/schema/storage.rs"
        artifacts = " ".join(f"{side}:{artifact['head'][:8]}/{artifact['core_sha256'][:12]}"
                             for side, artifact in self.config["artifacts"].items())
        if self.config.get("findings"):
            with Path(self.config["findings"]).open("a", encoding="utf-8") as log:
                log.write(f"{artifacts} | cycle {cycle} | {check} {detail} | owner {owner} | "
                          f"suspect {source} | logs {self.root}\n")
                log.flush()
                os.fsync(log.fileno())
        print(f"{self.config['leg']} cycle {cycle} FAIL {check}: {detail}", flush=True)

    def samples(self):
        values = {}
        for side, core in self.hosts.items():
            try:
                values[side] = core.request("metrics")
            except (Interrupted, g5.CheckError) as error:
                values[side] = {"sample_error": str(error)}
        return values

    def observe(self, side, sample):
        peaks = self.peaks.setdefault(side, {})
        for key, value in sample.items():
            if (key.endswith(("_bytes", "_depth")) or key in ("fds", "threads")) and isinstance(value, int):
                peaks[key] = max(value, peaks.get(key, 0))

    def logs(self):
        values = {}
        for side, core in self.hosts.items():
            try:
                values[side] = core.request("logs")
            except (Interrupted, g5.CheckError):
                continue
        return values

    def method(self, n):
        changes = ("restart", "held-pause", "relay", "held-pause", "direct", "held-pause")
        if self.config["leg"] == "local":
            changes = ("restart", "held-pause", "held-pause")
        return changes[(n - 1) % len(changes)]

    def cycle(self, work, n):
        fault = self.method(n)
        phase = self.work.setdefault("current", {"cycle": n, "fault": fault, "phase": "partition"})
        self.save_work()
        a, b = work.a, work.b
        was_relay = self.work.get("relay", False)
        # After controller/SSH loss, both stopped exactly at the owned peer boundary.
        self.start_hosts(was_relay)
        if phase["phase"] == "partition":
            work.pause(True)
            b.tick()
            entries = [work.write(core, n) for core in (a, b)]
            # Repeated reads over an actual disconnected interval give in-flight traffic time to surface.
            hold = time.monotonic() + self.config["hold"]
            while True:
                for sender, receiver, entry in ((a, b, entries[0]), (b, a, entries[1])):
                    g5.require(bool(sender.rpc("query", "users:me")) and bool(receiver.rpc("query", "users:me")),
                               "local read authentication failed during the partition")
                    work.absent(receiver, entry)
                if time.monotonic() >= hold:
                    break
                self.stopping()
                time.sleep(min(1, hold - time.monotonic()))
            self.stopping()
            phase["partition_health"] = self.samples()
            if fault == "restart":
                b.restart(was_relay)
                poll("restarted peer can read", work.timeout, lambda: g5.active(b))
                work.absent(b, entries[0])
                phase["restart_confirmed"] = True
            elif fault in ("direct", "relay"):
                desired_relay = fault == "relay"
                for core in (a, b):
                    core.restart(desired_relay)
                self.work["relay"] = desired_relay
                phase["restart_confirmed"] = True
            phase.update(phase="written", entries=entries, path_start=self.logs())
            self.save_work()
        for side, sample in phase["partition_health"].items():
            self.observe(side, sample)
        entries = phase["entries"]
        began = time.monotonic()
        work.pause(False)
        work.connect()
        convergence = work.converge(entries)
        elapsed = time.monotonic() - began
        g5.require(elapsed <= work.timeout, f"accepted heads and app reads exceeded {work.timeout:g}s")
        prior = [entry for event in self.journal.cycles() if event["outcome"] == "pass" for entry in event.get("entries", [])]
        work.duplicates(prior + entries)
        attachments = work.attachments(entries)
        health = {core.side: sample for core, sample in zip((a, b), convergence)}
        states = {core.side: core.status()["state"] for core in (a, b)}
        if set(states.values()) != {"up_to_date"}:
            # Data proof still gets recorded even when this known status fault persists.
            try:
                poll("up_to_date status after accepted rows", min(20, max(0, work.timeout - elapsed)),
                     lambda: all(g5.ready(core) for core in (a, b)))
            except g5.CheckError:
                self.findings(n, "caught-up status", str(states))
                return health, elapsed, attachments, "fail"
        return health, elapsed, attachments, "pass"

    def record_cycle(self, n, outcome, values):
        health, elapsed, attachments = values
        logs = self.logs()
        phase = self.work.get("current", {})
        last = self.journal.cycles()
        previous = last[-1].get("log_cursors", {}) if last else {}
        pulls, completed = Counter(), Counter()
        for side, cursor in logs.items():
            boundary = phase.get("path_start", {}).get(side, {})
            for label, target in (("pulls", pulls), ("completed", completed)):
                target.update(Counter(cursor[label]) - Counter(boundary.get(label, {})))
            health.setdefault(side, {})["messages"] = dict(
                Counter(cursor["messages"]) - Counter(previous.get(side, {}).get("messages", {})))
        method = self.method(n)
        if outcome == "pass" and ((method == "relay" and not completed["relay"])
                                  or (self.work.get("relay", False) and pulls["direct"])
                                  or (method == "direct" and not completed["direct"])):
            self.findings(n, "network path", f"{method} cycle committed {dict(completed)}, all paths {dict(pulls)}")
            outcome = "fail"
        for side in self.hosts:
            if side not in logs or health.get(side, {}).get("sample_error"):
                self.findings(n, "health sample", f"{side} counters unavailable")
                outcome = "fail"
            if any("unique-message limit" in key for key in health.get(side, {}).get("messages", {})):
                self.findings(n, "log coverage", f"{side} exceeded the unique warning and error budget")
                outcome = "fail"
            self.observe(side, health.get(side, {}))
            if "generation" in health.get(side, {}):
                now = health[side]
                prior = last[-1]["health"].get(side, {}) if last else {}
                now["generation_age"] = (
                    prior.get("generation_age", 0) + 1 if now["generation"] == prior.get("generation") else 0
                )
        for growth in growth_findings([e["health"] for e in last] + [health], self.peaks):
            side, metric = growth.split(":")
            self.findings(n, "growth", f"{growth} final={health[side].get(metric)} "
                          f"peak={self.peaks.get(side, {}).get(metric)}")
            outcome = "fail"
        self.checkpoint()
        self.journal.append("cycle", cycle=n, outcome=outcome, method=method, health=health,
                            convergence_seconds=round(elapsed, 3) if elapsed is not None else None,
                            attachments=attachments, path_pulls=dict(completed),
                            entries=phase.get("entries", []), sampled_peaks=self.peaks,
                            restart_confirmed=phase.get("restart_confirmed", False), held_seconds=self.config["hold"],
                            all_committed_path_pulls=dict(pulls),
                            forced_relay=self.work.get("relay", False),
                            active_seconds=round(self.active, 3),
                            log_cursors={**previous, **logs})
        self.retire_cycle(n)
        self.journal.summary(self.config)
        print(f"{self.config['leg']} cycle {n} {outcome.upper()} at {self.active:.1f}s", flush=True)

    def retire_cycle(self, n):
        self.work.pop("current", None)
        ops = self.work.get("operations", {})
        for key in [key for key in ops if key.startswith(f"Soak {n:04d} ")]:
            del ops[key]
        self.save_work()

    def pause_between_cycles(self):
        deadline = time.monotonic() + min(self.config["interval"], max(0, self.config["duration"] - self.active))
        while time.monotonic() < deadline:
            self.stopping()
            time.sleep(min(10, max(0, deadline - time.monotonic())))
            for host in self.hosts.values():
                host.tick()
            self.check_route()
            self.checkpoint()

    def execute(self):
        if self.journal.events:
            gap = time.time() - self.journal.events[-1]["unix"]
            self.journal.append("interruption", reason="controller resume", gap_seconds=round(max(0, gap), 3),
                                active_seconds=round(self.active, 3))
        else:
            self.journal.append("started", active_seconds=0)
        self.journal.summary(self.config)
        self.verify_artifacts()
        work = Work(self)
        last_cycle = self.journal.cycles()
        n = last_cycle[-1]["cycle"] if last_cycle else 0
        latest_progress = time.monotonic()
        while self.active < self.config["duration"]:
            self.stopping()
            if time.monotonic() - latest_progress >= RETRY_LIMIT:
                raise ValueError("no cycle could be completed or sampled for 15 minutes")
            started = time.time()
            recorded = self.journal.cycles()
            n = recorded[-1]["cycle"] + 1 if recorded else 1
            if self.work.get("current", {}).get("cycle", n) < n:
                self.retire_cycle(self.work["current"]["cycle"])
            try:
                self.check_route()
                if not self.work.get("baseline"):
                    work.setup()
                    work.converge([])
                    self.work["baseline"] = True
                    self.save_work()
                else:
                    work.workspace, work.project = self.work["setup"]
                self.checkpoint()
                self.peaks = {}
                try:
                    values = self.cycle(work, n)
                except g5.CheckError as error:
                    detail = str(error)
                    health = self.samples()
                    exits = {side: sample["exit_code"] for side, sample in health.items() if "exit_code" in sample}
                    if exits:
                        detail = f"{detail}. Unexpected child exit {exits}"
                    self.findings(n, "core exit" if "core exited" in detail or exits else "cycle", detail)
                    values = (health, None, 0, "fail")
                self.record_cycle(n, values[3], values[:3])
                latest_progress = time.monotonic()
                for core in self.hosts.values():
                    if not core.request("alive")["running"]:
                        core.disconnect()
                        core.start(self.work.get("relay", False))
                # A failed cycle must leave the next one able to establish a fresh partition.
                work.pause(False)
                self.pause_between_cycles()
            except Interrupted as error:
                self.interrupted(started, str(error))
                time.sleep(4)
            except g5.CheckError as error:
                detail = str(error)
                self.findings(n, "core exit" if "core exited" in detail else "setup or recovery", detail)
                self.interrupted(started, detail)
                time.sleep(4)
        try:
            self.start_hosts(self.work.get("relay", False))
            work.final_attachments(self.journal.cycles())
        except (g5.CheckError, Interrupted) as error:
            self.findings(n, "final attachment reread", str(error))
        self.journal.append("finished", active_seconds=round(self.active, 3))


def execute(root, config):
    with (root / "driver.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        run = Run(root, config)
        if (root / "STOP").exists() or run.journal.summary(config)["completed"]:
            raise RuntimeError("this soak is already stopped or complete")
        old = {sig: signal.signal(sig, halt) for sig in (signal.SIGINT, signal.SIGTERM)}
        completed = False
        try:
            run.execute()
            completed = True
        except Halt:
            if not (root / "STOP").exists():
                run.journal.append("interruption", reason="controller stopped by signal",
                                   active_seconds=round(run.active, 3))
        except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
            run.findings(0, "harness", f"{type(error).__name__}: {error}")
        finally:
            if completed or (root / "STOP").exists():
                pending = stop_hosts(run.hosts)
                run.journal.append("cleanup", completed=completed, pending=pending)
            else:
                for host in run.hosts.values():
                    host.disconnect()
            run.journal.summary(config)
            for sig, handler in old.items():
                signal.signal(sig, handler)
        return run.journal.summary(config)


def prepare(root, args):
    if not re.fullmatch(r"[a-f0-9]{40}", args.build_head or ""):
        raise ValueError("record the full 40-character frozen source commit")
    args.scratch.mkdir(parents=True, exist_ok=True)
    root.parent.mkdir(parents=True, exist_ok=True)
    for path in (args.scratch, root.parent):
        if shutil.disk_usage(path).free < MINIMUM_FREE:
            raise ValueError(f"less than 8 GiB free at {path}")
    root.mkdir(mode=0o700)
    run_id = secrets.token_hex(12)
    core, probe = (path.resolve(strict=True) for path in (args.core, args.profile_probe))
    queue = probe.with_name("soak-queue-probe").resolve(strict=True)
    for path in (core, probe, queue):
        if not os.access(path, os.X_OK):
            raise ValueError(f"executable is missing at {path}")
    sides = ["mac", "mac-b" if args.leg == "local" else "rog"]
    hosts = {side: {"core": str(core), "probe": str(probe), "queue_probe": str(queue),
                    "profile": str(args.scratch.resolve() / run_id / side),
                    "logs": str(root / side)} for side in sides}
    hashes = {"head": args.build_head, "core_sha256": digest(core), "probe_sha256": digest(probe),
              "queue_probe_sha256": digest(queue)}
    artifacts = {side: hashes for side in sides if side != "rog"}
    if args.leg == "physical":
        remote_root, tools = remote_paths(run_id)
        hosts["rog"] = {"core": args.rog_core, "probe": args.rog_probe,
                        "queue_probe": str(Path(args.rog_probe).with_name("soak-queue-probe")), "remote_tools": tools,
                        "profile": f"~/.cache/m-soak/{run_id}", "logs": f"{remote_root}/rog"}
    config = {"leg": args.leg, "sides": sides, "hosts": hosts, "artifacts": artifacts,
              "run_id": run_id,
              "duration": args.duration, "interval": args.interval, "timeout": args.timeout,
              "startup_timeout": args.startup_timeout, "hold": args.hold,
              "findings": str(args.findings.resolve()) if args.findings else None}
    save(root / "soak-config.json", config)
    return config
